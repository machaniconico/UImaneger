import { relative } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { auxModelFor } from "./models.ts";
import { resolveActiveLlm } from "./llm-settings.ts";
import type { LlmProviderId } from "../../src/lib/types.ts";
import type { DomDescriptor, ResolutionEvidence, ResolveResult } from "./types.ts";
import { complete, hasKey } from "./claude.ts";
import { isProtectedPath } from "./path-policy.ts";
import {
  DEBUG,
  NODE_GREP_MAX_FILE_SIZE,
  RG_MAX_PER_FILE,
  findSourceFile,
  isRgUsable,
  readNodeGrepFiles,
  rgCount,
  rgSearch,
  searchNodeGrepFiles,
  searchTestHooks,
  withinRoot,
  type NodeGrepFile,
  type SearchHit,
} from "./resolver-paths.ts";
import {
  buildTerms,
  clampLine,
  compareCandidates,
  hasCJK,
  hasRareTerm,
  includesTextToken,
  isAuthoringFile,
  isComponentCall,
  matchEvidence,
  nonTextKind,
  scoreCandidate,
  sourceHints,
  splitWords,
  textRegions,
  topScoreTiedAcrossFiles,
  type CandidateAgg,
  type ScoredTerm,
  type TermKind,
} from "./resolver-scoring.ts";

export { sourceFileCandidates } from "./resolver-paths.ts";
export {
  buildTerms,
  hasRareTerm,
  isGenericClass,
  scoreCandidate,
  splitWords,
  termWeight,
  type ScoredTerm,
  type TermKind,
} from "./resolver-scoring.ts";

type ResolverLlm = { provider: LlmProviderId; model: string };

export const __resolverTestHooks = {
  ...searchTestHooks,
  collectCandidates(root: string, d: DomDescriptor, signal?: AbortSignal) {
    return collectCandidates(root, d, signal);
  },
};

const RG_TERM_CONCURRENCY = 4;
const TERM_HIT_CAP = 20;
const TEXT_PARSE_FILE_CAP = 200; // 1 回の解決で構文木を作るファイル数の上限 (超過分は正規表現で近似)

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  signal?.throwIfAborted();
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        signal?.throwIfAborted();
        const index = next++;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

type TextHitFilter = (
  hits: SearchHit[], term: string, maxPerFile?: number
) => Promise<{ hits: SearchHit[]; rejected: SearchHit[]; count: number }>;

/**
 * textSnippet 由来の行一致から、識別子・タグ名・イベントハンドラだけに当たった行を除く。
 * 件数の打ち切りは除外後に行い、誤一致が本物の候補を押し出さないようにする。
 */
function createTextHitFilter(
  read: (file: string) => Promise<string | null>,
  signal?: AbortSignal
): TextHitFilter {
  const regions = new Map<string, string[]>();
  let parsed = 0;
  return async (hits, term, maxPerFile = Infinity) => {
    // 日本語は語の区切りが無いので、従来どおり部分一致を認める。
    const matches = (text: string) => hasCJK(term) ? text.includes(term) : includesTextToken(text, term);
    const byFile = new Map<string, SearchHit[]>();
    for (const hit of hits) {
      const group = byFile.get(hit.file);
      if (group) group.push(hit);
      else byFile.set(hit.file, [hit]);
    }
    const accepted: SearchHit[] = [];
    const rejected: SearchHit[] = [];
    let count = 0;
    for (const [file, group] of byFile) {
      signal?.throwIfAborted();
      let lines = regions.get(file);
      if (!lines) {
        const content = await read(file);
        signal?.throwIfAborted();
        const raw = content?.split("\n") ?? [];
        if (content === null || !group.some(({ line }) => matches(raw[line - 1] ?? ""))) {
          rejected.push(...group);
          continue;
        }
        // 翻訳ファイルなどのデータは引用符なしの値もあるため、行のまま照合する。
        if (!isAuthoringFile(file) || content.length > NODE_GREP_MAX_FILE_SIZE) lines = raw;
        else {
          const ast = /\.(?:[jt]sx?|mdx)$/i.test(file) && parsed++ < TEXT_PARSE_FILE_CAP;
          lines = textRegions(file, content, ast).split("\n");
        }
        regions.set(file, lines);
      }
      let kept = 0;
      for (const hit of group) {
        if (!matches(lines[hit.line - 1] ?? "")) {
          rejected.push(hit);
          continue;
        }
        count++;
        if (kept++ < maxPerFile && accepted.length < TERM_HIT_CAP) accepted.push(hit);
      }
    }
    return { hits: accepted, rejected: rejected.slice(0, TERM_HIT_CAP), count };
  };
}

