import { optionalCompiler } from "./output-validator.ts";
import { auxModelFor } from "./models.ts";
import { resolveActiveLlm } from "./llm-settings.ts";
import type { LlmProviderId } from "../../src/lib/types.ts";
type ResolverLlm = { provider: LlmProviderId; model: string };
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve, relative, isAbsolute, join, sep } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { DomDescriptor, ResolutionEvidence, ResolveResult } from "./types.ts";
import { complete, hasKey } from "./claude.ts";
import { buildChildEnv } from "./child-env.ts";
import { isProtectedPath } from "./path-policy.ts";

const pExecFile = promisify(execFile);

// S15: 軽量トレース。UIM_DEBUG が設定されている時のみ1行出力。秘密は出さない。
const DEBUG = !!process.env.UIM_DEBUG;

// rg バイナリが spawn 可能かを一度だけ判定 (シェル関数や未導入環境では false → Node grep)
let rgUsable: boolean | null = null;
let rgUsableOverride: boolean | null = null;
async function isRgUsable(): Promise<boolean> {
  if (rgUsableOverride !== null) return rgUsableOverride;
  if (rgUsable !== null) return rgUsable;
  try {
    await pExecFile("rg", ["--version"], {
      maxBuffer: 1 << 16,
      env: buildChildEnv(),
      windowsHide: true,
    });
    rgUsable = true;
  } catch {
    rgUsable = false;
  }
  return rgUsable;
}

let nodeGrepTreeWalks = 0;
let nodeGrepTotalBytesCapOverride: number | null = null;

export const __resolverTestHooks = {
  forceRgUsable(value: boolean | null): void {
    rgUsableOverride = value;
    if (value === null) rgUsable = null;
  },
  resetNodeGrepTreeWalks(): void {
    nodeGrepTreeWalks = 0;
  },
  getNodeGrepTreeWalks(): number {
    return nodeGrepTreeWalks;
  },
  setNodeGrepTotalBytesCapForTest(value: number | null): void {
    nodeGrepTotalBytesCapOverride = value;
  },
  collectCandidates(root: string, d: DomDescriptor, signal?: AbortSignal) {
    return collectCandidates(root, d, signal);
  },
};

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".omc",
  ".next",
  ".svelte-kit",
  ".nuxt",
  ".docusaurus",
  ".vinxi",
  ".output",
  "_site",
  ".deno",
  "vendor",
  "target",
  "coverage",
  ".cache",
  ".dart_tool",
  ".gradle",
  "Pods",
  "DerivedData",
  ".expo",
]);
const RG_IGNORE_ARGS: string[] = [...IGNORE_DIRS].flatMap((dir) => [
  "-g",
  `!**/${dir}/**`,
]);
// テキストとして検索する拡張子 (バイナリ回避)
const TEXT_EXT =
  /\.(tsx?|jsx?|mjs|cjs|vue|svelte|astro|html?|css|scss|sass|less|md|mdx|json|ya?ml|php|rb|erb|py|go|java|kt|rs|c|h|cpp|cs|swift|dart|xaml|axaml|qml|xml|slint|ex|exs|txt|hbs|ejs|pug|twig|cshtml|vbhtml|razor|jsp|jspx|tag|ftl|mustache|liquid|njk|nunjucks|heex|leex|haml|slim|jinja2?|j2|tera|askama|tmpl|templ)$/i;
const AUTHORING_EXT =
  /\.(tsx?|jsx?|vue|svelte|astro|html?|mdx|php|erb|dart|xaml|axaml|qml|xml|slint|swift|kt|hbs|ejs|pug|twig|cshtml|vbhtml|razor|jsp|jspx|tag|ftl|mustache|liquid|njk|nunjucks|heex|leex|haml|slim|jinja2?|j2|tera|askama|tmpl|templ)$/i;
const NODE_GREP_FILE_CAP = 6000; // 暴走防止
const NODE_GREP_MAX_FILE_SIZE = 1.5 * 1024 * 1024;
const NODE_GREP_TOTAL_BYTES_CAP = 200 * 1024 * 1024;
const RG_TERM_CONCURRENCY = 4;
const RG_MAX_PER_FILE = 5;
const TERM_HIT_CAP = 20;
const TEXT_PARSE_FILE_CAP = 200; // 1 回の解決で構文木を作るファイル数の上限 (超過分は正規表現で近似)

interface SearchHit {
  file: string;
  line: number;
  preview: string;
}

interface NodeGrepFile {
  file: string;
  content: string;
}

/** タームが CJK 文字を含むか (短い CJK 熟語も検索対象にするため)。
 *  U+3000〜U+9FFF: CJK 記号/ひらがな/カタカナ/CJK 統合漢字 等
 *  U+F900〜U+FAFF: CJK 互換漢字 */
function hasCJK(s: string): boolean {
  return /[\u3000-\u9fff\uf900-\ufaff]/.test(s);
}

/** 検索層が扱う最小長。ASCII は従来通り 3 文字以上、CJK 含みは 1 文字以上。 */
function isSearchableTerm(term: string): boolean {
  if (!term) return false;
  return hasCJK(term) || term.length >= 3;
}

/** rg 非依存の Node 実装 grep (固定文字列, 行マッチ)。rg が無い環境のフォールバック。 */
async function nodeGrep(
  root: string,
  term: string,
  max = Infinity,
  signal?: AbortSignal
): Promise<{ file: string; line: number; preview: string }[]> {
  signal?.throwIfAborted();
  if (!isSearchableTerm(term)) return [];
  const out: { file: string; line: number; preview: string }[] = [];
  let filesScanned = 0;

  async function walk(dir: string): Promise<void> {
    signal?.throwIfAborted();
    nodeGrepTreeWalks++;
    if (out.length >= max || filesScanned >= NODE_GREP_FILE_CAP) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      signal?.throwIfAborted();
      if (out.length >= max || filesScanned >= NODE_GREP_FILE_CAP) return;
      const full = join(dir, ent.name);
      // 隠し名・node_modules はファイルも辿らない(path-policy と同じ規則)。
      if (isHiddenOrNodeModules(ent.name)) continue;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        await walk(full);
      } else if (ent.isFile()) {
        if (!TEXT_EXT.test(ent.name)) continue;
        filesScanned++;
        let content: string;
        try {
          const s = await stat(full);
          if (s.size > NODE_GREP_MAX_FILE_SIZE) continue; // 巨大ファイルskip
          content = await readFile(full, "utf8");
        } catch (err) {
          if (signal?.aborted) throw err;
          continue;
        }
        signal?.throwIfAborted();
        if (!content.includes(term)) continue;
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(term)) {
            out.push({
              file: resolve(full),
              line: i + 1,
              preview: lines[i].trim().slice(0, 200),
            });
            if (out.length >= max) return;
          }
        }
      }
    }
  }

  await walk(root);
  return out;
}

