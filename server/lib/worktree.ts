/**
 * 編集前スナップショットを配信するための "before" 配信ディレクトリを準備する。
 *
 * 3 段階の degrade 戦略:
 *   1. worktree : 対象プロジェクトが git 管理下なら HEAD の git worktree を
 *                 一時ディレクトリに作成。HEAD 時点の読み取り専用スナップショット
 *                 となり、作業ツリーの編集が before に波及しない。
 *   2. snapshot : git が使えない場合は作業ツリーを丸ごとコピーした読み取り専用
 *                 ディレクトリを作る。node_modules 等の巨大ディレクトリは除外し
 *                 作業ツリー側を symlink で共有する。
 *   3. none     : 上記も不可なら before=after 同一ディレクトリとする。
 *
 * node_modules は worktree / snapshot 側に存在しないため、作業ツリーの
 * node_modules を symlink で共有して before 側の install をスキップできるようにする。
 */
import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, join, resolve, relative, isAbsolute, sep } from "node:path";
import { GitRequestError } from "./git-error.ts";
import { buildChildEnv } from "./child-env.ts";

export type GitMode = "worktree" | "snapshot" | "none";

export interface BeforeHandle {
  /** before を配信するディレクトリ(絶対パス。サブディレクトリ対象ならオフセット済) */
  dir: string;
  mode: GitMode;
  /** オリジナルのプロジェクトルート(絶対パス) */
  root: string;
  /** git worktree で作成したか(snapshot/none では false) */
  worktreeAdded: boolean;
  /** 後始末用: worktree のルート(= git worktree remove 対象)。dir と異なる場合がある。 */
  worktreeRoot?: string;
}

export interface SnapshotLimits {
  maxFiles?: number;
  maxBytes?: number;
}

export interface PrepareBeforeOptions {
  snapshotLimits?: SnapshotLimits;
  gitTimeoutMs?: number;
}

export const DEFAULT_SNAPSHOT_MAX_FILES = 5_000;
export const DEFAULT_SNAPSHOT_MAX_BYTES = 200 * 1024 * 1024; // 200 MiB

const GIT_SYNC_TIMEOUT_MS = 15_000;
const GIT_ASYNC_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024; // 4 MiB

/** 巨大/不要ディレクトリ。snapshot コピー & worktree symlink 対象外。 */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".cache",
  ".vite",
  ".turbo",
  "coverage",
  ".venv",
  "venv",
  "target",
  "vendor",
  ".nuxt",
  ".svelte-kit",
  ".docusaurus",
  ".vinxi",
  ".output",
  "_site",
  ".deno",
  "__pycache__",
]);

class SnapshotLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotLimitError";
  }
}

interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

const liveBeforeHandles = new Set<BeforeHandle>();
const activeGitChildren = new Set<ChildProcess>();
const WORKTREE_SOURCE_MARKER = ".uim-worktree-source";

function trackBefore(h: BeforeHandle): BeforeHandle {
  liveBeforeHandles.add(h);
  return h;
}

function buildGitEnv(): NodeJS.ProcessEnv {
  return buildChildEnv({ GIT_TERMINAL_PROMPT: "0" });
}

/**
 * 同期シャットダウンフック (cleanupAllBefore / sweepStaleBeforeDirs) 専用の git 実行。
 * タイムアウト・maxBuffer・windowsHide・GIT_TERMINAL_PROMPT=0 を常に設定する。
 */
function runGitSync(
  root: string,
  args: string[],
  timeoutMs: number = GIT_SYNC_TIMEOUT_MS
): GitResult {
  const r = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: buildGitEnv(),
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
  });
  return {
    ok: r.status === 0 && !r.error,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? (r.error ? r.error.message : "")).trim(),
  };
}

/**
 * 通常経路 (prepareBefore / cleanupBefore) 用の非同期 git 実行。
 * イベントループをブロックせず、タイムアウト・maxBuffer・windowsHide・GIT_TERMINAL_PROMPT=0 を常に設定する。
 */
