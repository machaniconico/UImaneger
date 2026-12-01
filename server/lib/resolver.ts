import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve, relative, isAbsolute, join, sep } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { DomDescriptor, ResolveResult } from "./types.ts";
import { complete, hasKey, stripCodeFence } from "./claude.ts";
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
  "coverage",
  ".cache",
]);
// テキストとして検索する拡張子 (バイナリ回避)
const TEXT_EXT =
  /\.(tsx?|jsx?|mjs|cjs|vue|svelte|astro|html?|css|scss|sass|less|md|mdx|json|ya?ml|php|rb|erb|py|go|java|kt|rs|c|h|cpp|cs|swift|ex|exs|txt|hbs|ejs|pug|twig|cshtml|vbhtml|razor|jsp|jspx|tag|ftl|mustache|liquid|njk|nunjucks|heex|leex|haml|slim|jinja2?|tmpl|templ)$/i;
const AUTHORING_EXT =
  /\.(tsx?|jsx?|vue|svelte|astro|html?|mdx|php|erb|hbs|ejs|pug|twig|cshtml|vbhtml|razor|jsp|jspx|tag|ftl|mustache|liquid|njk|nunjucks|heex|leex|haml|slim|jinja2?|tmpl|templ)$/i;
const NODE_GREP_FILE_CAP = 6000; // 暴走防止
const NODE_GREP_MAX_FILE_SIZE = 1.5 * 1024 * 1024;
const NODE_GREP_TOTAL_BYTES_CAP = 200 * 1024 * 1024;
const RG_TERM_CONCURRENCY = 4;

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

