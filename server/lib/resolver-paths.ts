import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve, relative, isAbsolute, join, sep } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildChildEnv } from "./child-env.ts";
import { isProtectedPath } from "./path-policy.ts";
import { isSearchableTerm } from "./resolver-scoring.ts";

const pExecFile = promisify(execFile);

// S15: 軽量トレース。UIM_DEBUG が設定されている時のみ1行出力。秘密は出さない。
export const DEBUG = !!process.env.UIM_DEBUG;

// rg バイナリが spawn 可能かを一度だけ判定 (シェル関数や未導入環境では false → Node grep)
let rgUsable: boolean | null = null;
let rgUsableOverride: boolean | null = null;
export async function isRgUsable(): Promise<boolean> {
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

export const searchTestHooks = {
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
const NODE_GREP_FILE_CAP = 6000; // 暴走防止
export const NODE_GREP_MAX_FILE_SIZE = 1.5 * 1024 * 1024;
const NODE_GREP_TOTAL_BYTES_CAP = 200 * 1024 * 1024;
export const RG_MAX_PER_FILE = 5;

export interface SearchHit {
  file: string;
  line: number;
  preview: string;
}

export interface NodeGrepFile {
  file: string;
  content: string;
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

export async function readNodeGrepFiles(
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

export function searchNodeGrepFiles(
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

export function withinRoot(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// =========================================================================
// ripgrep ラッパ
// =========================================================================

/** ripgrep でリテラル検索。{file,line,preview}[] を返す。 */
export async function rgSearch(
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
export async function rgCount(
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

export function findSourceFile(root: string, fileName: string): string | null {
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