/** textSnippet 単語分割フォールバックを含む候補収集 */
async function collectCandidates(
  root: string,
  d: DomDescriptor,
  signal?: AbortSignal
): Promise<{ candidates: CandidateAgg[]; termHits: Map<string, number> }> {
  signal?.throwIfAborted();
  if (!(await isRgUsable())) {
    return collectCandidatesWithNodeGrep(root, d, signal);
  }

  const terms = buildTerms(d);
  const filterTextHits = createTextHitFilter(
    (file) => withinRoot(root, file) ? readFile(file, "utf8").catch(() => null) : Promise.resolve(null),
    signal
  );
  let fullTextCount = 0;
  // term → 総ヒット件数 (rarity 計算用に第1パスで集計するため、最初は hits=0 で埋める)
  const termHits = new Map<string, number>();

  // 第1パス: textSnippet(全文) / id / 各クラス で検索
  const byKey = new Map<string, CandidateAgg>();
  const termResults = await mapWithConcurrency(
    terms,
    RG_TERM_CONCURRENCY,
    async ({ term, kind }) => {
      if (kind === "textFull") {
        const all = await rgSearch(root, term, Infinity, signal, Infinity);
        const text = await filterTextHits(all, term, RG_MAX_PER_FILE);
        fullTextCount = text.count;
        const other = nonTextKind(d, term);
        if (!other) return [{ term, kind, hits: text.hits, count: text.count }];
        return [
          { term, kind, hits: text.hits, count: all.length },
          { term, kind: other, hits: text.rejected, count: all.length },
        ];
      }
      const [hits, count] = await Promise.all([
        rgSearch(root, term, TERM_HIT_CAP, signal),
        rgCount(root, term, signal),
      ]);
      return [{ term, kind, hits, count }];
    },
    signal
  );
  for (const { term, kind, hits, count } of termResults.flat()) {
    termHits.set(term, count);
    if (hits.length === 0) continue;
    for (const h of hits) {
      if (!withinRoot(root, h.file)) continue;
      const key = h.file + ":" + h.line;
      let c = byKey.get(key);
      if (!c) {
        c = { file: h.file, line: h.line, preview: h.preview, matched: [], score: 0 };
        byKey.set(key, c);
      }
      // 同一 term が同一行に複数回マッチしても1回扱い
      if (!c.matched.some((m) => m.term === term && m.kind === kind)) {
        c.matched.push({ term, kind, hits: hits.length });
      }
    }
  }

  // 第2パス: textSnippet 全文で 0 ヒット → 語分割で部分一致フォールバック
  if (fullTextCount === 0 && d.textSnippet) {
    const words = splitWords(d.textSnippet);
    const wordResults = await mapWithConcurrency(
      words,
      RG_TERM_CONCURRENCY,
      async (w) => {
        // 1 word で 100 件も引っかかるようならノイズなので無視 (真の件数で判定)
        const total = await rgCount(root, w, signal);
        if (total === 0 || total > 100) return { word: w, count: 0, hits: [] };
        const all = await rgSearch(root, w, Infinity, signal, Infinity);
        const { hits, count } = await filterTextHits(all, w, RG_MAX_PER_FILE);
        return { word: w, count, hits };
      },
      signal
    );
    for (const { word: w, count, hits } of wordResults) {
      if (hits.length === 0) continue;
      termHits.set("__partial__" + w, count);
      for (const h of hits) {
        if (!withinRoot(root, h.file)) continue;
        const key = h.file + ":" + h.line;
        let c = byKey.get(key);
        if (!c) {
          c = { file: h.file, line: h.line, preview: h.preview, matched: [], score: 0 };
          byKey.set(key, c);
        }
        if (!c.matched.some((m) => m.term === w && m.kind === "textPartial")) {
          c.matched.push({ term: w, kind: "textPartial", hits: hits.length });
        }
      }
    }
  }

  // rarity 集計済 → 各候補の matched.hits を更新しつつスコア計算
  const candidates: CandidateAgg[] = [];
  for (const c of byKey.values()) {
    const scored: ScoredTerm[] = c.matched.map((m) => ({
      term: m.term,
      kind: m.kind,
      hits: termHits.get(
        m.kind === "textPartial" ? "__partial__" + m.term : m.term
      ) ?? m.hits,
    }));
    c.matched = scored;
    c.score = scoreCandidate(scored);
    candidates.push(c);
  }
  candidates.sort(compareCandidates);

  return { candidates, termHits };
}