async function readNodeGrepFiles(
  root: string,
  signal?: AbortSignal
): Promise<NodeGrepFile[]> {
  signal?.throwIfAborted();
  const files: NodeGrepFile[] = [];
  let filesScanned = 0;
  let totalBytes = 0;
  let totalBytesCapReached = false;
  const totalBytesCap = nodeGrepTotalBytesCapOverride ?? NODE_GREP_TOTAL_BYTES_CAP;

  function stopForTotalBytesCap(nextFileSize: number): boolean {
    if (totalBytes >= totalBytesCap || totalBytes + nextFileSize > totalBytesCap) {
      totalBytesCapReached = true;
      if (DEBUG) {
        console.log(
          `[UImaneger] node-grep stopped at total byte cap (${Math.round(
            totalBytes / 1024 / 1024
          )}MB/${Math.round(totalBytesCap / 1024 / 1024)}MB)`
        );
      }
      return true;
    }
    return false;
  }

  async function walk(dir: string): Promise<void> {
    signal?.throwIfAborted();
    nodeGrepTreeWalks++;
    if (filesScanned >= NODE_GREP_FILE_CAP || totalBytesCapReached) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      signal?.throwIfAborted();
      if (filesScanned >= NODE_GREP_FILE_CAP || totalBytesCapReached) return;
      const full = join(dir, ent.name);
      // 隠し名・node_modules はファイルも辿らない(path-policy と同じ規則)。
      if (isHiddenOrNodeModules(ent.name)) continue;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        await walk(full);
      } else if (ent.isFile()) {
        if (!TEXT_EXT.test(ent.name)) continue;
        filesScanned++;
        try {
          const s = await stat(full);
          if (s.size > NODE_GREP_MAX_FILE_SIZE) continue;
          // Node grep caches file contents; stop before reading beyond the total cap.
          if (stopForTotalBytesCap(s.size)) return;
          const content = await readFile(full, "utf8");
          signal?.throwIfAborted();
          totalBytes += s.size;
          files.push({ file: resolve(full), content });
        } catch (err) {
          if (signal?.aborted) throw err;
          continue;
        }
      }
    }
  }

  await walk(root);
  return files;
}

function searchNodeGrepFiles(
  files: NodeGrepFile[],
  term: string,
  max = Infinity
): { file: string; line: number; preview: string }[] {
  if (!isSearchableTerm(term)) return [];
  const out: { file: string; line: number; preview: string }[] = [];
  for (const f of files) {
    if (out.length >= max) break;
    if (!f.content.includes(term)) continue;
    const lines = f.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(term)) {
        out.push({
          file: f.file,
          line: i + 1,
          preview: lines[i].trim().slice(0, 200),
        });
        if (out.length >= max) break;
      }
    }
  }
  return out;
}

function isHiddenOrNodeModules(name: string): boolean {
  return name.startsWith(".") || name.toLowerCase() === "node_modules";
}

function withinRoot(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// =========================================================================
// 層B 精度向上のための純関数群 (scripts/resolver-selftest.mjs で検証)
// =========================================================================

/**
 * Tailwind 等の汎用ユーティリティクラスを判定する。
 * 汎用クラスは「どのプロジェクトでも頻出するためソース特定のノイズになる」ため
 * スコアを大幅に下げる/候補から外す判断材料に使う。
 */
const GENERIC_CLASS_SET = new Set<string>([
  // レイアウト骨格
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "block",
  "inline-block",
  "inline",
  "hidden",
  "contents",
  "flow-root",
  "container",
  // 位置
  "relative",
  "absolute",
  "fixed",
  "sticky",
  // 変換/遷移/アニメーションの基底
  "transition",
  "transform",
  "animate-none",
  "animate-spin",
  "animate-pulse",
  "animate-bounce",
  // その他出現率が極めて高いもの
  "overflow-hidden",
  "overflow-auto",
  "overflow-scroll",
  "overflow-visible",
  "w-full",
  "h-full",
  "max-w-full",
  "rounded",
  "rounded-full",
  "rounded-none",
  "shadow",
  "shadow-none",
  "font-bold",
  "font-normal",
  "font-medium",
  "font-semibold",
  "font-light",
  "font-thin",
  "font-extrabold",
  "font-black",
  "italic",
  "not-italic",
  "uppercase",
  "lowercase",
  "normal-case",
  "truncate",
  "line-clamp-1",
  "line-clamp-2",
  "line-clamp-3",
  "line-through",
  "no-underline",
  "underline",
]);

// 汎用ユーティリティ (Tailwind 等) のプロパティ名。compound プレフィックスも含む。
const PROPERTY_PREFIXES = new Set<string>([
  "p", "px", "py", "pt", "pr", "pb", "pl",
  "m", "mx", "my", "mt", "mr", "mb", "ml",
  "gap", "space", "w", "h", "size", "min", "max",
  "text", "font", "leading", "tracking",
  "bg", "from", "via", "to", "border", "rounded", "shadow", "outline", "ring",
  "opacity", "z", "top", "left", "right", "bottom", "inset",
  "grid", "col", "row", "flex", "justify", "items", "self", "place", "order",
  "rotate", "scale", "translate", "skew", "duration", "ease", "transition", "transform",
  "overflow", "cursor", "pointer", "select", "divide", "animate", "decoration",
  "align", "list", "placeholder", "accent", "caret", "blur", "grayscale", "invert",
  "saturate", "sepia", "backdrop", "aspect", "filter", "mix", "container", "float",
]);

// 値セグメントとして許容する scale/keyword (色名・サイズ・状態名)
const COLOR_NAMES = new Set<string>([
  "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal",
  "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink",
  "rose", "slate", "gray", "zinc", "neutral", "stone",
  "black", "white", "transparent", "current", "inherit", "warm", "cool",
]);
const SCALE_KEYWORDS = new Set<string>([
  "auto", "full", "none", "screen", "px", "base",
  "sm", "md", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl", "xs",
]);
const LAYOUT_KEYWORDS = new Set<string>([
  "center", "start", "end", "between", "around", "evenly", "stretch",
  "visible", "hidden", "collapse", "nowrap", "wrap", "reverse",
  "columns", "line", "circle", "all", "default", "normal",
  "thin", "extralight", "light", "medium", "semibold", "bold", "extrabold", "black",
  "italic", "deep", "underline", "default", "resize",
]);
const MODIFIER_SEGMENTS = new Set<string>([
  "x", "y", "t", "r", "b", "l",
  "cols", "rows", "row", "col", "reverse", "nowrap", "wrap",
  "grow", "shrink", "auto", "1", "none",
]);

/** クラス名が Tailwind 等の汎用ユーティリティか (低スコア/除外判定に使用) */
export function isGenericClass(cls: string): boolean {
  if (!cls) return false;
  if (GENERIC_CLASS_SET.has(cls)) return true;
  // PascalCase のコンポーネントクラスは汎用ユーティリティではない
  if (/^[A-Z]/.test(cls)) return false;
  // variant (sm:/hover:/md:.../group-hover:) を除去
  let s = cls;
  while (/^[a-z][\w-]*:/.test(s)) {
    s = s.replace(/^[a-z][\w-]*:/, "");
  }
  if (GENERIC_CLASS_SET.has(s)) return true;
  // 負のユーティリティ (-translate-y-1 等) は先頭の - を無視
  if (s.startsWith("-")) s = s.slice(1);
  const segs = s.split("-");
  if (segs.length === 0) return false;
  const prop = segs[0];
  if (!PROPERTY_PREFIXES.has(prop)) return false;
  const rest = segs.slice(1);
  for (const seg of rest) {
    if (!seg) return false;
    if (/^\d+(?:\.\d+)?(?:\/\d+)?$/.test(seg)) continue; // 数値 scale
    if (/^\[[^\]]+\]$/.test(seg)) continue; // 任意値 [..]
    if (COLOR_NAMES.has(seg)) continue;
    if (SCALE_KEYWORDS.has(seg)) continue;
    if (LAYOUT_KEYWORDS.has(seg)) continue;
    if (MODIFIER_SEGMENTS.has(seg)) continue;
    return false; // 汎用 scale/keyword に合致しない = 固有クラス
  }
  return true;
}