function runGitAsync(
  root: string,
  args: string[],
  timeoutMs: number = GIT_ASYNC_TIMEOUT_MS
): Promise<GitResult> {
  return new Promise((resolveResult) => {
    let child: ChildProcess | undefined;
    try {
      child = execFile(
        "git",
        args,
        {
          cwd: root,
          encoding: "utf8",
          env: buildGitEnv(),
          timeout: timeoutMs,
          maxBuffer: GIT_MAX_BUFFER,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (child) activeGitChildren.delete(child);
          resolveResult({
            ok: !error,
            out: args.includes("-z") ? stdout : (stdout ?? "").trim(),
            err: (stderr ?? (error ? error.message : "")).trim(),
          });
        }
      );
      if (child) {
        activeGitChildren.add(child);
      }
    } catch (err) {
      if (child) activeGitChildren.delete(child);
      resolveResult({
        ok: false,
        out: "",
        err: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function killActiveGitChildren(): void {
  for (const child of Array.from(activeGitChildren)) {
    activeGitChildren.delete(child);
    try {
      if (
        typeof child.kill === "function" &&
        child.exitCode == null &&
        child.signalCode == null &&
        !child.killed
      ) {
        child.kill("SIGKILL");
      }
    } catch {
      // ベストエフォート
    }
  }
}

async function isGitRepo(root: string, timeoutMs?: number): Promise<boolean> {
  return (await runGitAsync(root, ["rev-parse", "--is-inside-work-tree"], timeoutMs)).ok;
}

async function hasHead(root: string, timeoutMs?: number): Promise<boolean> {
  return (await runGitAsync(root, ["rev-parse", "--verify", "--quiet", "HEAD"], timeoutMs)).ok;
}

function writeWorktreeSourceMarker(wtDir: string, sourceRoot: string): void {
  try {
    writeFileSync(join(wtDir, WORKTREE_SOURCE_MARKER), sourceRoot, "utf8");
  } catch {
    // sweep 用の補助情報なので失敗しても before 準備は継続する。
  }
}

function readWorktreeSourceMarker(wtDir: string): string | null {
  try {
    const sourceRoot = readFileSync(
      join(wtDir, WORKTREE_SOURCE_MARKER),
      "utf8"
    ).trim();
    return sourceRoot ? resolve(sourceRoot) : null;
  } catch {
    return null;
  }
}

function pidFromBeforeEntry(entry: string): number | null {
  const m = entry.match(/^uim-(?:before|snap)-(\d+)-/);
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function isPidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 実体コピーをスキップしつつ、before 配信先へ symlink (Windows は junction) で共有する
 * ランタイム依存ディレクトリ。Node / Laravel / Python(Django 等) の起動を壊さないため。
 */
const LINKED_DEPENDENCY_DIRS = ["node_modules", "vendor", ".venv", "venv"] as const;
const LINKED_DEPENDENCY_DIR_SET = new Set<string>(LINKED_DEPENDENCY_DIRS);
const WORKSPACE_BUILD_DIRS = ["dist", "build", "target"] as const;

function linkDirectory(src: string, dst: string): void {
  if (!existsSync(src) || existsSync(dst)) return;
  try {
    symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // symlink 不可環境では静かに無視。before 起動時に install が必要になる可能性がある。
  }
}

/**
 * 作業ツリー直下の依存ディレクトリ(node_modules / vendor / .venv / venv)を
 * dir 側へ symlink する。
 * Windowsでは管理者権限を要求しにくいjunction、それ以外はdirectory symlinkを使う。
 */
function linkDependencyDirs(root: string, dir: string): void {
  for (const name of LINKED_DEPENDENCY_DIRS) {
    linkDirectory(join(root, name), join(dir, name));
  }
}

/** tmpdir 直下に uim-<kind>-<pid>-<time>-XXXXXX を排他的に作る。 */
export function makeTempDir(kind: "before" | "snap" | "proposal-preview"): string {
  return mkdtempSync(join(tmpdir(), `uim-${kind}-${process.pid}-${Date.now()}-`));
}

/**
 * 失敗した worktree のメタデータと一時ディレクトリを確実に掃除する。
 * `worktree remove --force` → `rmSync` → 失敗時は `worktree remove --force --force`
 * の順で実行し、ロック済みの自 worktree も無関係な worktree を巻き込まず確実に除去する。
 */
async function rollbackWorktreeDir(
  absRoot: string,
  wtDir: string,
  worktreeAdded: boolean,
  timeoutMs?: number
): Promise<void> {
  let removedOk = false;
  if (worktreeAdded) {
    try {
      const removed = await runGitAsync(
        absRoot,
        ["worktree", "remove", "--force", wtDir],
        timeoutMs
      );
      removedOk = removed.ok;
    } catch {
      // ベストエフォート
    }
  }
  try {
    rmSync(wtDir, { recursive: true, force: true });
  } catch {
    // ベストエフォート
  }
  if (worktreeAdded && !removedOk) {
    try {
      await runGitAsync(
        absRoot,
        ["worktree", "remove", "--force", "--force", wtDir],
        timeoutMs
      );
    } catch {
      // ベストエフォート
    }
  }
}

function linkNodeModulesEntries(
  src: string, dst: string, rootReal: string, snapDir: string, workspacePackages: Set<string>,
  state: { copyWorkspaceDir(source: string, destination: string, rel: string): void }
) {
  // Vite writes .vite and .vite-temp here. Keep cache directories private.
  mkdirSync(dst);
  function linkPackage(entry: string, dest: string) {
    if (!existsSync(entry)) return;
    if (lstatSync(entry).isSymbolicLink()) {
      const target = realpathSync.native(entry);
      const rel = relative(rootReal, target);
      if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) {
        const segments = rel.split(sep);
        if (segments.includes(".next") || segments.includes(".output")) return;
        const snapTarget = join(snapDir, rel);
        if (rel !== "" && !segments.some(segment => LINKED_DEPENDENCY_DIR_SET.has(segment)) &&
            !segments.includes(".git") && lstatSync(target).isDirectory()) {
          state.copyWorkspaceDir(target, snapTarget, rel);
        }
        if (existsSync(snapTarget)) {
          if (rel !== "") workspacePackages.add(rel);
          return linkDirectory(snapTarget, dest);
        }
      }
    }
    linkDirectory(entry, dest);
  }
  for (const name of readdirSync(src)) {
    if (name.startsWith(".") && name !== ".bin" && name !== ".pnpm") continue;
    const entry = join(src, name);
    const dest = join(dst, name);
    if (name.startsWith("@") && lstatSync(entry).isDirectory()) {
      mkdirSync(dest);
      for (const pkg of readdirSync(entry)) linkPackage(join(entry, pkg), join(dest, pkg));
    } else {
      linkPackage(entry, dest);
    }
  }
}

export function copySnapshot(
  absRoot: string, snapDir: string, limits?: SnapshotLimits, preview = false
): void {
  const maxFiles = limits?.maxFiles ?? DEFAULT_SNAPSHOT_MAX_FILES;
  const maxBytes = limits?.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;
  let copiedEntries = 0;
  let copiedBytes = 0;
  const skippedDepRelPaths: string[] = [];
  const fullyCopiedDirs = new Set<string>();
  // Workspace build outputs share the source tree's snapshot budget.
  const copyTree = (source: string, destination: string) => cpSync(source, destination, {
    recursive: true,
    force: !preview,
    filter: (src, dst) => {
      if (src === absRoot) return true;
      const base = src.split(/[/\\]/).pop() || "";
      // node_modules/.git/vendor/.venv 等は subtree ごと除外される。
      if (src !== source && SKIP_DIRS.has(base)) {
        if (source === absRoot && LINKED_DEPENDENCY_DIR_SET.has(base)) {
          const relPath = relative(absRoot, src);
          if (relPath && !relPath.startsWith("..") && !isAbsolute(relPath)) {
            skippedDepRelPaths.push(relPath);
          }
        }
        return false;
      }
      const st = lstatSync(src);
      if (preview) {
        if (st.isSymbolicLink()) return false;
        const existing = lstatSync(dst, { throwIfNoEntry: false });
        if (existing) return st.isDirectory() && existing.isDirectory();
      }
      copiedEntries += 1;
      if (copiedEntries > maxFiles) {
        throw new SnapshotLimitError(
          `snapshot entry count limit exceeded (>${maxFiles})`
        );
      }
      if (!st.isDirectory()) {
        copiedBytes += st.size;
        if (copiedBytes > maxBytes) {
          throw new SnapshotLimitError(
            `snapshot size limit exceeded (>${maxBytes} bytes)`
          );
        }
      }
      return true;
    },
  });
  const state = {
    copyWorkspaceDir(source: string, destination: string, rel: string) {
      for (let parent = rel; parent !== "."; parent = dirname(parent)) {
        if (fullyCopiedDirs.has(parent)) return;
        // A parent copy excludes subtrees whose names are in SKIP_DIRS.
        if (SKIP_DIRS.has(basename(parent))) break;
      }
      copyTree(source, destination);
      fullyCopiedDirs.add(rel);
    },
  };
  copyTree(absRoot, snapDir);
  const rootReal = preview ? realpathSync.native(absRoot) : absRoot;
  const workspacePackages = new Set<string>();
  for (const relPath of skippedDepRelPaths) {
    const src = join(absRoot, relPath);
    const dst = join(snapDir, relPath);
    if (preview && basename(relPath) === "node_modules" && existsSync(src)) {
      linkNodeModulesEntries(src, dst, rootReal, snapDir, workspacePackages, state);
    }
  }
  // Keep the private node_modules directories created above. Fill only missing paths in copied packages.
  const snapshotRoot = preview ? realpathSync.native(snapDir) : snapDir;
  for (const rel of workspacePackages) {
    const snapshotPkgDir = join(snapshotRoot, rel);
    if (!lstatSync(snapshotPkgDir).isDirectory() || realpathSync.native(snapshotPkgDir) !== snapshotPkgDir) continue;
    const sourcePkgDir = join(absRoot, rel);
    for (const name of WORKSPACE_BUILD_DIRS) {
      const src = join(sourcePkgDir, name);
      const dst = join(snapshotPkgDir, name);
      if (lstatSync(src, { throwIfNoEntry: false })?.isDirectory()) {
        state.copyWorkspaceDir(src, dst, join(rel, name));
      }
    }
    const sourceModules = join(sourcePkgDir, "node_modules");
    const snapshotModules = join(snapshotPkgDir, "node_modules");
    if (!lstatSync(snapshotModules, { throwIfNoEntry: false }) && lstatSync(sourceModules, { throwIfNoEntry: false })?.isDirectory()) {
      linkNodeModulesEntries(sourceModules, snapshotModules, rootReal, snapDir, workspacePackages, state);
    }
  }
  // Install shared dependency links after the private copies are complete.
  for (const relPath of skippedDepRelPaths) {
    if (!preview || basename(relPath) !== "node_modules") {
      linkDirectory(join(absRoot, relPath), join(snapDir, relPath));
    }
  }
  if (!preview) linkDependencyDirs(absRoot, snapDir);
}

/**
 * 編集前スナップショット配信用ディレクトリを準備する。
 * 例外は投げず、最悪でも mode='none' へ degrade する。
 */
export async function prepareBefore(
  root: string,
  options?: PrepareBeforeOptions
): Promise<BeforeHandle> {
  const absRoot = resolve(root);
  const gitTimeoutMs = options?.gitTimeoutMs;

  // 1. worktree モード
  if ((await isGitRepo(absRoot, gitTimeoutMs)) && (await hasHead(absRoot, gitTimeoutMs))) {
    let wtDir = "";
    let worktreeAdded = false;
    let pendingHandle: BeforeHandle | null = null;
    let succeeded = false;
    try {
      // mkdtemp で排他的に作る。予測可能な名前 + recursive mkdir だと、他者が先に
      // 作ったディレクトリをそのまま使ってしまう。接頭辞は sweepStaleBeforeDirs の照合形式。
      wtDir = makeTempDir("before");
      // worktree add 実行中のシャットダウンでも cleanupAllBefore が掃除できるよう先行登録する。
      pendingHandle = trackBefore({
        dir: wtDir,
        mode: "worktree",
        root: absRoot,
        worktreeAdded: true,
        worktreeRoot: wtDir,
      });
      // --detach で HEAD を detach して checkout。HEAD 時点の読み取り専用
      // スナップショットとなり、作業ツリーの編集が before に波及しない。
      const r = await runGitAsync(
        absRoot,
        ["worktree", "add", "--detach", "--force", wtDir, "HEAD"],
        gitTimeoutMs
      );
      if (r.ok) {
        worktreeAdded = true;
        // SIGKILL 等の強制終了後にも sweepStaleBeforeDirs が回収できるよう早期にマーカーを残す。
        writeWorktreeSourceMarker(wtDir, absRoot);
        // worktree は git ルート全体を checkout する。対象がサブディレクトリの
        // 場合は before 配信ディレクトリをそのオフセット分ずらす。
        const top = await runGitAsync(
          absRoot,
          ["rev-parse", "--show-toplevel"],
          gitTimeoutMs
        );
        // toplevel が分からなければオフセットを決められない(ルート扱いにすると worktree 全体を配信する)
        if (!top.ok) throw new Error("git rev-parse --show-toplevel failed");
        const gitRoot = resolve(top.out);
        // git は実体パスを返す(macOS の /var → /private/var、Windows の 8.3 短縮名 RUNNER~1 の展開)。
        // 字面のまま比べると relative が ".." 始まりになり、サブディレクトリでも worktree 全体を配信してしまう。
        // 解決できない・範囲外なら worktree を諦めて snapshot に落とす(広い範囲を配信しない)。
        const isOutside = (relPath: string) =>
          relPath === ".." || relPath.startsWith(`..${sep}`) || isAbsolute(relPath);
        const rel = relative(realpathSync.native(gitRoot), realpathSync.native(absRoot));
        if (isOutside(rel)) throw new Error("project is not inside its git toplevel");
        const beforeDir = rel ? join(wtDir, rel) : wtDir;
        // HEAD 側で途中のディレクトリが symlink(例: app → /outside)だと worktree の外を配信してしまう
        const relInWt = relative(realpathSync.native(wtDir), realpathSync.native(beforeDir));
        if (isOutside(relInWt)) throw new Error("before dir escapes the worktree");
        writeWorktreeSourceMarker(wtDir, gitRoot);
        // 依存解決のため依存ディレクトリを symlink:
        //  - git ルート側 (モノレポ/hoisted 依存) を worktree ルートへ
        //  - 対象ディレクトリ固有の依存ディレクトリがあれば before ディレクトリへ
        linkDependencyDirs(gitRoot, wtDir);
        if (beforeDir !== wtDir) linkDependencyDirs(absRoot, beforeDir);
        pendingHandle.dir = beforeDir;
        succeeded = true;
        return pendingHandle;
      }
      // 失敗した中間ディレクトリを掃除
      await rollbackWorktreeDir(absRoot, wtDir, true, gitTimeoutMs);
    } catch {
      if (wtDir) {
        await rollbackWorktreeDir(absRoot, wtDir, worktreeAdded, gitTimeoutMs);
      }
      // fall through to snapshot
    } finally {
      if (!succeeded && pendingHandle) {
        liveBeforeHandles.delete(pendingHandle);
      }
    }
  }

  // 2. snapshot モード: 作業ツリーをコピー (エントリ数・総バイト数上限付き)
  let snapDir = "";
  try {
    snapDir = makeTempDir("snap");
    copySnapshot(absRoot, snapDir, options?.snapshotLimits);
    return trackBefore({
      dir: snapDir,
      mode: "snapshot",
      root: absRoot,
      worktreeAdded: false,
    });
  } catch (err) {
    if (err instanceof SnapshotLimitError) {
      console.warn(
        `[UImaneger] ${err.message}; falling back to beforeMode="none"`
      );
    }
    try {
      if (snapDir) rmSync(snapDir, { recursive: true, force: true });
    } catch {
      // ベストエフォート
    }
    // 最終手段: before = after 同じディレクトリ
    return {
      dir: absRoot,
      mode: "none",
      root: absRoot,
      worktreeAdded: false,
    };
  }
}

/**
 * prepareBefore で確保したリソースを非同期に解放する。
 * worktree は `git worktree remove` で正しく後始末し、ディレクトリも削除。
 * snapshot はディレクトリを再帰削除。none は何もしない。
 */
export async function cleanupBefore(h: BeforeHandle): Promise<void> {
  if (!h || h.mode === "none") {
    liveBeforeHandles.delete(h);
    return;
  }

  const wtRoot = h.worktreeRoot ?? h.dir;
  const isWorktree = h.mode === "worktree" && h.worktreeAdded;
  let removedOk = false;
  try {
    if (isWorktree) {
      const removed = await runGitAsync(h.root, [
        "worktree",
        "remove",
        "--force",
        wtRoot,
      ]);
      removedOk = removed.ok;
    }
    try {
      rmSync(wtRoot, { recursive: true, force: true });
    } catch {
      // ベストエフォート
    }
    if (isWorktree && !removedOk) {
      // ロック済み自 worktree も無関係な worktree を巻き込まず確実に除去する
      await runGitAsync(h.root, [
        "worktree",
        "remove",
        "--force",
        "--force",
        wtRoot,
      ]);
    }
  } finally {
    liveBeforeHandles.delete(h);
  }
}

function cleanupBeforeSync(h: BeforeHandle): void {
  if (!h || h.mode === "none") {
    liveBeforeHandles.delete(h);
    return;
  }

  const wtRoot = h.worktreeRoot ?? h.dir;
  const isWorktree = h.mode === "worktree" && h.worktreeAdded;
  let removedOk = false;
  try {
    if (isWorktree) {
      const removed = runGitSync(h.root, [
        "worktree",
        "remove",
        "--force",
        wtRoot,
      ]);
      removedOk = removed.ok;
    }
    try {
      rmSync(wtRoot, { recursive: true, force: true });
    } catch {
      // ベストエフォート
    }
    if (isWorktree && !removedOk) {
      runGitSync(h.root, [
        "worktree",
        "remove",
        "--force",
        "--force",
        wtRoot,
      ]);
    }
  } finally {
    liveBeforeHandles.delete(h);
  }
}

export function cleanupAllBefore(): void {
  // 進行中の非同期 git 子プロセスを先に停止し、削除処理との競合を防ぐ。
  killActiveGitChildren();
  for (const h of Array.from(liveBeforeHandles)) {
    try {
      cleanupBeforeSync(h);
    } catch {
      // ベストエフォート
    }
  }
}

export function sweepStaleBeforeDirs(): void {
  let entries: string[];
  try {
    entries = readdirSync(tmpdir());
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^uim-(before|snap)-/.test(entry)) continue;
    const pid = pidFromBeforeEntry(entry);
    if (pid !== null && isPidAlive(pid)) continue;
    const beforeDir = join(tmpdir(), entry);
    const sourceRoot = readWorktreeSourceMarker(beforeDir);
    if (sourceRoot) {
      try {
        const removed = runGitSync(sourceRoot, [
          "worktree",
          "remove",
          "--force",
          beforeDir,
        ]);
        if (!removed.ok) runGitSync(sourceRoot, ["worktree", "prune"]);
      } catch {
        // ベストエフォート
      }
    }
    try {
      rmSync(beforeDir, { recursive: true, force: true });
    } catch {
      // ベストエフォート
    }
  }
}

/** 受入基準が要求する短名エイリアス。cleanupBefore と等価。 */
export const cleanup = cleanupBefore;

/** checkout --force が無視対象外の未追跡ファイルを上書きする場合は中止する。 */
async function checkCheckoutCollisions(dir: string, sha: string, links: Map<string, string>) {
  const others = await runGitAsync(dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!others.ok) throw new Error("Cannot list Before files");
  if (!others.out) return;
  const tree = await runGitAsync(dir, ["ls-tree", "-r", "-z", "--name-only", sha]);
  if (!tree.ok) throw new Error("Cannot read target tree");
  // Git の相対パス同士を比較する。Windows では区切りと大文字小文字の別名も衝突する。
  const key = (path: string) => process.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;
  const tracked = new Set(tree.out.split("\0").filter(Boolean).map(key));
  const parents = new Set<string>();
  function ancestors(path: string) {
    const parts = path.split("/");
    return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
  }
  for (const path of tracked) for (const parent of ancestors(path)) parents.add(parent);
  for (const entry of others.out.split("\0")) {
    if (!entry || (process.platform !== "win32" && links.has(join(dir, entry)))) continue;
    const path = key(entry);
    if (tracked.has(path) || parents.has(path) || ancestors(path).some(p => tracked.has(p))) {
      throw new GitRequestError(409, "BEFORE_UNAVAILABLE", "編集前の未追跡ファイルと競合します。");
    }
  }
}

export async function resyncBeforeWorktree(handle: BeforeHandle) {
  const { root, worktreeRoot: dir } = handle;
  const unavailable = new GitRequestError(409, "BEFORE_UNAVAILABLE", "編集前の作業ツリーを確認できません。");
  // 検査中や checkout 後に Before が消えた場合も、Git コマンドの失敗と区別する。
  function inspect<T>(read: () => T): T {
    try {
      return read();
    } catch {
      throw unavailable;
    }
  }
  const real = (path: string) => inspect(() => realpathSync.native(path));
  const statAt = (path: string) => inspect(() => lstatSync(path, { throwIfNoEntry: false }));
  if (!dir || dirname(dir) !== resolve(tmpdir()) || !basename(dir).startsWith("uim-before-") ||
      !statAt(dir)?.isDirectory() ||
      !statAt(join(dir, WORKTREE_SOURCE_MARKER))?.isFile() ||
      !statAt(join(dir, ".git"))?.isFile()) throw unavailable;
  const top = await runGitAsync(root, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new GitRequestError(409, "NOT_GIT_REPO", "Git 管理外です。");
  const source = resolve(top.out);
  const offset = relative(real(source), real(root));
  if (readWorktreeSourceMarker(dir) !== source || join(dir, offset) !== handle.dir) throw unavailable;
  const beforeTop = await runGitAsync(dir, ["rev-parse", "--show-toplevel"]);
  if (!beforeTop.ok || real(beforeTop.out) !== real(dir)) throw unavailable;
  // .git が元リポジトリ本体や別の worktree を指す場合には書き込まない。
  const admin = await runGitAsync(dir, ["rev-parse", "--absolute-git-dir"]);
  if (!admin.ok) throw unavailable;
  const backlink = inspect(() => readFileSync(join(admin.out, "gitdir"), "utf8").trimEnd());
  if (real(backlink) !== real(join(dir, ".git"))) throw unavailable;
  const previous = await runGitAsync(dir, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!previous.ok) throw unavailable;
  const next = await runGitAsync(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!next.ok) throw new GitRequestError(409, "NO_HEAD", "HEAD がありません。");
  const head = next.out;
  const previousHead = previous.out;
  if (offset) {
    const tree = await runGitAsync(root, ["cat-file", "-t", head + ":" + offset.split(sep).join("/")]);
    if (!tree.ok || tree.out !== "tree") {
      throw new GitRequestError(409, "BEFORE_PATH_MISSING", "HEAD にプロジェクトのディレクトリがありません。");
    }
  }
  const checkBeforeDir = () => {
    if (real(handle.dir) !== join(real(dir), offset) ||
        !statAt(handle.dir)?.isDirectory()) throw unavailable;
  };
  checkBeforeDir();
  // 依存先が削除されたリンクは共有対象に含めない。作業ツリー自体の検証には real を使う。
  const tryReal = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return null;
    }
  };
  const links = new Map<string, string>();
  for (const [src, dst] of [[source, dir], [root, handle.dir]]) {
    for (const name of LINKED_DEPENDENCY_DIRS) {
      const path = join(dst, name);
      if (!statAt(path)?.isSymbolicLink()) continue;
      // native は junction 自体を辿り、リンク先と共有元の 8.3 短縮名も展開する。
      const target = tryReal(join(src, name));
      if (target !== null && tryReal(path) === target) links.set(path, target);
    }
  }
  // Git for Windows は junction 配下を通常のファイルとして列挙・更新し得る。
  // 確認済みの junction だけを検査前に外し、共有元を checkout から隔離する。
  const detachJunctions = () => {
    if (process.platform !== "win32" || !links.size) return;
    checkBeforeDir();
    for (const [path, target] of links) {
      if (statAt(path)?.isSymbolicLink() && tryReal(path) === target) inspect(() => unlinkSync(path));
    }
  };
  // 新たに tracked になった依存ディレクトリは checkout がリンクを置換する。
  // Before に展開されたコピーだけを退避し、共有元には書き込まない。
  const restoreLinks = () => {
    checkBeforeDir();
    for (const [path, target] of links) {
      const stat = statAt(path);
      if (!stat || stat.isSymbolicLink() && tryReal(path) === target) continue;
      const temp = mkdtempSync(join(dir, ".uim-deps-"));
      renameSync(path, join(temp, "checkout"));
      rmSync(temp, { recursive: true, force: true });
    }
    linkDependencyDirs(source, dir);
    if (offset) linkDependencyDirs(root, handle.dir);
    for (const [path, target] of links) {
      if (!statAt(path)?.isSymbolicLink() || real(path) !== target) throw unavailable;
    }
  };
  const checkout = (sha: string) => runGitAsync(dir, ["checkout", "--detach", "--force", sha]);
  // 検査中の部分的な取り外しや復旧の中断時は、空いた場所だけを戻す。
  const relinkMissing = () => {
    try {
      checkBeforeDir();
    } catch {
      return; // Before 自体が消失・置換された場合は書き込まない。
    }
    for (const [path, target] of links) linkDirectory(target, path);
  };
  try {
    detachJunctions();
    await checkCheckoutCollisions(dir, head, links);
  } catch (error) {
    relinkMissing();
    throw error;
  }
  try {
    if (!(await checkout(head)).ok) throw new Error("Before checkout failed");
    restoreLinks();
  } catch (error) {
    try {
      detachJunctions();
      await checkout(previousHead);
    } catch {
      // ロールバック中の失敗でもリンクの復旧を続け、最初のエラーを返す。
    }
    try {
      restoreLinks();
    } catch {
      relinkMissing();
    }
    throw error;
  }
  return { head, previousHead, changed: previousHead !== head };
}