async function collectCandidatesWithNodeGrep(
  root: string,
  d: DomDescriptor,
  signal?: AbortSignal,
  scopedFiles?: NodeGrepFile[]
): Promise<{ candidates: CandidateAgg[]; termHits: Map<string, number> }> {
  signal?.throwIfAborted();
  const terms = buildTerms(d);
  const files = scopedFiles ?? await readNodeGrepFiles(root, signal);
  const contents = new Map(files.map(({ file, content }) => [file, content]));
  const filterTextHits = createTextHitFilter(async (file) => contents.get(file) ?? null, signal);
  let fullTextCount = 0;
  const termHits = new Map<string, number>();
  const byKey = new Map<string, CandidateAgg>();

  const termResults: { term: string; kind: TermKind; hits: SearchHit[] }[] = [];
  for (const { term, kind } of terms) {
    signal?.throwIfAborted();
    const all = searchNodeGrepFiles(files, term);
    termHits.set(term, all.length);
    if (kind !== "textFull") {
      termResults.push({ term, kind, hits: all.slice(0, TERM_HIT_CAP) });
      continue;
    }
    const text = await filterTextHits(all, term);
    fullTextCount = text.count;
    termResults.push({ term, kind, hits: text.hits });
    const other = nonTextKind(d, term);
    if (other) termResults.push({ term, kind: other, hits: text.rejected });
    else termHits.set(term, text.count);
  }
  for (const { term, kind, hits } of termResults) {
    for (const h of hits) {
      if (!withinRoot(root, h.file)) continue;
      const key = h.file + ":" + h.line;
      let c = byKey.get(key);
      if (!c) {
        c = { file: h.file, line: h.line, preview: h.preview, matched: [], score: 0 };
        byKey.set(key, c);
      }
      if (!c.matched.some((m) => m.term === term && m.kind === kind)) {
        c.matched.push({ term, kind, hits: hits.length });
      }
    }
  }

  if (fullTextCount === 0 && d.textSnippet) {
    const words = splitWords(d.textSnippet);
    for (const w of words) {
      signal?.throwIfAborted();
      const all = searchNodeGrepFiles(files, w);
      if (all.length === 0 || all.length > 100) continue;
      const { hits, count } = await filterTextHits(all, w);
      if (hits.length === 0) continue;
      termHits.set("__partial__" + w, count);
      for (const h of hits) {
        if (!withinRoot(root, h.file)) continue;
        const key = h.file + ":" + h.line;
        let c = byKey.get(key);
        if (!c) {
          c = { file: h.file, line: h.line, preview: h.preview, matched: [], score: 0 };
          byKey.set(key, c);
        }
        if (!c.matched.some((m) => m.term === w && m.kind === "textPartial")) {
          c.matched.push({ term: w, kind: "textPartial", hits: hits.length });
        }
      }
    }
  }

  const candidates: CandidateAgg[] = [];
  for (const c of byKey.values()) {
    const scored: ScoredTerm[] = c.matched.map((m) => ({
      term: m.term,
      kind: m.kind,
      hits: termHits.get(
        m.kind === "textPartial" ? "__partial__" + m.term : m.term
      ) ?? m.hits,
    }));
    c.matched = scored;
    c.score = scoreCandidate(scored);
    candidates.push(c);
  }
  candidates.sort(compareCandidates);

  return { candidates, termHits };
}