function countNodeGrepFiles(files: NodeGrepFile[], term: string): number {
  return searchNodeGrepFiles(files, term).length;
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
  for (const [name, value] of Object.entries(d.attrs ?? {})) {
    if (stableAttributes.has(name.toLowerCase())) add(value, "attribute");
  }
  for (const value of Object.values(d.hints ?? {})) add(value, "attribute");
  add(d.vue?.name, "component");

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
  signal?: AbortSignal
): Promise<{ file: string; line: number; preview: string }[]> {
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
        "--max-count=5",
        "-g",
        "!**/node_modules/**",
        "-g",
        "!**/dist/**",
        "-g",
        "!**/.git/**",
        "-g",
        "!**/build/**",
        "-g",
        "!**/.next/**",
        "-g",
        "!**/.svelte-kit/**",
        "-g",
        "!**/.nuxt/**",
        "-g",
        "!**/vendor/**",
        "-g",
        "!**/coverage/**",
        "-g",
        "!**/.cache/**",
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
        "-g",
        "!**/node_modules/**",
        "-g",
        "!**/dist/**",
        "-g",
        "!**/.git/**",
        "-g",
        "!**/build/**",
        "-g",
        "!**/.next/**",
        "-g",
        "!**/.svelte-kit/**",
        "-g",
        "!**/.nuxt/**",
        "-g",
        "!**/vendor/**",
        "-g",
        "!**/coverage/**",
        "-g",
        "!**/.cache/**",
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

function countFileLines(content: string): number {
  return content.length === 0 ? 0 : content.split(/\r\n|\r|\n/).length;
}

function sourceFileCandidates(root: string, fileName: string): string[] {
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

  pathValue = pathValue.replace(/^\/@fs\//, "").replace(/[?#].*$/, "");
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
  // term → 総ヒット件数 (rarity 計算用に第1パスで集計するため、最初は hits=0 で埋める)
  const termHits = new Map<string, number>();

  // 第1パス: textSnippet(全文) / id / 各クラス で検索
  const byKey = new Map<string, CandidateAgg>();
  const termResults = await mapWithConcurrency(
    terms,
    RG_TERM_CONCURRENCY,
    async ({ term, kind }) => {
      const [hits, count] = await Promise.all([
        rgSearch(root, term, 20, signal),
        rgCount(root, term, signal),
      ]);
      return { term, kind, hits, count };
    },
    signal
  );
  for (const { term, kind, hits, count } of termResults) {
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
  const trimmedSnippet = d.textSnippet?.trim() ?? "";
  const didFullTextHit = isSearchableTerm(trimmedSnippet)
    ? (termHits.get(trimmedSnippet) ?? 0) > 0
    : false;
  if (!didFullTextHit && d.textSnippet) {
    const words = splitWords(d.textSnippet);
    const wordResults = await mapWithConcurrency(
      words,
      RG_TERM_CONCURRENCY,
      async (w) => {
        const [count, hits] = await Promise.all([
          rgCount(root, w, signal),
          rgSearch(root, w, 20, signal),
        ]);
        return { word: w, count, hits };
      },
      signal
    );
    for (const { word: w, count, hits } of wordResults) {
      // 1 word で 100 件も引っかかるようならノイズなので無視 (真の件数で判定)
      if (count === 0 || count > 100) continue;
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
  signal?: AbortSignal
): Promise<{ candidates: CandidateAgg[]; termHits: Map<string, number> }> {
  signal?.throwIfAborted();
  const terms = buildTerms(d);
  const files = await readNodeGrepFiles(root, signal);
  const termHits = new Map<string, number>();
  const byKey = new Map<string, CandidateAgg>();

  for (const { term, kind } of terms) {
    signal?.throwIfAborted();
    const hits = searchNodeGrepFiles(files, term, 20);
    termHits.set(term, countNodeGrepFiles(files, term));
    if (hits.length === 0) continue;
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

  const trimmedSnippet = d.textSnippet?.trim() ?? "";
  const didFullTextHit = isSearchableTerm(trimmedSnippet)
    ? (termHits.get(trimmedSnippet) ?? 0) > 0
    : false;
  if (!didFullTextHit && d.textSnippet) {
    const words = splitWords(d.textSnippet);
    for (const w of words) {
      signal?.throwIfAborted();
      const count = countNodeGrepFiles(files, w);
      if (count === 0 || count > 100) continue;
      const hits = searchNodeGrepFiles(files, w, 20);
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
 * 層A(source あり) を最優先、無ければ層B(ripgrep + スコアリング + LLM 選定)。
 */
export async function resolveSource(
  root: string,
  d: DomDescriptor,
  opts: { signal?: AbortSignal } = {}
): Promise<ResolveResult> {
  opts.signal?.throwIfAborted();
  // --- 層A: フレームワークが出した正確な source (回帰なし: 即 high) ---
  const sourceLine = d.source?.lineNumber;
  let downgradedSource:
    | { file: string; line: number; col?: number }
    | null = null;
  if (
    d.source?.fileName &&
    typeof sourceLine === "number" &&
    Number.isFinite(sourceLine)
  ) {
    const f = findSourceFile(root, d.source.fileName);
    if (f) {
      try {
        const content = await readFile(f, "utf8");
        const totalLines = countFileLines(content);
        if (
          Number.isInteger(sourceLine) &&
          sourceLine >= 1 &&
          sourceLine <= totalLines
        ) {
          if (DEBUG) {
            console.log(
              `[UImaneger] resolve 層A high ${relative(
                root,
                f
              )}:${sourceLine}`
            );
          }
          return {
            file: f,
            line: sourceLine,
            col: d.source.columnNumber,
            confidence: "high",
          };
        }
        downgradedSource = {
          file: f,
          line: clampLine(sourceLine, totalLines),
          col: d.source.columnNumber,
        };
        if (DEBUG) {
          console.log(
            `[UImaneger] resolve 層A medium ${relative(
              root,
              f
            )}:${sourceLine} out of current range 1-${totalLines}`
          );
        }
      } catch {
        // 読取失敗時は層Bの既存フォールバックに委ねる。
      }
    }
  }

  // --- 層B: 汎用クラス除外スコアリング + フォールバック ---
  // 候補全体に保護判定をかけてから preview を作り、LLM に渡す。
  const candidates = (await collectCandidates(root, d, opts.signal)).candidates.filter(
    (c) => !isProtectedPath(root, c.file)
  );

  if (candidates.length === 0 && downgradedSource) {
    return {
      file: downgradedSource.file,
      line: downgradedSource.line,
      col: downgradedSource.col,
      confidence: "medium",
      candidates: [],
    };
  }
  if (candidates.length === 0) {
    return { file: "", confidence: "low", candidates: [] };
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
  if (downgradedSource && confidence === "high") confidence = "medium";

  // 候補のプレビュー配列 (上位10件)
  const previewList = candidates.slice(0, 10).map((c) => ({
    file: c.file,
    line: c.line,
    preview: c.preview,
  }));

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
      return picked;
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
  signal?: AbortSignal
): Promise<ResolveResult | null> {
  const list = candidates
    .slice(0, 15)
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
    const ans = stripCodeFence(
      await complete(prompt, {
        model: "claude-haiku-4-5",
        maxTokens: 16,
        allowTruncated: true,
        signal,
      })
    );
    const idx = parseInt(ans.match(/-?\d+/)?.[0] || "", 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) {
      const c = candidates[idx];
      return {
        file: c.file,
        line: c.line,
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