/** DOM ディスクリプタから検索タームを構築 (kind = 重み種別) */
export type TermKind =
  | "textFull"
  | "textPartial"
  | "id"
  | "attribute"
  | "component"
  | "classSpecific"
  | "classGeneric";

export interface ScoredTerm {
  term: string;
  kind: TermKind;
  /** その term がリポジトリ全体で返したヒット数 (rarity 計算用)。未集計なら 0 */
  hits: number;
}

/** テキストを語単位に分割 (長すぎる textSnippet を部分一致させるフォールバック用) */
export function splitWords(text: string): string[] {
  if (!text) return [];
  const words = text
    .replace(/[`"'*#]/g, " ")
    .split(/[\s.,!?;:()/|<>]+/)
    .map((w) => w.trim())
    // 非ASCII (CJK など) は短くても残す。ASCII は 3〜40 文字で残す。
    .filter(
      (w) => (w.length >= 1 && /[^\x00-\x7F]/.test(w)) || (w.length >= 3 && w.length <= 40)
    );
  // 重複排除しつつ順序維持
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

const stableAttributes = new Set([
  "data-testid",
  "data-test",
  "data-cy",
  "data-component",
  "data-source",
  "aria-label",
  "name",
  "title",
]);

function attributeHints(d: DomDescriptor): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(d.attrs ?? {})) {
    if (stableAttributes.has(name.toLowerCase())) values.push(value);
  }
  return values.concat(Object.values(d.hints ?? {}));
}

/** descriptor → kind 付き term 一覧 (検索順序を保つ) */
export function buildTerms(d: DomDescriptor): { term: string; kind: TermKind }[] {
  const out: { term: string; kind: TermKind }[] = [];
  const seen = new Set<string>();
  const add = (value: unknown, kind: TermKind) => {
    if (typeof value !== "string") return;
    const term = value.trim();
    if (!isSearchableTerm(term) || term.length > 200 || seen.has(term)) return;
    seen.add(term);
    out.push({ term, kind });
  };

  const text = d.textSnippet?.trim() ?? "";
  if (text.length >= 4 || hasCJK(text)) add(text, "textFull");
  add(d.id, "id");

  for (const value of attributeHints(d)) add(value, "attribute");
  add(d.accessibilityId, "id");
  add(d.vue?.name, "component");
  add(d.widgetType, "component");

  for (const c of d.classes) {
    add(c, isGenericClass(c) ? "classGeneric" : "classSpecific");
  }
  return out;
}

const KIND_WEIGHT: Record<TermKind, number> = {
  textFull: 100,
  id: 80,
  attribute: 70,
  component: 65,
  textPartial: 40,
  classSpecific: 30,
  classGeneric: 2,
};

/** matchTerm がどれだけ希少かを加味して重みを乗せる */
export function termWeight(kind: TermKind, hits: number): number {
  let w = KIND_WEIGHT[kind];
  // ヒット数が少ないほど希少 → 強い信号
  let rarity = 1;
  if (hits <= 0) rarity = 1; // 集計前/未使用なので変動なし
  else if (hits <= 1) rarity = 1.5;
  else if (hits <= 3) rarity = 1.25;
  else if (hits <= 10) rarity = 1.0;
  else if (hits <= 30) rarity = 0.7;
  else rarity = 0.4; // 至る所にある → ノイズ
  return w * rarity;
}

/**
 * 候補 1 件のスコアを、マッチした term 群から算出する純関数。
 * 複数 term に同時マッチすると加算されるので、textSnippet + id + 固有クラス
 * すべてにマッチする行が最も高得点。
 */
export function scoreCandidate(
  matched: ScoredTerm[]
): number {
  let s = 0;
  for (const m of matched) {
    s += termWeight(m.kind, m.hits);
  }
  return s;
}

/** 希少 term (高信号) が 1 つでもマッチしているか */
export function hasRareTerm(matched: ScoredTerm[]): boolean {
  return matched.some(
    (m) =>
      (m.kind === "textFull" ||
        m.kind === "id" ||
        m.kind === "attribute" ||
        m.kind === "component" ||
        m.kind === "textPartial") &&
      m.hits <= 10
  );
}

// =========================================================================
// ripgrep ラッパ
// =========================================================================

/** ripgrep でリテラル検索。{file,line,preview}[] を返す。 */
async function rgSearch(
  root: string,
  term: string,
  max = 20,
  signal?: AbortSignal,
  maxPerFile = RG_MAX_PER_FILE
): Promise<SearchHit[]> {
  signal?.throwIfAborted();
  if (!isSearchableTerm(term)) return [];
  if (!(await isRgUsable())) return nodeGrep(root, term, max, signal);
  const parse = (stdout: string) => {
    const out: { file: string; line: number; preview: string }[] = [];
    for (const line of stdout.split("\n")) {
      const m = line.match(/^(.*?):(\d+):(.*)$/);
      if (!m) continue;
      out.push({
        file: resolve(m[1]),
        line: Number(m[2]),
        preview: m[3].trim().slice(0, 200),
      });
      if (out.length >= max) break;
    }
    return out;
  };
  try {
    const { stdout } = await pExecFile(
      "rg",
      [
        "--fixed-strings",
        "--line-number",
        "--no-heading",
        "--color=never",
        "--no-messages",
        ...(Number.isFinite(maxPerFile) ? [`--max-count=${maxPerFile}`] : []),
        ...RG_IGNORE_ARGS,
        "--",
        term,
        root,
      ],
      {
        maxBuffer: 4 * 1024 * 1024,
        env: buildChildEnv(),
        windowsHide: true,
        ...(signal ? { signal } : {}),
      }
    );
    return parse(stdout);
  } catch (e: any) {
    if (signal?.aborted) throw e;
    // rg は exit 1=一致なし、exit 2=一部読めないファイルがあった場合でも
    // stdout には有効なマッチが入る。stdout があれば解析する。
    if (e && typeof e.stdout === "string" && e.stdout) return parse(e.stdout);
    return []; // 一致なし or rg 無し
  }
}

/**
 * リポジトリ全体での term の総マッチ件数を数える (rarity 計算用)。
 * rgSearch は候補位置取得のため上限20で打ち切るので、希少性判定には
 * 上限なしのカウント専用クエリ(--count-matches)を使う。
 */
async function rgCount(
  root: string,
  term: string,
  signal?: AbortSignal
): Promise<number> {
  signal?.throwIfAborted();
  if (!isSearchableTerm(term)) return 0;
  if (!(await isRgUsable())) return (await nodeGrep(root, term, Infinity, signal)).length;
  const parse = (stdout: string) => {
    let total = 0;
    for (const line of stdout.split("\n")) {
      const n = parseInt(line, 10);
      if (!Number.isNaN(n)) total += n;
    }
    return total;
  };
  try {
    const { stdout } = await pExecFile(
      "rg",
      [
        "--fixed-strings",
        "--count-matches",
        "--no-filename",
        "--color=never",
        "--no-messages",
        ...RG_IGNORE_ARGS,
        "--",
        term,
        root,
      ],
      {
        maxBuffer: 4 * 1024 * 1024,
        env: buildChildEnv(),
        windowsHide: true,
        ...(signal ? { signal } : {}),
      }
    );
    return parse(stdout);
  } catch (e: any) {
    if (signal?.aborted) throw e;
    // exit 2 (一部読めず) でも stdout のカウントは有効
    if (e && typeof e.stdout === "string" && e.stdout) return parse(e.stdout);
    return 0; // 一致なし(rg exit 1) or rg 無し
  }
}

// =========================================================================
// 候補収集 + スコアリング
// =========================================================================

interface CandidateAgg {
  file: string;
  line: number;
  preview: string;
  matched: ScoredTerm[];
  score: number;
}

function isAuthoringFile(file: string): boolean {
  return AUTHORING_EXT.test(file);
}

function comparePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareCandidates(a: CandidateAgg, b: CandidateAgg): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.file === b.file) return a.line - b.line;

  const aAuthoring = isAuthoringFile(a.file);
  const bAuthoring = isAuthoringFile(b.file);
  if (aAuthoring !== bAuthoring) return aAuthoring ? -1 : 1;

  return comparePath(a.file, b.file);
}

function topScoreTiedAcrossFiles(candidates: CandidateAgg[]): boolean {
  if (candidates.length < 2) return false;
  const topScore = candidates[0].score;
  if (topScore <= 1) return false;
  const topFile = candidates[0].file;
  return candidates.some((c) => c.score === topScore && c.file !== topFile);
}

function matchEvidence(
  d: DomDescriptor, text: string, matched: ReturnType<typeof buildTerms>
): ResolutionEvidence[] {
  const evidence: ResolutionEvidence[] = [];
  const tags = text.matchAll(/<([\w:.-]+)(?=[\s/>])/g);
  if (Array.from(tags).some(([, tag]) => tag.toLowerCase() === d.tag.toLowerCase())) {
    evidence.push({ kind: "tag-match", detail: d.tag });
  }
  for (const { kind, term } of matched) {
    evidence.push({
      kind: kind === "component" ? "component-match"
        : kind === "textFull" || kind === "textPartial" ? "text-match" : "attribute-match",
      detail: term,
    });
  }
  return evidence;
}

// 層Aでは短いテキストや ID も使えるが、タグや汎用クラスだけでは位置を裏付けられない。
function sourceHints(d: DomDescriptor): ReturnType<typeof buildTerms> {
  const hints = new Map<string, TermKind>();
  const add = (value: string | undefined, kind: TermKind, minLength = 1) => {
    if (typeof value !== "string") return;
    const term = value.trim();
    if (term.length >= minLength && !hints.has(term)) hints.set(term, kind);
  };
  add(d.textSnippet, "textFull");
  add(d.id, "id");
  add(d.accessibilityId, "id");
  for (const value of attributeHints(d)) add(value, "attribute", 2);
  return Array.from(hints, ([term, kind]) => ({ term, kind }));
}

const COMPONENT_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx"]);
const SCRIPT_EXTENSIONS = new Set([...COMPONENT_EXTENSIONS, ".cjs", ".mjs"]);
function scriptExtension(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot < 0 ? "" : file.slice(dot).toLowerCase();
}

// マークアップを持たない言語 (文字列リテラルだけを見る) と、テキストを記号で囲まない言語。
const LITERAL_ONLY_EXT = /\.(css|scss|sass|less|json|ya?ml|rb|py|go|java|kt|rs|c|h|cpp|cs|swift|dart|qml|slint|exs?)$/i;
const BARE_TEXT_EXT = /\.(mdx?|txt|pug|haml|slim)$/i;

const blank = (s: string) => s.replace(/[^\r\n]/g, "\0");

// 直前が文字の引用符は don't のようなアポストロフィ。
const LITERAL = /(?<![\p{L}\p{N}_])(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`)/gsu;

/** 式の中の文字列リテラルだけを残し、識別子や関数呼び出しを潰す。 */
function literalsOnly(code: string): string {
  let out = "";
  let pos = 0;
  for (const m of code.matchAll(LITERAL)) {
    out += blank(code.slice(pos, m.index)) + m[0];
    pos = m.index + m[0].length;
  }
  return out + blank(code.slice(pos));
}

const QUOTED = "\"[^\"]*\"|'[^']*'|`[^`]*`";
const BRACED = String.raw`\{(?:[^{}]|\{[^{}]*\})*\}`;
const PARENS = `\\((?:${QUOTED}|[^()"'\`]|\\((?:${QUOTED}|[^()"'\`])*\\))*\\)`;
// 属性名は HTML と同じく、空白と区切り記号以外なら Unicode でも記号でもよい。
const ATTR_CHAR = "[^\\s=/>\"'`<(){},]";
// @click / v-on: / x-on: / on:click / onClick / (click)。onLabel や only などイベントでない名前は除く。
const EVENT_NAME = String.raw`["']?(?:(?:@|v-on:|x-on:|on:|on-|on(?!(?:e|ly|ce|line|label|text|icon|value|color)(?![\p{L}\p{N}_]))(?=[\p{L}\p{N}_]))${ATTR_CHAR}*|\(${ATTR_CHAR}+\))["']?`;
const EVENT_NAME_ONLY = new RegExp(`^${EVENT_NAME}$`, "iu");
/** 構文木の JSX 属性名用。onLabel などの除外は EVENT_NAME と揃え、onboarding のような小文字続きは含めない。 */
const isJsxEventName = (name: string) => /^on(?:[A-Z]|:)/.test(name) && EVENT_NAME_ONLY.test(name);
// 値が { で始まる場合、終わりは braceEnd で探す。
const EVENT_ATTR = new RegExp(`(?<=^|[\\s"'(,{:])${EVENT_NAME}\\s*=\\s*(?:${QUOTED}|\\{)`, "giu");
// Haml の属性は { onclick: "..." } / { :onclick => "..." } とも書ける。
const HAML_EVENT_ATTR = new RegExp(
  `(?<=^|[\\s"'(,{:])${EVENT_NAME}\\s*(?:=>|=|:)\\s*(?:${QUOTED}|\\{)`, "giu"
);
// 値が式になる束縛属性 (:label / v-if / x-text / [label] / *ngIf)。
const BOUND_ATTR = new RegExp(
  String.raw`(?<=[\s"'(,])(["']?(?::${ATTR_CHAR}+|v-(?!on:)${ATTR_CHAR}+|x-(?:bind:${ATTR_CHAR}+|text|html|show|if|for|data|model|init|effect)|bind:${ATTR_CHAR}+|\[${ATTR_CHAR}+\]|\*ng\w+)["']?\s*=\s*)(${QUOTED})`,
  "gu"
);

const JS_STRING = /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/sy;
const JS_REGEX = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\//y;
const BALANCED = new RegExp(BRACED, "y");
const UNCLOSED_SCAN_CAP = 20;
// 直後の / が除算ではなく正規表現の開始になる記号とキーワード (obj.return のようなプロパティ名は除く)。
const BEFORE_REGEX =
  /(?:[(,=:[!&|?{;]|=>|(?<![\p{L}\p{N}_$.])(?:return|throw|case|typeof|void|delete|in|of|instanceof|yield|await|new|else|do))$/u;

/**
 * open にある { や ( と対になる括弧の次の位置。open がプロパティの : なら、その値の直後の区切り (, ; や外側の閉じ括弧) の位置。
 * 文字列・コメント・正規表現の中の括弧は数えない。閉じていなければ -1。
 */
function braceEnd(code: string, open: number): number {
  const value = code[open] === ":";
  const [opening, closing] = code[open] === "{" ? ["{`", "}"] : ["{([`", "})]"];
  const stack: string[] = [];
  let previous = open; // 空白とコメントを除いた直前の文字の位置
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (stack.at(-1) === "`") {
      if (c === "\\") i++;
      else if (c === "`") stack.pop();
      else if (c === "$" && code[i + 1] === "{") {
        stack.push("{");
        i++;
      }
      previous = i;
      continue;
    }
    if (value && !stack.length && (c === "," || c === ";" || closing.includes(c))) return i;
    if (opening.includes(c)) stack.push(c);
    else if (closing.includes(c)) {
      stack.pop();
      if (!stack.length && !value) return i + 1;
    } else if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const line = code[i + 1] === "/";
      const end = code.indexOf(line ? "\n" : "*/", i + 2);
      if (end < 0) break;
      i = line ? end : end + 1;
      continue;
    } else {
      // 文字の直後の引用符はアポストロフィ、値の直後の / は除算とみなす。
      // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 直前の 1 コード単位だけを文字クラスで判定
      const token = (c === '"' || c === "'") && !/[\p{L}\p{N}_]/u.test(code[i - 1]) ? JS_STRING
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 末尾のキーワード照合は最大 12 コード単位
        : c === "/" && BEFORE_REGEX.test(code.slice(Math.max(open, previous - 11), previous + 1)) ? JS_REGEX : null;
      if (token) {
        token.lastIndex = i;
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- sticky で開始位置を固定し、エスケープ・文字クラス・通常文字の先頭が互いに排他
        if (token.test(code)) i = token.lastIndex - 1;
      }
    }
    if (!/\s/.test(c)) previous = i;
  }
  return -1;
}

/** イベントハンドラを、値の末尾まで潰す。 */
function maskEvents(code: string, event = EVENT_ATTR): string {
  let out = "";
  let pos = 0;
  let unclosed = 0;
  event.lastIndex = 0;
  for (let m = event.exec(code); m; m = event.exec(code)) {
    let end = event.lastIndex;
    if (m[0].endsWith("{")) {
      const open = end - 1;
      // 閉じない括弧は毎回末尾まで走査するので、壊れたソースで時間を使い切らないよう回数を限る。
      end = unclosed < UNCLOSED_SCAN_CAP ? braceEnd(code, open) : -1;
      if (end < 0) {
        unclosed++;
        // 字句を読み違えた場合に備え、浅い括弧だけは単純に数えて閉じる。
        BALANCED.lastIndex = open;
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- sticky で開始位置を固定し、内側の括弧は 1 段のみ、通常文字は括弧を含まない
        if (!BALANCED.test(code)) continue;
        end = BALANCED.lastIndex;
      }
      event.lastIndex = end;
    }
    out += code.slice(pos, m.index) + blank(code.slice(m.index, end));
    pos = end;
  }
  return out + code.slice(pos);
}

// 空白とコメント。
const GAP = String.raw`(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n]*[\r\n])*`;
// 算出プロパティ名の [ から文字列の直前まで (括弧で包んだものも含む)。
const COMPUTED_OPEN = String.raw`\[${GAP}(?:\(${GAP})*`;
// { onClick: ... } / { "onClick": ... } / { ["onClick"]: ... } / { async onClick(...) { ... } } のキーと直後の記号。
// 文字列の中をキーと誤認しないよう、キーでない 1 行の文字列は 2 番目以降の選択肢で読み飛ばす。
const EVENT_PROPERTY = new RegExp(
  `(?=["']?on|async|\\*|\\[)(?<=[{,]${GAP})(?:async(?:\\s+|(?=\\[)))?(?:\\*\\s*)?` +
    `(?:(on[\\p{L}\\p{N}_$]*)|"(on[^"\\\\\\r\\n]*)"|'(on[^'\\\\\\r\\n]*)'` +
    `|${COMPUTED_OPEN}(?:"(on[^"\\\\\\r\\n]*)"|'(on[^'\\\\\\r\\n]*)'|\`(on[^\`\\\\$\\r\\n]*)\`)${GAP}(?:\\)${GAP})*\\])${GAP}[:(]` +
    `|(?<![\\p{L}\\p{N}_])(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*')`,
  "gu"
);
const METHOD_BODY = /\s*(?::[^={};,()]*)?\{/y;

/** オブジェクトリテラルのイベントハンドラを、構文木を使わずに値やメソッド本体の末尾まで潰す。 */
function maskEventProperties(code: string): string {
  let out = "";
  let pos = 0;
  let unclosed = 0;
  EVENT_PROPERTY.lastIndex = 0;
  for (let m = EVENT_PROPERTY.exec(code); m; m = EVENT_PROPERTY.exec(code)) {
    const name = m.slice(1).find(Boolean);
    if (!name || !isJsxEventName(name)) continue;
    const next = EVENT_PROPERTY.lastIndex;
    let end = braceEnd(code, next - 1);
    if (end >= 0 && m[0].endsWith("(")) {
      METHOD_BODY.lastIndex = end;
      if (!METHOD_BODY.test(code)) continue; // メソッド定義ではなく、ただの呼び出し
      end = braceEnd(code, METHOD_BODY.lastIndex - 1);
    }
    if (end < 0) {
      // 閉じない括弧は毎回末尾まで走査するので、回数を限る。
      if (++unclosed >= UNCLOSED_SCAN_CAP) break;
      continue;
    }
    out += code.slice(pos, m.index) + blank(code.slice(m.index, end));
    pos = EVENT_PROPERTY.lastIndex = end;
  }
  return out + code.slice(pos);
}

/** イベントハンドラの値を潰し、束縛属性の値は中の文字列リテラルだけにする。 */
function maskAttributes(code: string, event = EVENT_ATTR): string {
  return maskEvents(code, event).replace(BOUND_ATTR, (_, name: string, value: string) =>
    name + "\0" + literalsOnly(value.slice(1, -1)) + "\0");
}

// 式の中にマークアップがある場合は、その表示テキストを残すため対象から外す (フラグメント <>...</> も含む)。
const EXPRESSION = /\{(?![^{}]*<\/?[\p{L}>])[^{}]*\}/gu;
const markupTag = (start: string) =>
  new RegExp(`<\\/?${start}(?:${QUOTED}|${BRACED}|[^<>"'\`{}])*>`, "gu");
const tagName = (start: string) => new RegExp(`<\\/?${start}[\\p{L}\\p{M}\\p{N}_$:.-]*`, "gu");
// HTML のタグ名は ASCII で始まる (<保存> は地の文)。JSX の部品名は Unicode でも始まる。
const HTML_TAG = [markupTag("[A-Za-z]"), tagName("[A-Za-z]")];
const JSX_TAG = [markupTag("[\\p{L}_$]"), tagName("[\\p{L}_$]")];

/** 地の文に混じるタグから、タグ名と属性名を潰す (属性値は残す)。 */
function maskTags(text: string, [tag, name] = HTML_TAG): string {
  return text.replace(tag, literalsOnly).replace(name, blank);
}

function markdownText(content: string, mdx: boolean, ast: boolean): string {
  let code = content.replace(/<!--[\s\S]*?-->/g, blank);
  if (mdx) {
    // ESM ブロックは空行で終わる。
    code = code.replace(
      /^(?:import\s+(?:["'{*]|[\w$]+\s*(?:,|from\b))|export\s+(?:default|const|let|var|function|async|class|\{|\*))[\s\S]*?(?=\r?\n[ \t]*\r?\n|$(?![\s\S]))/gm,
      (block) => textRegions("block.tsx", block, ast)
    );
    code = maskAttributes(code).replace(EXPRESSION, literalsOnly);
  }
  return maskTags(maskAttributes(code), mdx ? JSX_TAG : HTML_TAG);
}

const TEMPLATE_KEYWORD =
  /^(?:if|unless|else|each|for|while|case|when|default|include|extends|block|append|prepend|mixin|doctype)$/;
const INDENTED_TAG = String.raw`[A-Za-z][\w-]*(?::[\w-]+)*`;
const PUG_HEAD = new RegExp(`(${INDENTED_TAG})?(?:[.#][\\w-]+)*(?:${PARENS})?`, "y");
const SLIM_HEAD = new RegExp(
  `(${INDENTED_TAG})?(?:[.#][\\w-]+)*(?:${PARENS}|${BRACED})?(?:[ \\t]+[\\w:@.-]+=(?:${QUOTED}|[^\\s"'\`]+))*`, "y"
);
const HAML_HEAD = new RegExp(`(%${INDENTED_TAG})?(?:[.#][\\w-]+)*(?:${BRACED}|${PARENS})*`, "y");

/** Pug / Slim / Haml。行頭のタグ・属性名・コードを潰し、地の文と文字列リテラルを残す。 */
function indentedText(content: string, lang: string): string {
  const haml = lang === "haml";
  const head = haml ? HAML_HEAD : lang === "slim" ? SLIM_HEAD : PUG_HEAD;
  const inline = (s: string) =>
    maskTags(s.replace(/#\{[^{}]*\}/g, literalsOnly).replace(/#\[[\w-]+/g, blank));
  let out = "";
  let pos = 0;
  // 字下げが続く間、丸ごとテキスト (p. や |) またはコメント・スクリプトとして扱う範囲。
  let block: { indent: number; text: boolean } | null = null;
  const take = (transform: (s: string) => string) => {
    const newline = content.indexOf("\n", pos);
    const end = newline < 0 ? content.length : newline + 1;
    out += transform(content.slice(pos, end));
    pos = end;
  };
  while (pos < content.length) {
    const indent = /^[ \t]*/.exec(content.slice(pos, pos + 1000))![0].length;
    const newline = content.indexOf("\n", pos);
    // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 行頭の固定文字列と文字クラスの単一反復、または固定語の検索のみ
    const line = content.slice(pos + indent, newline < 0 ? content.length : newline).trimEnd();
    if (!line) { take((s) => s); continue; }
    if (block && indent > block.indent) { take(block.text ? inline : blank); continue; }
    block = null;
    out += content.slice(pos, pos + indent);
    pos += indent;

    if (line.startsWith("//") || (lang !== "pug" && line.startsWith("/")) || line.startsWith("-#")) {
      block = { indent, text: false };
      take(blank);
    } else if (line.startsWith("|") || (lang === "slim" && line.startsWith("'"))) {
      block = { indent, text: true };
      take(inline);
    } else if (/^:[\w-]+/.test(line) || /^(?:javascript|css|scss|sass|coffee):$/.test(line)) {
      block = { indent, text: !/script|css|sass|coffee/.test(line) };
      take(blank);
    } else if (/^(?:[-=+]|[!&]=)/.test(line)) {
      take(literalsOnly);
    } else {
      while (true) {
        head.lastIndex = pos;
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- sticky で位置を固定し、タグ・属性の区切りと引用符を各反復の本文から除外
        const m = head.exec(content)!;
        out += literalsOnly(maskAttributes(m[0], haml ? HAML_EVENT_ATTR : EVENT_ATTR));
        pos += m[0].length;
        const end = content.indexOf("\n", pos);
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 行頭の空白列は単一反復、タグ名とキーワードは固定語のみ
        const rest = content.slice(pos, end < 0 ? content.length : end).trimEnd();
        if (!haml && rest.startsWith(": ") && m[0]) {
          // li: a Submit のような入れ子の省略記法。
          const gap = /^:[ \t]+/.exec(rest)![0].length;
          out += blank(content.slice(pos, pos + gap));
          pos += gap;
          continue;
        }
        if (rest === "." && lang === "pug") {
          block = { indent, text: !/^(?:script|style)$/.test(m[1] ?? "") };
        }
        const code = /^[!&]?=/.test(rest) || (!haml && TEMPLATE_KEYWORD.test(m[1] ?? ""));
        take(code ? literalsOnly : inline);
        break;
      }
    }
  }
  return out;
}

/** 文字列リテラルの中身の範囲。 */
function literalRanges(code: string): [number, number][] {
  return Array.from(code.matchAll(LITERAL), (m) => [m.index + 1, m.index + m[0].length - 1]);
}

const MODULE_KEYWORD = /(?<![\p{L}\p{N}_$.])(?:from|import|require)(?![\p{L}\p{N}_$])/gu;
const SPACES = /\s*/y;

/** モジュールパスになる文字列リテラルの開始引用符の位置 (import / export ... from / require( / import( の直後)。 */
function modulePathQuotes(code: string): Set<number> {
  const quotes = new Set<number>();
  // 空白とコメントを飛ばす。コメントが閉じていなければ末尾まで。
  const skipGap = (i: number): number => {
    while (true) {
      SPACES.lastIndex = i;
      SPACES.test(code);
      i = SPACES.lastIndex;
      const line = code.startsWith("//", i);
      if (!line && !code.startsWith("/*", i)) return i;
      const end = code.indexOf(line ? "\n" : "*/", i + 2);
      if (end < 0) return code.length;
      i = end + (line ? 1 : 2);
    }
  };
  MODULE_KEYWORD.lastIndex = 0;
  for (let m = MODULE_KEYWORD.exec(code); m; m = MODULE_KEYWORD.exec(code)) {
    let i = skipGap(MODULE_KEYWORD.lastIndex);
    if (m[0] !== "from" && code[i] === "(") {
      // import(("./a")) のように、パスをさらに括弧で包んでもよい。
      while (code[i] === "(") i = skipGap(i + 1);
    } else if (m[0] === "require") continue;
    if (/["'`]/.test(code[i] ?? "")) quotes.add(i);
    MODULE_KEYWORD.lastIndex = i;
  }
  return quotes;
}

/** TS/JS のテキスト範囲。コンパイラが無い場合と、構文解析に失敗した場合は null。 */
function compilerTextRanges(file: string, content: string): [number, number][] | null {
  const ts = optionalCompiler();
  if (!ts) return null;
  try {
    const ranges: [number, number][] = [];
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false);
    // 長い式の連結などで木が深くなるので、再帰せずに辿る。
    const stack: import("typescript").Node[] = [source];
    while (stack.length) {
      const node = stack.pop()!;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) continue;
      // イベントハンドラの中の文字列は画面に出ない。
      if (ts.isJsxAttribute(node) && isJsxEventName(node.name.getText(source))) continue;
      // {...{ onClick: () => ... }} や { onClick() { ... } } も同じ。
      if (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) {
        let name: import("typescript").Node = node.name;
        if (ts.isComputedPropertyName(name)) {
          // { ["onClick"]: ... } は文字列の名前と同じ。{ [onClick]: ... } は変数なので名前が分からない。
          name = name.expression;
          while (ts.isParenthesizedExpression(name)) name = name.expression;
          if (!ts.isStringLiteralLike(name)) name = node.name;
        }
        if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && isJsxEventName(name.text)) continue;
      }
      // require() / import() のパスも表示されない (import x = require("...") と型の import("...") を含む)。
      if (ts.isExternalModuleReference(node)) continue;
      const modulePath = ts.isImportTypeNode(node) ? node.argument
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require")) ? node.arguments[0] : null;
      if (ts.isJsxText(node)) ranges.push([node.pos, node.end]);
      else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        ranges.push([node.getStart(source) + 1, node.end - 1]);
      }
      ts.forEachChild(node, (child) => { if (child !== modulePath) stack.push(child); });
    }
    return ranges;
  } catch {
    // パーサ自体も深い入れ子で RangeError を投げうる。
    return null;
  }
}

// 開始タグの名前・型引数・属性。属性値と式は潰してあるので、演算子や括弧を含むもの (a<b && c >) はタグではない。
const JSX_NAME = String.raw`[\p{L}_$][\p{L}\p{M}\p{N}_$:.-]*`;
const JSX_REST = String.raw`(?:<[^<>{}()]*>)?(?:[\s\0][\p{L}\p{M}\p{N}_$:.=\s\0-]*)?`;
const JSX_SELF_CLOSING = new RegExp(`<${JSX_NAME}${JSX_REST}/>`, "gu");
// 子要素と式を潰し終えた要素。フラグメント <>...</> は名前なしとして対応させる。
const JSX_ELEMENT = new RegExp(`<(?:(${JSX_NAME})${JSX_REST})?>([^<>{}]*)</\\1\\s*>`, "gu");
const JSX_SCAN_BUDGET = 20_000_000; // 走査する総文字数の目安

/** 構文木を使わない JSX テキスト範囲の近似。markup は属性値と式を潰したソース。 */
function jsxTextRanges(markup: string): [number, number][] {
  const ranges: [number, number][] = [];
  // 開始タグと終了タグが対になる要素を内側から順に潰し、その直下の地の文だけを集める。
  // 極端に深い入れ子で時間を使い切らないよう、回数を限る。
  const passes = Math.max(20, JSX_SCAN_BUDGET / (markup.length + 1));
  for (let pass = 0; pass < passes; pass++) {
    let next = markup.replace(JSX_SELF_CLOSING, blank).replace(
      JSX_ELEMENT,
      (element: string, _name: string | undefined, text: string, offset: number) => {
        const start = offset + element.lastIndexOf("</") - text.length;
        for (const part of text.matchAll(/[^\0]+/g)) {
          ranges.push([start + part.index, start + part.index + part[0].length]);
        }
        return blank(element);
      }
    );
    // 潰せる要素が無くなってから、最も内側の式を潰す。
    if (next === markup) next = markup.replace(/\{[^{}]*\}/g, blank);
    if (next === markup) break;
    markup = next;
  }
  return ranges;
}

/**
 * 表示テキストと文字列リテラル/属性値だけを残し、他を NUL で潰したソースを返す。
 * 改行は残すので、行番号は元のソースと一致する。ast が false なら TS/JS も構文解析せず近似する。
 */
function textRegions(file: string, content: string, ast = true): string {
  const bare = BARE_TEXT_EXT.exec(file)?.[1].toLowerCase();
  if (bare === "txt") return content;
  if (bare === "md" || bare === "mdx") return markdownText(content, bare === "mdx", ast);
  if (bare) return indentedText(content, bare);

  const script = SCRIPT_EXTENSIONS.has(scriptExtension(file));
  let ranges = script && ast ? compilerTextRanges(file, content) : null;
  if (!ranges) {
    // コンパイラが無い環境・解析に失敗したファイル・解析数の上限を超えたファイル・他言語向けの近似。
    ranges = [];
    let code = content.replace(/<!--[\s\S]*?-->/g, blank);
    if (!LITERAL_ONLY_EXT.test(file)) {
      code = maskEvents(code);
      if (script) code = maskEventProperties(code);
      // script/style 内の比較演算子や、属性値・式の中の > をタグ終端と誤認しない。
      const markup = code
        .replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(?=<\/\2\s*>)/gi, (_, open, _tag, body) => open + blank(body))
        .replace(/=\s*(?:"[^"]*"|'[^']*')/g, blank)
        .replace(EXPRESSION, blank);
      if (script) ranges = jsxTextRanges(markup);
      else for (const m of markup.matchAll(/(?<!=)>([^<>]+)(?=<[/\p{L}!%?]|$)/gu)) {
        // 式を潰した跡は残さず、地の文だけを対象にする。
        for (const part of m[1].matchAll(/[^\0]+/g)) {
          const start = m.index + 1 + part.index;
          ranges.push([start, start + part[0].length]);
        }
      }
      code = maskAttributes(code);
    }
    const modulePaths = modulePathQuotes(code);
    for (const range of literalRanges(code)) {
      if (!modulePaths.has(range[0] - 1)) ranges.push(range);
    }
  }

  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [start, end] of ranges) {
    if (end <= pos) continue;
    out += blank(content.slice(pos, Math.max(pos, start))) + content.slice(Math.max(pos, start), end);
    pos = end;
  }
  return out + blank(content.slice(pos));
}

// inspector は textSnippet の空白を詰めて 120 文字で切る (末尾が空白なら 119 文字になる)。
const TRUNCATED_SNIPPET_LENGTH = 119;

/** textSnippet が単語の一部ではなく、独立したトークンとして現れるか。 */
function includesTextToken(text: string, snippet: string): boolean {
  // 両方の空白を詰め、snippet 内の記号もそのまま文字列として探す。
  const body = snippet.replace(/\s+/g, " ");
  const source = text.replace(/\s+/g, " ");
  if (!body) return false;
  for (let at = source.indexOf(body); at >= 0; at = source.indexOf(body, at + 1)) {
    const end = at + body.length;
    // サロゲートペアも含め、境界の前後それぞれ 1 文字だけを判定する。
    if (/[\p{L}\p{M}\p{N}_]$/u.test(source.slice(Math.max(0, at - 2), at))) continue;
    // 切り詰められた snippet は単語の途中で終わりうる。
    if (snippet.length >= TRUNCATED_SNIPPET_LENGTH || !/^[\p{L}\p{M}\p{N}_]/u.test(source.slice(end, end + 2))) return true;
  }
  return false;
}

function isComponentCall(file: string, content: string, line: number, lineText: string): boolean {
  if (!COMPONENT_EXTENSIONS.has(scriptExtension(file)) || !/<[A-Z]/.test(lineText)) return false;
  const ts = optionalCompiler();
  if (!ts) return false;
  try {
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
    const stack: import("typescript").Node[] = [source];
    while (stack.length) {
      const node = stack.pop()!;
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          source.getLineAndCharacterOfPosition(node.getStart(source)).line === line - 1 &&
          /^[A-Z]/.test(node.tagName.getText(source))) return true;
      ts.forEachChild(node, (child) => { stack.push(child); });
    }
  } catch {
    // 解析できないファイルは、コンポーネント呼び出しの根拠にしない。
  }
  return false;
}

export function sourceFileCandidates(root: string, fileName: string): string[] {
  const raw = fileName.trim();
  if (!raw) return [];
  const candidates: string[] = [];
  const add = (value: string) => {
    const absolute = resolve(value);
    if (!candidates.includes(absolute)) candidates.push(absolute);
  };

  let pathValue = raw;
  try {
    const url = new URL(raw);
    if (url.protocol === "file:") {
      add(fileURLToPath(url));
    } else if (url.protocol === "http:" || url.protocol === "https:") {
      pathValue = decodeURIComponent(url.pathname);
    } else if (
      url.protocol === "webpack:" ||
      url.protocol === "webpack-internal:"
    ) {
      pathValue = decodeURIComponent(url.pathname);
    }
  } catch {
    pathValue = raw;
  }

  pathValue = pathValue
    .replace(/^\/@fs\/(?=[A-Za-z]:[/\\])/, "")
    .replace(/^\/@fs(?=\/)/, "")
    .split(/[?#]/, 1)[0];
  if (isAbsolute(pathValue)) add(pathValue);
  const relativePath = pathValue
    .replace(/^[/\\]+/, "")
    .replace(/^\.\//, "");
  if (relativePath) add(join(root, relativePath));
  return candidates;
}

function findSourceFile(root: string, fileName: string): string | null {
  for (const candidate of sourceFileCandidates(root, fileName)) {
    // 保護パス(.git・node_modules・隠しファイル)、実体が root 外、通常ファイル以外(FIFO 等)
    // を指すヒントは、読む前に候補から外して層 B へ。
    if (
      !existsSync(candidate) ||
      !withinRoot(root, candidate) ||
      isProtectedPath(root, candidate)
    )
      continue;
    try {
      const real = realpathSync(candidate);
      if (!withinRoot(realpathSync(root), real) || !statSync(real).isFile()) continue;
    } catch {
      continue;
    }
    return candidate;
  }
  return null;
}

function clampLine(line: number, totalLines: number): number {
  const n = Math.trunc(line);
  if (totalLines <= 0) return Math.max(1, n);
  return Math.min(Math.max(1, n), totalLines);
}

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

/** textSnippet と同じ値が id や部品名にもある場合の、その種別。 */
function nonTextKind(d: DomDescriptor, term: string): TermKind | undefined {
  return buildTerms({ ...d, textSnippet: undefined }).find((t) => t.term === term)?.kind;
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