// =========================================================================
// 公開 API (シグネチャ維持)
// =========================================================================

/**
 * DOM ディスクリプタ → ソース位置。
 * 正確な位置は層A、概算の位置はファイルの手がかりとして層Bで再照合する。
 */
export async function resolveSource(
  root: string,
  d: DomDescriptor,
  opts: { signal?: AbortSignal; llm?: ResolverLlm } = {}
): Promise<ResolveResult> {
  opts.signal?.throwIfAborted();
  // 層A: 手がかりが乏しい場合やコンポーネント経由の描画は metadata を優先。
  const source = d.source;
  const approximateFile = source?.approximate && source.fileName
    ? findSourceFile(root, source.fileName)
    : null;
  let downgradedSource: ResolveResult | undefined;
  let inRange = false;
  if (source?.fileName && !source.approximate && Number.isFinite(source.lineNumber)) {
    const file = findSourceFile(root, source.fileName);
    if (file) {
      const content = await readFile(file, "utf8").catch(() => null);
      opts.signal?.throwIfAborted();
      if (content !== null) {
        const lines = content ? content.split(/\r\n?|\n/) : [];
        const line = clampLine(source.lineNumber, lines.length);
        const evidence: ResolutionEvidence[] = [
          { kind: "framework-source", detail: relative(root, file) + ":" + source.lineNumber },
        ];
        const location = { file, line, col: source.columnNumber, evidence };
        inRange = line === source.lineNumber && line <= lines.length;
        if (inRange) {
          const nearLines = (all: string[]) => all.slice(Math.max(0, line - 21), line + 20).join("\n");
          const nearby = nearLines(lines);
          const hints = sourceHints(d);
          const nearbyText = hints.some(({ kind }) => kind === "textFull")
            ? nearLines(textRegions(file, content).split(/\r\n?|\n/))
            : "";
          const matched = hints.filter(({ term, kind }) =>
            kind === "textFull" ? includesTextToken(nearbyText, term) : nearby.includes(term)
          );
          if (!hints.length || matched.length || isComponentCall(file, content, line, lines[line - 1])) {
            evidence.push(...matchEvidence(d, nearby, matched));
            return { ...location, confidence: "high" };
          }
        }
        evidence.push({
          kind: "source-mismatch",
          detail: inRange ? "指定行の前後20行に一致する手がかりがありません" : "指定行がファイルの範囲外です",
        });
        downgradedSource = { ...location, confidence: "medium" };
      }
    }
  }

  // --- 層B: 汎用クラス除外スコアリング + フォールバック ---
  let scopedCandidates: CandidateAgg[] = [];
  if (approximateFile && isAuthoringFile(approximateFile)) {
    const stats = await stat(approximateFile).catch(() => null);
    const content = stats && stats.size <= NODE_GREP_MAX_FILE_SIZE
      ? await readFile(approximateFile, { encoding: "utf8", signal: opts.signal }).catch(() => null)
      : null;
    opts.signal?.throwIfAborted();
    if (content !== null) {
      scopedCandidates = (await collectCandidatesWithNodeGrep(root, d, opts.signal, [
        { file: approximateFile, content },
      ])).candidates;
    }
  }
  // 候補全体に保護判定をかけてから preview を作り、LLM に渡す。
  const candidates = (scopedCandidates.length
    ? scopedCandidates
    : (await collectCandidates(root, d, opts.signal)).candidates).filter(
    (c) => !isProtectedPath(root, c.file)
  );

  const previewList = candidates.slice(0, 10).map(({ file, line, preview }) => ({
    file, line, preview,
  }));
  if (downgradedSource && (inRange || !candidates.length)) {
    return { ...downgradedSource, candidates: previewList };
  }
  if (!candidates.length) {
    return { file: "", confidence: "low", candidates: [], evidence: [] };
  }

  const best = candidates[0];
  const bestRare = hasRareTerm(best.matched);
  const single = candidates.length === 1;
  const ambiguousTopTie = topScoreTiedAcrossFiles(candidates);

  // confidence 判定
  // - 候補1件 かつ 希少 term(id / textSnippet) あり → high 寄り (high に寄せる)
  // - 候補1件 だが クラス等の弱信号のみ → medium
  // - 複数候補 だが best が希少 term で明確にリード → medium
  // - それ以外 → low
  let confidence: ResolveResult["confidence"];
  if (ambiguousTopTie) confidence = "low";
  else if (single && bestRare && isAuthoringFile(best.file)) confidence = "high";
  else if (single && isAuthoringFile(best.file)) confidence = "medium";
  else if (bestRare && best.score > 0) confidence = "medium";
  else confidence = "low";
  if (!isAuthoringFile(best.file)) confidence = "low";
  if ((downgradedSource || (source?.approximate && !scopedCandidates.length)) &&
      confidence === "high") confidence = "medium";

  const priorEvidence: ResolutionEvidence[] = scopedCandidates.length && approximateFile
    ? [{ kind: "framework-source", detail: relative(root, approximateFile) + " (ファイルの手がかり)" }]
    : downgradedSource?.evidence ?? [];

  // 複数候補で有力なリードが不明瞭 → LLM で最尤を選定 (キーがあれば)
  const hasClearLead =
    candidates.length === 1 || (candidates.length >= 2 &&
      best.score - (candidates[1]?.score ?? 0) >= 30);
  if (!ambiguousTopTie && !hasClearLead && hasKey()) {
    const picked = await pickWithLLM(
      root,
      d,
      candidates,
      previewList,
      opts.llm ?? resolveActiveLlm(),
      opts.signal
    );
    if (picked) {
      if (DEBUG) {
        console.log(
          `[UImaneger] resolve 層B(llm) ${picked.confidence} ${
            picked.line ? `${relative(root, picked.file)}:${picked.line}` : relative(root, picked.file)
          }`
        );
      }
      return { ...picked, evidence: [...priorEvidence, ...(picked.evidence ?? [])] };
    }
  }

  if (DEBUG) {
    console.log(
      `[UImaneger] resolve 層B ${confidence} ${relative(
        root,
        best.file
      )}:${best.line}`
    );
  }
  return {
    evidence: [...priorEvidence, ...matchEvidence(d, best.preview, best.matched)],
    file: best.file,
    line: best.line,
    confidence,
    candidates: previewList,
  };
}

async function pickWithLLM(
  root: string,
  d: DomDescriptor,
  candidates: CandidateAgg[],
  previewList: { file: string; line: number; preview: string }[],
  llm: ResolverLlm,
  signal?: AbortSignal
): Promise<ResolveResult | null> {
  const shown = candidates.slice(0, 15);
  const list = shown
    .map(
      (c, i) =>
        `${i}: ${relative(root, c.file)}:${c.line} (score=${Math.round(c.score)})\n   ${c.preview}`
    )
    .join("\n");
  const prompt = `あなたはコード位置特定の専門家です。
ユーザーがレンダリングされた画面で次の要素をクリックしました:
- tag: ${d.tag}
- id: ${d.id || "(なし)"}
- classes: ${d.classes.join(" ") || "(なし)"}
- text: ${d.textSnippet || "(なし)"}
- domPath: ${d.domPath}

この要素を生成しているソース行として最も確からしい候補を、次から1つ選んでください。
スコアは textSnippet/id の一致を重視し、汎用ユーティリティクラス(flex, px-4 等)は無視してください。
${list}

回答は候補番号の整数のみ(例: 3)。該当が無ければ -1。`;

  try {
    const ans = (
      await complete(prompt, {
        provider: llm.provider,
        model: auxModelFor(llm.provider, llm.model),
        maxTokens: 16,
        allowTruncated: true,
        signal,
      })
    ).trim();
    if (!/^-?\d+$/.test(ans)) return null;
    const idx = Number(ans);
    if (idx >= 0 && idx < shown.length) {
      const c = shown[idx];
      return {
        file: c.file,
        line: c.line,
        evidence: [
          ...matchEvidence(d, c.preview, c.matched),
          { kind: "llm-selection", detail: "候補 " + idx },
        ],
        confidence: isAuthoringFile(c.file) ? "medium" : "low",
        candidates: previewList,
      };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // LLM 失敗時はフォールバックへ
  }
  return null;
}
