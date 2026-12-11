import { isLoopbackBindHost } from "../lib/bind-host.ts";
import { Hono } from "hono";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import {
  readFile,
  mkdir,
  rename,
  rm,
  unlink,
  writeFile,
  open,
  chmod,
  stat,
} from "node:fs/promises";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type Dirent,
} from "node:fs";
import { resolve, join, relative, isAbsolute, basename, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../lib/env.ts";
import { buildChildEnv } from "../lib/child-env.ts";
import { detectMonorepoApps, execManaged } from "../lib/runner.ts";
import {
  EDIT_MODELS,
  isAllowedEditModel,
  supportsAdaptiveThinking,
} from "../lib/models.ts";
import {
  hasKey,
  streamComplete,
  stripCodeFence,
  TruncatedError,
} from "../lib/claude.ts";
import { resolveSource } from "../lib/resolver.ts";
import {
  captureStreamFrame,
  connectStreamAdapter,
  disconnectStreamAdapter,
  getStreamStatus,
  hitTestStream,
} from "../lib/stream-session.ts";
import { CdpPreviewAdapter } from "../lib/adapters/cdp-adapter.ts";
import { FlutterVmServiceAdapter } from "../lib/adapters/flutter-adapter.ts";
import { AndroidAdbAdapter } from "../lib/adapters/android-adapter.ts";
import {
  isInsideRoot,
  isProtectedPath,
  PROTECTED_PATH_ERROR,
  realpathOrNearest,
} from "../lib/path-policy.ts";
import { createUnifiedDiff } from "../lib/diff.ts";
import {
  getInfo,
  getRoot,
  getLogs,
  getBefore,
  openAndStart,
  startProject,
  stopProject,
} from "../lib/state.ts";
import type { DomDescriptor } from "../lib/types.ts";
import {
  detectPackageManager,
  hasInstalledDependencies,
  packageInstallPlan,
  prepareCommandInvocation,
} from "../lib/package-manager.ts";

const pExecFile = promisify(execFile);
// 実行中の clone の dest(同じ dest への並行 clone を 409 で拒否する)。
const cloneLocks = new Set<string>();
const activeCloneTempDirs = new Set<string>();
const CLONE_TEMP_DIR_PATTERN =
  /^\.clone-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLONE_OWNER_MARKER_PATTERN =
  /^\.clone-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.owner\.json$/i;
const CLONE_OWNER_APP = "UImaneger";

function cloneOwnerMarkerPath(tmpDest: string): string {
  return `${tmpDest}.owner.json`;
}

/** 記録された PID のプロセスが確実に終了している場合のみ true を返す。 */
function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: unknown) {
    // ESRCH のみ「プロセスが存在しない（終了済み）」と確定。EPERM 等は生存・不明扱い。
    return (err as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

/** UImaneger が作成した所有者マーカーが存在し、かつ所有 PID が終了済みの場合のみ true。 */
function hasDeadCloneOwnerMarker(markerPath: string): boolean {
  try {
    if (!lstatSync(markerPath).isFile()) return false;
    const raw = readFileSync(markerPath, "utf8");
    const parsed = JSON.parse(raw) as { app?: unknown; pid?: unknown };
    if (parsed?.app !== CLONE_OWNER_APP) return false;
    if (typeof parsed.pid !== "number") return false;
    return isPidDead(parsed.pid);
  } catch {
    return false;
  }
}

/** シャットダウン時に進行中 clone の一時ディレクトリを同期削除する。 */
export function cleanupActiveCloneDirsSync(): void {
  for (const dir of [...activeCloneTempDirs]) {
    let dirRemoved = false;
    try {
      rmSync(dir, { recursive: true, force: true });
      dirRemoved = true;
    } catch {
      // シャットダウン中の best-effort（削除失敗時は次回 sweep のためマーカーを残す）
    }
    if (dirRemoved) {
      try {
        rmSync(cloneOwnerMarkerPath(dir), { force: true });
      } catch {
        // シャットダウン中の best-effort
      }
    }
    activeCloneTempDirs.delete(dir);
  }
}

/**
 * 起動時に workspacesDir 内に残った `.clone-<uuid>` ディレクトリを掃除する。
 * UImaneger 作成の所有者マーカーが存在し、かつ記録された PID が終了済みの場合のみ削除する。
 */
export function sweepStaleCloneDirs(wsDir = env.workspacesDir): void {
  if (!existsSync(wsDir)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(wsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (CLONE_TEMP_DIR_PATTERN.test(entry.name) && entry.isDirectory()) {
      const full = join(wsDir, entry.name);
      const markerPath = cloneOwnerMarkerPath(full);
      if (!hasDeadCloneOwnerMarker(markerPath)) continue;
      let dirRemoved = false;
      try {
        rmSync(full, { recursive: true, force: true });
        dirRemoved = true;
      } catch {
        // best-effort（ディレクトリ削除に失敗した場合は次回 sweep のためマーカーを残す）
      }
      if (dirRemoved) {
        try {
          rmSync(markerPath, { force: true });
        } catch {
          // best-effort
        }
      }
      continue;
    }
    // 対応する .clone-<uuid> ディレクトリが無い単独の終了済み所有者マーカーも掃除する
    if (CLONE_OWNER_MARKER_PATTERN.test(entry.name) && entry.isFile()) {
      const markerPath = join(wsDir, entry.name);
      const correspondingDir = markerPath.slice(0, -".owner.json".length);
      if (existsSync(correspondingDir)) continue;
      if (!hasDeadCloneOwnerMarker(markerPath)) continue;
      try {
        rmSync(markerPath, { force: true });
      } catch {
        // best-effort
      }
    }
  }
}

export type ApiAppEnv = {
  Variables: {
    resolvedBindHost?: string;
  };
};

export const api = new Hono<ApiAppEnv>();

// --- diff提案フロー の メモリストア (プロセス内) ---
type Confidence = "high" | "medium" | "low";

interface ProposalEntry {
  file: string;
  originalBytes: Buffer;
  original: string;
  proposed: string;
  relFile: string;
  line?: number;
  confidence: Confidence;
  instruction: string;
  createdAt: number;
  hadBom: boolean;
}

interface UndoEntry {
  file: string;
  relFile: string;
  /** 適用直前のディスク内容 */
  previousContent: string;
  /** 適用後にディスク上へ書いた内容 */
  appliedContent: string;
  proposalId: string;
}

interface HistoryEntry {
  id: string;
  relFile: string;
  summary?: string;
  instruction?: string;
  appliedAt: string;
  kind: "apply" | "undo" | "redo";
}

const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const PROPOSAL_MAX = 100;
const UNDO_MAX = 50;
export const JSON_BODY_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_COMMIT_MESSAGE = "UImaneger edit";
const COMMIT_MESSAGE_MAX_CHARS = 500;
const RUN_COMMAND_MAX_CHARS = 2_000;
const INSTRUCTION_MAX_CHARS = 20_000;
const GIT_CLONE_TIMEOUT_MS = 120_000;
const GIT_OPERATION_TIMEOUT_MS = 30_000;
const PACKAGE_INSTALL_TIMEOUT_MS = 300_000;
const HISTORY_MAX = 100;
// メモリ上ストア(proposal・undo/redo・history)の合計バイト上限。超えたら古いものから捨てる。
const STORE_MAX_BYTES = 64 * 1024 * 1024;
// テスト用に上限を差し替えられるようにする(本番は既定値のまま)。
export const __limits = { storeMaxBytes: STORE_MAX_BYTES };

const proposalStore = new Map<string, ProposalEntry>();
const undoStack: UndoEntry[] = [];
const redoStack: UndoEntry[] = [];
const historyLog: HistoryEntry[] = [];

/** apply/undo 中の proposalId を保護するための処理中セット(同一 proposalId の並行二重書き込み防止)。 */
const inFlight = new Set<string>();
/** apply/undo の read-compare-write を対象ファイル単位で直列化するキュー。 */
const fileLocks = new Map<string, Promise<void>>();
/** apply/undo/redo の履歴トランザクション全体を直列化するキュー。 */
let historyLock = Promise.resolve();
// テスト/検証用途にストアを公開 (本番はプロセス内メモリ)
export const __stores = {
  proposalStore,
  undoStack,
  redoStack,
  inFlight,
  historyLog,
};
let storesRoot: string | null = null;
let projectEpoch = 0;
/** 履歴ロック待ち・実行中のプロジェクト切替の数 */
let pendingSwitches = 0;

function sanitizeForLog(value: unknown): string {
  let s = String(value ?? "");
  for (const secret of [env.anthropicKey, process.env.ANTHROPIC_API_KEY]) {
    if (secret) s = s.split(secret).join("[REDACTED]");
  }
  return s.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED]");
}

function serverErrorPayload(c: Context, e: unknown, relFile?: string) {
  const err = e as { name?: string; message?: string; status?: unknown };
  console.error(
    JSON.stringify({
      level: "error",
      method: c.req.method,
      route: c.req.path,
      relFile,
      name: sanitizeForLog(err?.name || "Error"),
      message: sanitizeForLog(err?.message ?? e),
      status: err?.status,
    })
  );
  return { error: clientErrorMessage(e, relFile) };
}

const FS_READ_SYSCALLS = new Set(["open", "read", "stat", "lstat", "fstat", "scandir", "readlink", "access"]);
const FS_WRITE_SYSCALLS = new Set(["write", "rename", "unlink", "mkdir", "rmdir", "copyfile", "chmod"]);

/**
 * クライアントへ返すエラー文。OS のファイル操作例外 (code: EACCES 等) は絶対パスを含むため
 * 分類済みの汎用文に置き換え、詳細はサーバログ (serverErrorPayload) のみに残す。
 * それ以外の例外も API キーを伏せ、プロジェクトルートの絶対パスは相対表記にする。
 */
export function clientErrorMessage(e: unknown, relFile?: string): string {
  const err = e as { code?: unknown; syscall?: unknown; message?: unknown };
  const where = relFile ? ` (${relFile})` : "";
  if (typeof err?.code === "string" && /^E[A-Z0-9]+$/.test(err.code)) {
    const syscall = typeof err.syscall === "string" ? err.syscall : "";
    if (FS_WRITE_SYSCALLS.has(syscall)) return `ファイルを書き込めませんでした${where}`;
    if (FS_READ_SYSCALLS.has(syscall)) return `ソースファイルを読めませんでした${where}`;
    return `ファイル操作に失敗しました${where}`;
  }
  return redactLocalPaths(sanitizeForLog(err?.message ?? e), [
    { path: getRoot(), label: "." },
    // clone 先 (UIM_WORKSPACES_DIR) の絶対パスは "workspaces" に置き換える
    { path: resolve(env.workspacesDir), label: "workspaces" },
  ]);
}

/**
 * メッセージ中の絶対パスを表示用ラベルに置き換える。
 * - 長いパスを優先する(ルートと workspaces が親子でも、より具体的な方で置換する)
 * - パス要素の境界でだけ一致させる(`/w` が `/www` にも、URL の `//w` にも一致しない)
 * - 区切りは / と \ のどちらにも一致し、Windows では大文字小文字を区別しない
 * - ファイルシステムのルート(`/`、`C:\`)は置換しない
 */
export function redactLocalPaths(
  message: string,
  entries: Array<{ path: string | null | undefined; label: string }>,
  platform: NodeJS.Platform = process.platform
): string {
  const usable = entries
    .filter((entry): entry is { path: string; label: string } => Boolean(entry.path))
    .map((entry) => ({ ...entry, path: entry.path.replace(/[\\/]+$/, "") }))
    .filter((entry) => entry.path && !/^[A-Za-z]:$/.test(entry.path))
    .sort((a, b) => b.path.length - a.path.length);
  if (!usable.length) return message;
  const toPattern = (path: string) =>
    path
      .split(/[\\/]+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\\\/]+");
  const pattern = new RegExp(
    `(?<![A-Za-z0-9._~:\\\\/-])(?:${usable.map((entry) => `(${toPattern(entry.path)})`).join("|")})(?![A-Za-z0-9._~-])([\\\\/]+)?`,
    platform === "win32" ? "gi" : "g"
  );
  return message.replace(pattern, (...match: unknown[]) => {
    const groups = match.slice(1, usable.length + 1) as Array<string | undefined>;
    const index = groups.findIndex((group) => group !== undefined);
    const separator = match[usable.length + 1] as string | undefined;
    const label = usable[index]!.label;
    if (label === ".") return separator ? "" : ".";
    return separator ? `${label}/` : label;
  });
}

function serverError(c: Context, e: unknown, relFile?: string) {
  if (e instanceof WriteTargetRejectedError) return c.json({ error: e.message }, 403);
  return c.json(serverErrorPayload(c, e, relFile), 500);
}

async function readJsonBody<T extends Record<string, unknown>>(
  c: Context
): Promise<T | Response> {
  const raw = await readJsonText(c);
  if (raw instanceof Response) return raw;
  try {
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "JSON body はオブジェクトである必要があります" }, 400);
    }
    return body as T;
  } catch {
    return c.json({ error: "JSON body が不正です" }, 400);
  }
}

async function readOptionalJsonBody<T extends Record<string, unknown>>(
  c: Context
): Promise<T | Response> {
  const raw = await readJsonText(c);
  if (raw instanceof Response) return raw;
  if (!raw.trim()) return {} as T;
  try {
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "JSON body はオブジェクトである必要があります" }, 400);
    }
    return body as T;
  } catch {
    return c.json({ error: "JSON body が不正です" }, 400);
  }
}

const EXPECTED_ROOT_MISMATCH_ERROR =
  "開いているプロジェクトが切り替わっています。画面を更新してからやり直してください。";

function isSameProjectRoot(currentRoot: string, expectedRoot: string): boolean {
  if (!expectedRoot.trim()) return false;
  return resolve(currentRoot) === resolve(expectedRoot);
}

function parseExpectedRoot(
  value: unknown
):
  | { ok: true; expectedRoot: string | undefined }
  | { ok: false; error: string } {
  if (value === undefined) return { ok: true, expectedRoot: undefined };
  if (typeof value !== "string") {
    return { ok: false, error: "expectedRoot は文字列である必要があります" };
  }
  return { ok: true, expectedRoot: value };
}

function checkExpectedRoot(
  currentRoot: string | null,
  expectedRoot: string | undefined,
  entryRoot?: string | null
): { status: 409; error: string } | null {
  if (expectedRoot !== undefined) {
    if (!currentRoot || !isSameProjectRoot(currentRoot, expectedRoot)) {
      return { status: 409, error: EXPECTED_ROOT_MISMATCH_ERROR };
    }
    return null;
  }
  if (entryRoot !== undefined && currentRoot !== entryRoot) {
    return { status: 409, error: EXPECTED_ROOT_MISMATCH_ERROR };
  }
  return null;
}

function jsonBodyTooLarge(c: Context): Response {
  return c.json(
    { error: `JSON body が大きすぎます (${JSON_BODY_MAX_BYTES} bytes まで)` },
    413
  );
}

async function readJsonText(c: Context): Promise<string | Response> {
  const contentLength = c.req.header("content-length");
  if (contentLength !== undefined) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return c.json({ error: "Content-Length が不正です" }, 400);
    }
    if (parsed > JSON_BODY_MAX_BYTES) return jsonBodyTooLarge(c);
  }

  const stream = c.req.raw.body;
  if (!stream) return "";

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > JSON_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return jsonBodyTooLarge(c);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function ensureStoresForCurrentRoot(): void {
  const root = getRoot();
  if (root === storesRoot) return;
  proposalStore.clear();
  undoStack.splice(0);
  redoStack.splice(0);
  historyLog.splice(0);
  inFlight.clear();
  storesRoot = root;
  projectEpoch++;
}

function isCurrentProject(root: string, epoch: number): boolean {
  ensureStoresForCurrentRoot();
  return getRoot() === root && projectEpoch === epoch;
}

async function withHistoryLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = historyLock;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  historyLock = previous.then(
    () => current,
    () => current
  );

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
  }
}

/** テストからも使う(ロック待ちの後で書き込み先が再検査されることの回帰テスト) */
export async function withFileLock<T>(
  file: string,
  fn: () => Promise<T>
): Promise<T> {
  // 鍵は実体パス。symlink と実体への同時書き込みも同じ鍵で直列化する。
  const abs = resolve(file);
  const key = realpathOrNearest(abs) ?? abs;
  const previous = fileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const queued = previous.then(
    () => current,
    () => current
  );
  fileLocks.set(key, queued);

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(key) === queued) fileLocks.delete(key);
  }
}

function isWithinPath(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function portableRelative(parent: string, child: string): string {
  return relative(parent, child).replace(/\\/g, "/");
}

export function isSafeGitRepoUrl(repo: unknown): repo is string {
  if (typeof repo !== "string") return false;
  const value = repo.trim();
  if (!value || value !== repo) return false;
  if (value.startsWith("-")) return false;
  if (/\s/.test(value)) return false;
  if (value.includes("::")) return false;
  if (value.startsWith("file:")) return false;

  const scpLike = value.match(/^git@([^:\s]+):([^\s]+)$/);
  if (scpLike) return !scpLike[1].startsWith("-");

  try {
    const url = new URL(value);
    return (
      Boolean(url.hostname) &&
      !url.hostname.startsWith("-") &&
      (url.protocol === "https:" || url.protocol === "ssh:")
    );
  } catch {
    return false;
  }
}

export function isTrustedRunCommandHost(
  host: string | null | undefined
): boolean {
  const raw = host?.trim().toLowerCase();
  if (!raw || raw.includes("/") || raw.includes("@")) return false;
  let hostname: string;
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/") return false;
    hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}

export { isLoopbackBindHost };

function normalizeRunCommand(
  value: unknown
):
  | { ok: true; command: string | undefined }
  | { ok: false; error: string } {
  if (value === undefined) return { ok: true, command: undefined };
  if (typeof value !== "string") {
    return { ok: false, error: "runCommand は文字列である必要があります" };
  }
  const command = value.trim();
  if (!command) return { ok: false, error: "runCommand が空です" };
  if (command.length > RUN_COMMAND_MAX_CHARS) {
    return {
      ok: false,
      error: `runCommand は ${RUN_COMMAND_MAX_CHARS} 文字以内にしてください`,
    };
  }
  if (/[\u0000-\u001F\u007F]/.test(command)) {
    return { ok: false, error: "runCommand に制御文字は使えません" };
  }
  return { ok: true, command };
}

function normalizeInstruction(
  value: unknown
): { ok: true; instruction: string } | { ok: false; error: string } {
  if (typeof value !== "string") {
    return { ok: false, error: "指示は文字列である必要があります" };
  }
  const instruction = value.trim();
  if (!instruction) return { ok: false, error: "指示が空です" };
  if (instruction.length > INSTRUCTION_MAX_CHARS) {
    return {
      ok: false,
      error: `指示は ${INSTRUCTION_MAX_CHARS} 文字以内にしてください`,
    };
  }
  if (instruction.includes("\0")) {
    return { ok: false, error: "指示にNUL文字は使えません" };
  }
  return { ok: true, instruction };
}

function runCommandAccessAllowed(
  host: string | undefined,
  bindHost?: string
): boolean {
  return isLoopbackBindHost(bindHost ?? process.env.UIM_HOST) && isTrustedRunCommandHost(host);
}

function cloneDirectoryName(repo: string): string {
  let pathname = repo;
  const scpLike = repo.match(/^git@[^:]+:(.+)$/);
  if (scpLike) pathname = scpLike[1];
  else {
    try {
      pathname = new URL(repo).pathname;
    } catch {
      // isSafeGitRepoUrl 済みのため通常は到達しない。
    }
  }
  const slug = basename(pathname)
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "repo";
  const fingerprint = createHash("sha256").update(repo).digest("hex").slice(0, 10);
  return `${slug}-${fingerprint}`;
}

function normalizeCommitMessage(
  message: unknown
): { ok: true; message: string } | { ok: false; error: string } {
  if (message !== undefined && typeof message !== "string") {
    return { ok: false, error: "commit message は文字列である必要があります" };
  }
  const trimmed =
    typeof message === "string" ? message.trim().replace(/\r\n?/g, "\n") : "";
  const normalized = trimmed || DEFAULT_COMMIT_MESSAGE;
  if (normalized.length > COMMIT_MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      error: `commit message は ${COMMIT_MESSAGE_MAX_CHARS} 文字以内にしてください`,
    };
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalized)) {
    return { ok: false, error: "commit message に制御文字は使えません" };
  }
  return { ok: true, message: normalized };
}

async function hasStagedGitChanges(
  root: string,
  pathspec: readonly string[]
): Promise<boolean> {
  try {
    await pExecFile("git", ["diff", "--cached", "--quiet", "--exit-code", ...pathspec], {
      cwd: root,
      env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
      timeout: GIT_OPERATION_TIMEOUT_MS,
      windowsHide: true,
    });
    return false;
  } catch (e) {
    if (Number((e as { code?: unknown }).code) === 1) return true;
    throw e;
  }
}

/** 書き込み先が検査後に保護パスやプロジェクト外へ変わった時に atomicWrite が投げる。 */
export class WriteTargetRejectedError extends Error {
  constructor() {
    super("書き込み先が検査後に変わったため中止しました");
    this.name = "WriteTargetRejectedError";
  }
}

/** 新規ファイルの既定 mode(0o666 & ~umask)。process.umask() の読み取りは非推奨なので、
 * 同じディレクトリに 0o666 で空ファイルを作って OS が適用した mode を読む。 */
async function defaultFileMode(dir: string): Promise<number> {
  const probe = join(dir, `.uim-umask-${randomUUID()}`);
  const handle = await open(probe, "wx", 0o666);
  try {
    return (await handle.stat()).mode & 0o777;
  } finally {
    await handle.close();
    await unlink(probe).catch(() => {});
  }
}

/**
 * 一時ファイルに書いてから rename で置き換える。symlink はリンクを保ってリンク先(実体)を
 * 更新し、既存ファイルの権限(mode & 0o777)は umask に依存せず引き継ぐ。一時ファイルは
 * 新規・既存とも排他作成・0600 で作って内容を書き、最終 mode(新規は 0o666 & ~umask)に
 * 合わせてから rename する。Windows では mode を扱わない。
 * root を渡すと、書き込み前と rename 直前に実体を解決し直し、検査時と違う・root 外・
 * 保護パスなら WriteTargetRejectedError で中止する(検査後の symlink 差し替え対策)。
 */
export async function atomicWrite(
  path: string,
  content: string | Uint8Array,
  root?: string
): Promise<void> {
  const abs = resolve(path);
  const target = realpathOrNearest(abs) ?? abs;
  const assertTarget = () => {
    if (root === undefined) return;
    if (
      realpathOrNearest(abs) !== target ||
      !inRoot(root, target) ||
      isProtectedPath(root, target)
    ) {
      throw new WriteTargetRejectedError();
    }
  };
  assertTarget();
  let mode: number | null = null;
  try {
    const st = await stat(target);
    if (!st.isFile()) throw new Error("通常ファイルではないため書き込めません");
    mode = st.mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const posix = process.platform !== "win32";
  if (mode === null && posix) mode = await defaultFileMode(dirname(target));
  const tmp = `${target}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (mode !== null && posix) await chmod(tmp, mode);
    assertTarget();
    await rename(tmp, target);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

function remapBeforeSource(root: string, d: DomDescriptor): DomDescriptor {
  const source = d.source;
  const fileName = source?.fileName;
  if (!fileName) return d;
  let localFile = fileName;
  if (fileName.startsWith("file:")) {
    try {
      localFile = fileURLToPath(fileName);
    } catch {
      return d;
    }
  }
  if (!isAbsolute(localFile)) return d;
  const before = getBefore();
  if (!before?.dir || !isWithinPath(before.dir, localFile)) return d;
  return {
    ...d,
    source: {
      fileName: join(root, relative(resolve(before.dir), resolve(localFile))),
      lineNumber: source.lineNumber,
      columnNumber: source.columnNumber,
    },
  };
}

function decodeEditableUtf8(buf: Buffer):
  | { ok: true; text: string; hadBom: boolean }
  | { ok: false; error: string } {
  const decoded = buf.toString("utf8");
  if (Buffer.compare(Buffer.from(decoded, "utf8"), buf) !== 0) {
    return {
      ok: false,
      error: "このファイルはUTF-8ではないため安全に編集できません。",
    };
  }
  const hadBom = decoded.startsWith("\uFEFF");
  return {
    ok: true,
    text: hadBom ? decoded.slice(1) : decoded,
    hadBom,
  };
}

function withBom(content: string, hadBom: boolean): string {
  const withoutBom = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return hadBom ? `\uFEFF${withoutBom}` : withoutBom;
}

function countEols(content: string): { crlf: number; bareLf: number } {
  let crlf = 0;
  let bareLf = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] !== "\n") continue;
    if (i > 0 && content[i - 1] === "\r") crlf++;
    else bareLf++;
  }
  return { crlf, bareLf };
}

function restoreDominantCrLf(original: string, edited: string): string {
  const { crlf, bareLf } = countEols(original);
  if (crlf <= bareLf) return edited;

  let restored = "";
  for (let i = 0; i < edited.length; i++) {
    const ch = edited[i];
    if (ch === "\n" && (i === 0 || edited[i - 1] !== "\r")) {
      restored += "\r\n";
    } else {
      restored += ch;
    }
  }
  return restored;
}

function restoreTrailingNewline(original: string, edited: string): string {
  if (!edited || !original.endsWith("\n") || edited.endsWith("\n")) {
    return edited;
  }
  return edited + (original.endsWith("\r\n") ? "\r\n" : "\n");
}

/** 期限切れ・過剰件数の提案を破棄(TTL 30分 / 上限 PROPOSAL_MAX)。 */
function pruneProposals(): void {
  const now = Date.now();
  for (const [id, entry] of proposalStore) {
    if (now - entry.createdAt > PROPOSAL_TTL_MS) proposalStore.delete(id);
  }
  if (proposalStore.size > PROPOSAL_MAX) {
    const sorted = [...proposalStore.entries()].sort(
      (a, b) => a[1].createdAt - b[1].createdAt
    );
    const removeCount = proposalStore.size - PROPOSAL_MAX;
    for (let k = 0; k < removeCount; k++) proposalStore.delete(sorted[k][0]);
  }
}

const utf8Bytes = (s: string | undefined): number =>
  s ? Buffer.byteLength(s, "utf8") : 0;
const proposalBytes = (e: ProposalEntry): number =>
  e.originalBytes.byteLength +
  utf8Bytes(e.original) +
  utf8Bytes(e.proposed) +
  utf8Bytes(e.instruction);
const undoEntryBytes = (e: UndoEntry): number =>
  utf8Bytes(e.previousContent) + utf8Bytes(e.appliedContent);
const historyEntryBytes = (e: HistoryEntry): number =>
  utf8Bytes(e.summary) + utf8Bytes(e.instruction) + utf8Bytes(e.relFile);

/** 提案追加時に退避できない領域（in-flight 提案 + undo + redo + history）の合計バイト。 */
function nonEvictableBytesForProposal(): number {
  let bytes = 0;
  for (const [id, e] of proposalStore.entries()) {
    if (inFlight.has(id)) bytes += proposalBytes(e);
  }
  for (const e of undoStack) bytes += undoEntryBytes(e);
  for (const e of redoStack) bytes += undoEntryBytes(e);
  for (const e of historyLog) bytes += historyEntryBytes(e);
  return bytes;
}

/** 履歴系（historyLog + redoStack + undoStack）の合計上限割合。残余 25% を新規提案枠として予約し 413 デッドロックを防ぐ。 */
const HISTORY_BUDGET_RATIO = 0.75;

/**
 * ストア全体の合計バイトが上限を超えたら古いものから捨てる。
 * 順序: 提案(一時的・処理中と keepProposalId は除外) → 表示用 historyLog → redoStack → undoStack。
 * proposalsOnly では提案だけを対象にする(提案の追加で undo を失わせない)。
 * 非 proposalsOnly（apply/undo/redo 履歴追加時）は、履歴系合計も storeMaxBytes の 75% 以内に抑えて
 * 新規提案用の予約枠を確保する。
 */
function enforceStoreByteLimit(
  keepProposalId?: string,
  proposalsOnly = false
): void {
  const sum = (items: Iterable<number>) => {
    let n = 0;
    for (const v of items) n += v;
    return n;
  };
  let proposalTotal = sum([...proposalStore.values()].map(proposalBytes));
  let historyTotal =
    sum(undoStack.map(undoEntryBytes)) +
    sum(redoStack.map(undoEntryBytes)) +
    sum(historyLog.map(historyEntryBytes));
  const limit = __limits.storeMaxBytes;
  if (proposalTotal + historyTotal > limit) {
    const oldestProposals = [...proposalStore.entries()]
      .filter(([id]) => id !== keepProposalId && !inFlight.has(id))
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [id, entry] of oldestProposals) {
      if (proposalTotal + historyTotal <= limit) break;
      proposalStore.delete(id);
      proposalTotal -= proposalBytes(entry);
    }
  }
  // 新しい提案の追加では、undo/redo/history(ユーザーの復元手段)を押し出さない。
  if (proposalsOnly) return;
  const historyLimit = Math.floor(limit * HISTORY_BUDGET_RATIO);
  const needsEvict = () =>
    proposalTotal + historyTotal > limit || historyTotal > historyLimit;
  // 表示用 historyLog は復元手段ではないため、redo/undo より先に退避する。
  while (needsEvict() && historyLog.length > 0) {
    historyTotal -= historyEntryBytes(historyLog.shift()!);
  }
  for (const stack of [redoStack, undoStack]) {
    while (needsEvict() && stack.length > 0) {
      historyTotal -= undoEntryBytes(stack.shift()!);
    }
  }
}

/** undo スタックへ積みつつ件数上限(UNDO_MAX)・合計バイト上限を維持。古いものから破棄。 */
function pushUndo(entry: UndoEntry): void {
  undoStack.push(entry);
  while (undoStack.length > UNDO_MAX) undoStack.shift();
  enforceStoreByteLimit();
}

/** redo スタックへ積みつつ件数上限(UNDO_MAX)・合計バイト上限を維持。古いものから破棄。 */
function pushRedo(entry: UndoEntry): void {
  redoStack.push(entry);
  while (redoStack.length > UNDO_MAX) redoStack.shift();
  enforceStoreByteLimit();
}

/** 編集履歴へ記録しつつ件数上限(HISTORY_MAX)・合計バイト上限を維持。古いものから破棄。 */
function pushHistory(entry: HistoryEntry): void {
  historyLog.push(entry);
  while (historyLog.length > HISTORY_MAX) historyLog.shift();
  enforceStoreByteLimit();
}

/**
 * root 配下かを realpath で判定(シンボリックリンク経由のトラバーサルを防止)。
 * ファイルが未存在の場合は親ディレクトリを realpath して判定する。
 */
function inRoot(root: string, file: string): boolean {
  if (typeof root !== "string" || typeof file !== "string") return false;
  return isInsideRoot(root, file);
}

/**
 * descriptor の形を検証。必須フィールドを欠落や型違いで 400 にするためのエラー文を返す。
 * classes は任意扱い(未指定可)。
 */
function validateDescriptor(d: unknown): string | null {
  if (!d || typeof d !== "object") return "descriptor が必要です。";
  const o = d as Record<string, unknown>;
  if (typeof o.tag !== "string") return "descriptor.tag は文字列である必要があります。";
  if (o.id !== undefined && typeof o.id !== "string")
    return "descriptor.id は文字列である必要があります。";
  if (o.classes !== undefined && !Array.isArray(o.classes))
    return "descriptor.classes は配列である必要があります。";
  if (
    Array.isArray(o.classes) &&
    !o.classes.every((c) => typeof c === "string")
  )
    return "descriptor.classes は文字列配列である必要があります。";
  if (
    o.attrs !== undefined &&
    (typeof o.attrs !== "object" || o.attrs === null || Array.isArray(o.attrs))
  )
    return "descriptor.attrs はオブジェクトである必要があります。";
  if (
    o.attrs &&
    !Object.values(o.attrs as Record<string, unknown>).every(
      (value) => typeof value === "string"
    )
  )
    return "descriptor.attrs の値は文字列である必要があります。";
  if (o.textSnippet !== undefined && typeof o.textSnippet !== "string")
    return "descriptor.textSnippet は文字列である必要があります。";
  if (o.domPath !== undefined && typeof o.domPath !== "string")
    return "descriptor.domPath は文字列である必要があります。";
  if (o.source !== undefined) {
    if (
      typeof o.source !== "object" ||
      o.source === null ||
      Array.isArray(o.source)
    )
      return "descriptor.source はオブジェクトである必要があります。";
    const s = o.source as Record<string, unknown>;
    if (s.fileName !== undefined && typeof s.fileName !== "string")
      return "descriptor.source.fileName は文字列である必要があります。";
    if (s.lineNumber !== undefined && typeof s.lineNumber !== "number")
      return "descriptor.source.lineNumber は数値である必要があります。";
    if (s.columnNumber !== undefined && typeof s.columnNumber !== "number")
      return "descriptor.source.columnNumber は数値である必要があります。";
  }
  return null;
}

/** 検証済み descriptor の任意フィールド(classes/attrs/domPath)を安全な既定値で補充する。 */
function normalizeDescriptor(d: DomDescriptor): DomDescriptor {
  return {
    ...d,
    classes: Array.isArray(d.classes) ? d.classes : [],
    attrs:
      d.attrs && typeof d.attrs === "object" && !Array.isArray(d.attrs)
        ? d.attrs
        : {},
    domPath: typeof d.domPath === "string" ? d.domPath : "",
    tag: typeof d.tag === "string" ? d.tag : "",
  };
}

api.get("/status", (c) => {
  ensureStoresForCurrentRoot();
  return c.json({
    info: getInfo(),
    hasKey: hasKey(),
    logs: getLogs().slice(-50),
    undoDepth: undoStack.length,
    redoDepth: redoStack.length,
    historyCount: historyLog.length,
  });
});

api.get("/models", (c) => {
  const models: Array<{ id: string; label: string; note: string }> = [
    ...EDIT_MODELS,
  ];
  if (!EDIT_MODELS.some((model) => model.id === env.editModel)) {
    models.push({
      id: env.editModel,
      label: env.editModel,
      note: "UIM_EDIT_MODEL",
    });
  }
  return c.json({ models, default: env.editModel });
});

/**
 * ルート切替は apply/undo/redo と同じ履歴ロック内で行う。書き込み中に切り替わると
 * 旧プロジェクトのファイルだけ書き換わり、応答 409・履歴なしになるため、進行中の
 * 書き込みと履歴記録が終わるまで切替を待たせる。
 */
async function switchProject(path: string, command: string | undefined) {
  pendingSwitches++;
  try {
    return await withHistoryLock(async () => {
      try {
        return await openAndStart(path, { command });
      } finally {
        // 起動失敗でもルートは切り替わり得るので、ストアは常に現在のルートへ合わせる
        ensureStoresForCurrentRoot();
      }
    });
  } finally {
    pendingSwitches--;
  }
}

/**
 * 切替(dev server の起動待ちを含み最大で数十秒)を待っている間の apply/undo/redo は、
 * 切替の後ろに並べても旧プロジェクト向けとして 409 になるだけなので、すぐに断る。
 */
function rejectDuringSwitch(c: Context): Response | null {
  if (pendingSwitches === 0) return null;
  return c.json({ error: "プロジェクトを切り替え中です。切替の完了後にやり直してください。" }, 409);
}

api.post("/project/open", async (c) => {
  const body = await readJsonBody<{
    path: string;
    runCommand?: string;
  }>(c);
  if (body instanceof Response) return body;
  const { path } = body;
  const normalizedCommand = normalizeRunCommand(body.runCommand);
  if (!normalizedCommand.ok) {
    return c.json({ error: normalizedCommand.error }, 400);
  }
  const runCommand = normalizedCommand.command;
  if (runCommand && !runCommandAccessAllowed(c.req.header("host"), c.get("resolvedBindHost"))) {
    return c.json(
      { error: "runCommand の実行にはローカルからのアクセスが必要です" },
      403
    );
  }
  if (typeof path !== "string" || !path.trim()) {
    return c.json({ error: "path は空でない文字列である必要があります" }, 400);
  }
  let projectPath: string;
  try {
    projectPath = resolve(path);
    if (!statSync(projectPath).isDirectory()) {
      return c.json({ error: `ディレクトリではありません: ${path}` }, 400);
    }
  } catch {
    return c.json({ error: `パスが存在しません: ${path}` }, 400);
  }
  try {
    const info = await switchProject(projectPath, runCommand);
    return c.json({ info });
  } catch (e) {
    return serverError(c, e);
  }
});

/**
 * monorepo のサブアプリ候補。ルートに起動 script が無い場合は open が失敗して
 * セッションが残らないため、現在のプロジェクトではなく指定されたディレクトリを調べる。
 * 返すのは root の内側の候補だけ(path-policy で検証する)。
 */
api.get("/project/subapps", (c) => {
  const root = c.req.query("root");
  if (!root?.trim() || root.includes("\0")) {
    return c.json({ error: "root は空でない文字列である必要があります" }, 400);
  }
  const projectRoot = resolve(root);
  try {
    if (
      realpathOrNearest(projectRoot) === null ||
      !statSync(projectRoot).isDirectory()
    ) {
      return c.json({ error: `ディレクトリではありません: ${root}` }, 400);
    }
  } catch {
    return c.json({ error: `パスが存在しません: ${root}` }, 400);
  }
  try {
    return c.json({ root: projectRoot, apps: detectMonorepoApps(projectRoot) });
  } catch (e) {
    return serverError(c, e);
  }
});

api.post("/project/clone", async (c) => {
  const body = await readJsonBody<{
    repo: string;
    runCommand?: string;
  }>(c);
  if (body instanceof Response) return body;
  const { repo } = body;
  const normalizedCommand = normalizeRunCommand(body.runCommand);
  if (!normalizedCommand.ok) {
    return c.json({ error: normalizedCommand.error }, 400);
  }
  const runCommand = normalizedCommand.command;
  if (runCommand && !runCommandAccessAllowed(c.req.header("host"), c.get("resolvedBindHost"))) {
    return c.json(
      { error: "runCommand の実行にはローカルからのアクセスが必要です" },
      403
    );
  }
  if (!repo) return c.json({ error: "repo URL が必要です" }, 400);
  if (!isSafeGitRepoUrl(repo))
    return c.json({ error: "対応していないリポジトリURL形式です" }, 400);
  let installError: string | null = null;
  let lockedDest: string | null = null;
  /** clone(または既存 clone の確認)まで成功した場合の clone 先 */
  let clonedRoot: string | null = null;
  try {
    const wsDir = resolve(env.workspacesDir);
    await mkdir(wsDir, { recursive: true });
    const dest = join(wsDir, cloneDirectoryName(repo));
    if (cloneLocks.has(dest)) {
      return c.json(
        { error: "同じリポジトリのクローンが進行中です。完了までお待ちください" },
        409
      );
    }
    cloneLocks.add(dest);
    lockedDest = dest;
    if (!existsSync(dest)) {
      // 同じ親ディレクトリの一時ディレクトリへ clone し、成功時だけ rename で確定する。
      // 失敗・タイムアウトで不完全な dest が「クローン済み」と判定されるのを防ぐ。
      const tmpDest = join(wsDir, `.clone-${randomUUID()}`);
      const markerPath = cloneOwnerMarkerPath(tmpDest);
      activeCloneTempDirs.add(tmpDest);
      try {
        await writeFile(
          markerPath,
          JSON.stringify({
            app: CLONE_OWNER_APP,
            pid: process.pid,
            startedAt: Date.now(),
          }),
          "utf8"
        );
        await execManaged(
          "git",
          [
            "-c",
            "protocol.ext.allow=never",
            "clone",
            "--depth",
            "1",
            "--",
            repo,
            tmpDest,
          ],
          {
            cwd: wsDir,
            env: buildChildEnv({
              GIT_ALLOW_PROTOCOL: "https:ssh",
              GIT_TERMINAL_PROMPT: "0",
            }),
            maxBuffer: 8 * 1024 * 1024,
            timeout: GIT_CLONE_TIMEOUT_MS,
          }
        );
        await rename(tmpDest, dest);
        await rm(markerPath, { force: true }).catch(() => {});
      } catch (e) {
        const dirRemoved = await rm(tmpDest, { recursive: true, force: true })
          .then(() => true)
          .catch(() => false);
        if (dirRemoved) {
          await rm(markerPath, { force: true }).catch(() => {});
        }
        throw e;
      } finally {
        activeCloneTempDirs.delete(tmpDest);
      }
    } else {
      if (!existsSync(join(dest, ".git"))) {
        throw new Error(
          `Clone先が既に存在しますがGitリポジトリではありません: workspaces/${basename(dest)}`
        );
      }
      const { stdout } = await pExecFile(
        "git",
        ["remote", "get-url", "origin"],
        {
          cwd: dest,
          env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
          timeout: 15_000,
          windowsHide: true,
        }
      );
      if (stdout.trim() !== repo) {
        throw new Error(`Clone先のoriginが要求URLと一致しません: workspaces/${basename(dest)}`);
      }
    }
    clonedRoot = dest;
    // packageManager/lockfileを尊重し、cloneしたコードのlifecycle scriptは実行しない。
    if (existsSync(join(dest, "package.json"))) {
      const packageManager = detectPackageManager(dest);
      const installPlan = packageInstallPlan(packageManager);
      const { command, args, detached: _detached, ...spawnOptions } =
        prepareCommandInvocation(installPlan.command, installPlan.args);
      if (!hasInstalledDependencies(dest, packageManager.name)) {
        await execManaged(command, args, {
          ...spawnOptions,
          cwd: dest,
          env: buildChildEnv({
            CI: "1",
            YARN_ENABLE_SCRIPTS: "false",
          }),
          maxBuffer: 32 * 1024 * 1024,
          timeout: PACKAGE_INSTALL_TIMEOUT_MS,
        }).catch((e: any) => {
          installError = `${packageManager.name}: ${String(
            e?.stderr || e?.message || e
          )}`
            .split("\n")
            .slice(-8)
            .join("\n");
        });
      }
    }
    const info = await switchProject(dest, runCommand);
    return c.json(
      installError
        ? {
            info,
            warning: `依存関係のインストールに失敗した可能性があります:\n${installError}`,
          }
        : { info }
    );
  } catch (e) {
    // clone 後の起動失敗は、monorepo のサブアプリを選べるように clone 先も返す
    const cloned = clonedRoot ? { cloneRoot: clonedRoot } : {};
    if (installError) {
      return c.json(
        {
          error: `依存関係のインストールに失敗した可能性があります:\n${installError}\n---\n起動エラー: ${String(
            (e as Error)?.message ?? e
          )}`,
          ...cloned,
        },
        500
      );
    }
    if (e instanceof WriteTargetRejectedError) return serverError(c, e);
    return c.json({ ...serverErrorPayload(c, e), ...cloned }, 500);
  } finally {
    if (lockedDest) cloneLocks.delete(lockedDest);
  }
});

api.post("/project/start", async (c) => {
  try {
    return c.json({ info: await startProject() });
  } catch (e) {
    return serverError(c, e);
  }
});

api.post("/project/stop", async (c) => {
  await stopProject();
  ensureStoresForCurrentRoot();
  return c.json({ info: getInfo() });
});

type EditRequestBody = {
  descriptor: DomDescriptor;
  instruction: string;
  previousProposalId?: string;
  model?: string;
  expectedRoot?: unknown;
};

// 編集生成(Anthropic への課金・長時間ストリーム)の同時実行数の上限。
const MAX_CONCURRENT_GENERATIONS = 2;
const GENERATION_BUSY_MESSAGE =
  "編集の生成が混み合っています。進行中の生成が終わってからやり直してください";
let activeGenerations = 0;
function acquireGenerationSlot(): (() => void) | null {
  if (activeGenerations >= MAX_CONCURRENT_GENERATIONS) return null;
  activeGenerations++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeGenerations--;
  };
}

interface EditFlowHooks {
  signal?: AbortSignal;
  onResolving?: () => void;
  onGenerating?: (relFile: string) => void;
  onProgress?: (info: { chars: number; tail: string }) => void;
}

type EditFlowResponse = {
  status: 200 | 400 | 403 | 409 | 413;
  body: Record<string, unknown>;
};

async function runEditFlow(
  request: EditRequestBody,
  hooks: EditFlowHooks = {}
): Promise<EditFlowResponse> {
  const parsedExpectedRoot = parseExpectedRoot(request.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return { status: 400, body: { error: parsedExpectedRoot.error } };
  }
  ensureStoresForCurrentRoot();
  const root = getRoot();
  const mismatch = checkExpectedRoot(root, parsedExpectedRoot.expectedRoot);
  if (mismatch) {
    return { status: 409, body: { error: mismatch.error } };
  }
  if (!root)
    return { status: 400, body: { error: "プロジェクト未オープン" } };
  const epoch = projectEpoch;
  if (!hasKey())
    return {
      status: 400,
      body: { error: "ANTHROPIC_API_KEY 未設定。.env に設定してください。" },
    };

  if (request.model !== undefined && !isAllowedEditModel(request.model)) {
    return { status: 400, body: { error: "許可されていないモデルです" } };
  }
  const chosenModel = request.model || env.editModel;

  const { descriptor: rawDescriptor, previousProposalId } = request;
  const normalizedInstruction = normalizeInstruction(request.instruction);
  if (!normalizedInstruction.ok)
    return { status: 400, body: { error: normalizedInstruction.error } };
  const instruction = normalizedInstruction.instruction;
  const descErr = validateDescriptor(rawDescriptor);
  if (descErr) return { status: 400, body: { error: descErr } };
  const descriptor = remapBeforeSource(root, normalizeDescriptor(rawDescriptor));

  hooks.onResolving?.();
  const resolved = await resolveSource(root, descriptor, {
    signal: hooks.signal,
  });
  if (!resolved.file) {
    return {
      status: 200,
      body: {
        ok: false,
        error:
          "対象のソース箇所を特定できませんでした。要素のテキストやclass/idが手がかりに乏しい可能性があります。",
        confidence: "low",
        candidates: resolved.candidates,
      },
    };
  }
  if (!inRoot(root, resolved.file))
    return { status: 403, body: { error: "解決先がプロジェクト範囲外" } };
  if (isProtectedPath(root, resolved.file))
    return { status: 403, body: { error: PROTECTED_PATH_ERROR } };

  if (resolved.confidence === "low") {
    return {
      status: 200,
      body: {
        ok: false,
        error: "対象箇所を一意に特定できませんでした。候補を確認して選択してください。",
        confidence: "low",
        candidates: resolved.candidates,
      },
    };
  }

  const relFile = portableRelative(root, resolved.file);
  hooks.onGenerating?.(relFile);
  const result = await buildProposalForFile(
    root,
    resolved.file,
    resolved.line,
    descriptor,
    instruction,
    resolved.confidence,
    {
      onProgress: hooks.onProgress,
      previousProposalId,
      model: chosenModel,
      projectEpoch: epoch,
      signal: hooks.signal,
    }
  );

  if (!isCurrentProject(root, epoch)) {
    return {
      status: 409,
      body: { error: "プロジェクトが切り替わったため中断しました" },
    };
  }

  if (!result.ok && result.status === 413) {
    const { status: _status, ...rest } = result;
    return { status: 413, body: rest };
  }

  // 複数候補時は candidates を同梱 (low は生成前に選択必須として返却済み)
  const includeCandidates =
    Array.isArray(resolved.candidates) && resolved.candidates.length > 1;
  return {
    status: 200,
    body: includeCandidates
      ? { ...result, candidates: resolved.candidates }
      : result,
  };
}

api.post("/edit", async (c) => {
  const entryRoot = getRoot();
  let release: (() => void) | null = null;
  try {
    const request = await readJsonBody<EditRequestBody>(c);
    if (request instanceof Response) return request;
    const parsedExpectedRoot = parseExpectedRoot(request.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
    ensureStoresForCurrentRoot();
    const mismatch = checkExpectedRoot(
      getRoot(),
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json({ error: mismatch.error }, 409);
    release = acquireGenerationSlot();
    if (!release) return c.json({ error: GENERATION_BUSY_MESSAGE }, 429);
    const result = await runEditFlow(request, { signal: c.req.raw.signal });
    return c.json(result.body, result.status);
  } catch (e) {
    return serverError(c, e);
  } finally {
    release?.();
  }
});

api.post("/edit/stream", async (c) => {
  const entryRoot = getRoot();
  // body の不正・過大や expectedRoot 不一致はストリーム開始前に通常の JSON エラー (400/409/413) で返す
  const request = await readJsonBody<EditRequestBody>(c);
  if (request instanceof Response) return request;
  const parsedExpectedRoot = parseExpectedRoot(request.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return c.json({ error: parsedExpectedRoot.error }, 400);
  }
  ensureStoresForCurrentRoot();
  const mismatch = checkExpectedRoot(
    getRoot(),
    parsedExpectedRoot.expectedRoot,
    entryRoot
  );
  if (mismatch) return c.json({ error: mismatch.error }, 409);
  const release = acquireGenerationSlot();
  if (!release) return c.json({ error: GENERATION_BUSY_MESSAGE }, 429);
  return streamSSE(c, async (stream) => {
    let writes = Promise.resolve();
    const send = (event: Record<string, unknown>): void => {
      writes = writes
        .then(() => stream.writeSSE({ data: JSON.stringify(event) }))
        .catch(() => {});
    };
    // クライアント切断で生成(Anthropic ストリーム)を止める。
    const abort = new AbortController();
    const rawSignal = c.req.raw.signal;
    if (rawSignal.aborted) abort.abort();
    else rawSignal.addEventListener("abort", () => abort.abort(), { once: true });
    stream.onAbort(() => abort.abort());

    try {
      const result = await runEditFlow(request, {
        signal: abort.signal,
        onResolving: () => send({ type: "stage", stage: "resolving" }),
        onGenerating: (file) =>
          send({ type: "stage", stage: "generating", file }),
        onProgress: ({ chars, tail }) =>
          send({ type: "progress", chars, tail }),
      });
      send({
        type: "result",
        ...(result.status === 200 ? result.body : { ok: false, ...result.body }),
      });
    } catch (e) {
      send({ type: "result", ok: false, ...serverErrorPayload(c, e) });
    } finally {
      release();
    }
    await writes;
  });
});

/**
 * 指定ファイルに対する編集提案を生成し、メモリストアに保存して
 * 提案レスポンス({ok, proposalId, file, relFile, line, confidence, diff})を返す。
 * ファイルへの書き込みは行わない。
 */
async function buildProposalForFile(
  root: string,
  file: string,
  line: number | undefined,
  descriptor: DomDescriptor,
  instruction: string,
  confidence: Confidence,
  options: {
    onProgress?: (info: { chars: number; tail: string }) => void;
    previousProposalId?: string;
    model?: string;
    projectEpoch?: number;
    signal?: AbortSignal;
  } = {}
): Promise<
  | {
      ok: true;
      proposalId: string;
      file: string;
      relFile: string;
      line?: number;
      confidence: Confidence;
      diff: string;
      summary: string;
    }
  | {
      ok: false;
      status?: 413;
      file: string;
      relFile: string;
      line?: number;
      confidence: Confidence;
      error: string;
    }
> {
  const relFile = portableRelative(root, file);
  const originalBytes = await readFile(file);
  const decoded = decodeEditableUtf8(originalBytes);
  if (!decoded.ok) {
    return {
      ok: false,
      file,
      relFile,
      line,
      confidence,
      error: decoded.error,
    };
  }
  const original = decoded.text;
  pruneProposals();
  const hasPreviousProposalId = options.previousProposalId !== undefined;
  const previous = hasPreviousProposalId
    ? proposalStore.get(options.previousProposalId!)
    : undefined;
  if (
    hasPreviousProposalId &&
    (!previous || resolve(previous.file) !== resolve(file))
  ) {
    return {
      ok: false,
      file,
      relFile,
      line,
      confidence,
      error:
        "追い込み元の提案が見つかりませんでした（期限切れの可能性）。もう一度通常の指示からやり直してください。",
    };
  }
  const isRefinement = Boolean(
    previous &&
      resolve(previous.file) === resolve(file) &&
      originalBytes.equals(previous.originalBytes)
  );
  const promptContent = previous && isRefinement ? previous.proposed : original;
  const prompt = buildEditPrompt(
    relFile,
    promptContent,
    descriptor,
    line,
    instruction,
    isRefinement
  );
  let raw: string;
  try {
    const chosenModel = options.model || env.editModel;
    raw = await streamComplete(
      prompt,
      {
        maxTokens: 64000,
        model: chosenModel,
        adaptive: supportsAdaptiveThinking(chosenModel),
        signal: options.signal,
      },
      options.onProgress
    );
  } catch (e) {
    if (e instanceof TruncatedError) {
      return {
        ok: false,
        file,
        relFile,
        line,
        confidence,
        error:
          "ファイルが大きすぎて完全な編集を生成できませんでした。ファイルを分割するか対象箇所を絞ってください。",
      };
    }
    throw e;
  }
  const edited = restoreTrailingNewline(
    original,
    restoreDominantCrLf(original, withBom(stripCodeFence(raw), false))
  );

  if (!edited || edited === original) {
    return {
      ok: false,
      file,
      relFile,
      line,
      confidence,
      error: "変更が生成されませんでした。指示をより具体的にしてください。",
    };
  }

  const diff = createUnifiedDiff(original, edited, relFile);
  const proposalId = randomUUID();
  if (
    options.projectEpoch !== undefined &&
    !isCurrentProject(root, options.projectEpoch)
  ) {
    return {
      ok: false,
      file,
      relFile,
      line,
      confidence,
      error: "プロジェクトが切り替わったため中断しました",
    };
  }
  pruneProposals();
  const entry: ProposalEntry = {
    file,
    originalBytes,
    original,
    proposed: edited,
    relFile,
    line,
    confidence,
    instruction,
    createdAt: Date.now(),
    hadBom: decoded.hadBom,
  };
  if (nonEvictableBytesForProposal() + proposalBytes(entry) > __limits.storeMaxBytes) {
    return {
      ok: false,
      status: 413,
      file,
      relFile,
      line,
      confidence,
      error:
        "生成された提案のサイズがストア上限を超えているため保存できませんでした。対象ファイルを小さくするか変更範囲を絞ってください。",
    };
  }
  proposalStore.set(proposalId, entry);
  pruneProposals();
  enforceStoreByteLimit(proposalId, true);

  return {
    ok: true,
    proposalId,
    file,
    relFile,
    line,
    confidence,
    diff,
    summary: `${relFile} の提案を生成しました。`,
  };
}

/** 候補選択時: 指定ファイルで提案を作る。 */
api.post("/edit/candidate", async (c) => {
  const entryRoot = getRoot();
  const body = await readJsonBody<{
    file: string;
    line?: number;
    descriptor?: DomDescriptor;
    instruction: string;
    model?: string;
    expectedRoot?: unknown;
  }>(c);
  if (body instanceof Response) return body;
  const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return c.json({ error: parsedExpectedRoot.error }, 400);
  }
  ensureStoresForCurrentRoot();
  const root = getRoot();
  const mismatch = checkExpectedRoot(
    root,
    parsedExpectedRoot.expectedRoot,
    entryRoot
  );
  if (mismatch) return c.json({ error: mismatch.error }, 409);
  if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
  const { file, line, descriptor: rawDescriptor, model } = body;
  if (typeof file !== "string" || !file)
    return c.json({ error: "file が必要です" }, 400);
  if (
    model !== undefined &&
    (typeof model !== "string" || !isAllowedEditModel(model))
  )
    return c.json({ error: "許可されていないモデルです" }, 400);
  const normalizedInstruction = normalizeInstruction(body.instruction);
  if (!normalizedInstruction.ok)
    return c.json({ error: normalizedInstruction.error }, 400);
  const instruction = normalizedInstruction.instruction;
  if (line !== undefined && (!Number.isInteger(line) || line < 1)) {
    return c.json({ error: "line は1以上の整数である必要があります" }, 400);
  }
  if (rawDescriptor !== undefined) {
    const descErr = validateDescriptor(rawDescriptor);
    if (descErr) return c.json({ error: descErr }, 400);
  }
  if (!inRoot(root, file))
    return c.json({ error: "範囲外のパス" }, 403);
  if (isProtectedPath(root, file))
    return c.json({ error: PROTECTED_PATH_ERROR }, 403);

  const abs = resolve(file);
  if (!existsSync(abs))
    return c.json({ error: `ファイルが存在しません: ${file}` }, 404);

  if (!hasKey())
    return c.json(
      { error: "ANTHROPIC_API_KEY 未設定。.env に設定してください。" },
      400
    );

  const desc: DomDescriptor = rawDescriptor
    ? normalizeDescriptor(rawDescriptor)
    : { tag: "", classes: [], attrs: {}, domPath: "" };

  const epoch = projectEpoch;
  const release = acquireGenerationSlot();
  if (!release) return c.json({ error: GENERATION_BUSY_MESSAGE }, 429);
  try {
    const result = await buildProposalForFile(
      root,
      abs,
      line,
      desc,
      instruction,
      "medium",
      { projectEpoch: epoch, model, signal: c.req.raw.signal }
    );
    if (!result.ok && result.status === 413) {
      const { status: _status, ...rest } = result;
      return c.json(rest, 413);
    }
    return c.json(result);
  } catch (e) {
    return serverError(c, e);
  } finally {
    release();
  }
});

/** 提案を適用: ここで初めてファイルを書き、直前内容を undo スタックへ。 */
api.post("/edit/apply", async (c) => {
  const entryRoot = getRoot();
  const body = await readJsonBody<{ proposalId: string; expectedRoot?: unknown }>(c);
  if (body instanceof Response) return body;
  const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return c.json({ error: parsedExpectedRoot.error }, 400);
  }
  const { proposalId } = body;
  if (!proposalId)
    return c.json({ error: "proposalId が必要です" }, 400);

  const switching = rejectDuringSwitch(c);
  if (switching) return switching;
  return withHistoryLock(async () => {
    ensureStoresForCurrentRoot();
    const root = getRoot();
    const mismatch = checkExpectedRoot(
      root,
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json({ error: mismatch.error }, 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    const epoch = projectEpoch;
    pruneProposals();

    const p = proposalStore.get(proposalId);
    if (!p)
      return c.json(
        { error: "提案が見つかりません (期限切れまたは未存在)。" },
        404
      );
    if (!inRoot(root, p.file))
      return c.json({ error: "解決先がプロジェクト範囲外" }, 403);
    if (isProtectedPath(root, p.file))
      return c.json({ error: PROTECTED_PATH_ERROR }, 403);
    if (inFlight.has(proposalId))
      return c.json({ error: "この提案は現在処理中です。" }, 409);
    inFlight.add(proposalId);

    try {
      return await withFileLock(p.file, async () => {
        const beforeBytes = await readFile(p.file);
        if (Buffer.compare(beforeBytes, p.originalBytes) !== 0) {
          return c.json(
            { error: "ファイルが変更されています。再提案してください。" },
            409
          );
        }
        if (!isCurrentProject(root, epoch)) {
          return c.json(
            { error: "プロジェクトが切り替わったため中断しました" },
            409
          );
        }
        const before = beforeBytes.toString("utf8");
        const appliedContent = withBom(p.proposed, p.hadBom);
        await atomicWrite(p.file, appliedContent, root);
        if (!isCurrentProject(root, epoch)) {
          return c.json(
            { error: "プロジェクトが切り替わったため中断しました" },
            409
          );
        }
        // 同期区間内なので順序は挙動に影響しない。バイト上限判定で適用済み提案・破棄予定の redo を計上しない。
        proposalStore.delete(proposalId);
        redoStack.splice(0);
        pushUndo({
          file: p.file,
          relFile: p.relFile,
          previousContent: before,
          appliedContent,
          proposalId,
        });
        pushHistory({
          id: randomUUID(),
          relFile: p.relFile,
          summary: `${p.relFile} を適用しました。`,
          instruction: p.instruction,
          appliedAt: new Date().toISOString(),
          kind: "apply",
        });
        return c.json({
          ok: true,
          file: p.file,
          relFile: p.relFile,
          line: p.line,
          summary: `${p.relFile} を適用しました。`,
          undoDepth: undoStack.length,
        });
      });
    } catch (e) {
      return serverError(c, e, p.relFile);
    } finally {
      inFlight.delete(proposalId);
    }
  });
});

/** 提案を破棄。 */
api.post("/edit/reject", async (c) => {
  const entryRoot = getRoot();
  ensureStoresForCurrentRoot();
  const body = await readJsonBody<{ proposalId: string; expectedRoot?: unknown }>(c);
  if (body instanceof Response) return body;
  const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return c.json({ error: parsedExpectedRoot.error }, 400);
  }
  const { proposalId } = body;
  if (!proposalId)
    return c.json({ error: "proposalId が必要です" }, 400);
  const mismatch = checkExpectedRoot(
    getRoot(),
    parsedExpectedRoot.expectedRoot,
    entryRoot
  );
  if (mismatch) return c.json({ error: mismatch.error }, 409);
  if (inFlight.has(proposalId))
    return c.json({ error: "この提案は現在処理中です。" }, 409);
  pruneProposals();
  if (!proposalStore.delete(proposalId))
    return c.json({ error: "提案が見つかりません。" }, 404);
  return c.json({ ok: true });
});

/** 最後の適用を取り消す。 */
api.post("/edit/undo", async (c) => {
  const entryRoot = getRoot();
  const body = await readOptionalJsonBody<{ expectedRoot?: unknown }>(c);
  if (body instanceof Response) return body;
  const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return c.json({ error: parsedExpectedRoot.error }, 400);
  }
  const switching = rejectDuringSwitch(c);
  if (switching) return switching;
  return withHistoryLock(async () => {
    ensureStoresForCurrentRoot();
    const root = getRoot();
    const mismatch = checkExpectedRoot(
      root,
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json({ error: mismatch.error }, 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    const epoch = projectEpoch;
    const entry = undoStack.at(-1);
    if (!entry)
      return c.json({ error: "元に戻せる適用がありません。" }, 404);
    if (inFlight.has(entry.proposalId))
      return c.json({ error: "この提案は現在処理中です。" }, 409);
    if (!inRoot(root, entry.file))
      return c.json({ error: "対象がプロジェクト範囲外" }, 403);
    if (isProtectedPath(root, entry.file))
      return c.json({ error: PROTECTED_PATH_ERROR }, 403);
    inFlight.add(entry.proposalId);
    try {
      return await withFileLock(entry.file, async () => {
        const currentBytes = await readFile(entry.file);
        if (
          Buffer.compare(
            currentBytes,
            Buffer.from(entry.appliedContent, "utf8")
          ) !== 0
        ) {
          return c.json(
            { error: "適用後にファイルが変更されているため取り消せません。" },
            409
          );
        }
        if (!isCurrentProject(root, epoch)) {
          return c.json(
            { error: "プロジェクトが切り替わったため中断しました" },
            409
          );
        }
        await atomicWrite(entry.file, entry.previousContent, root);
        if (!isCurrentProject(root, epoch)) {
          return c.json(
            { error: "プロジェクトが切り替わったため中断しました" },
            409
          );
        }
        undoStack.pop();
        pushRedo(entry);
        pushHistory({
          id: randomUUID(),
          relFile: entry.relFile,
          appliedAt: new Date().toISOString(),
          kind: "undo",
        });
        return c.json({
          ok: true,
          file: entry.file,
          relFile: entry.relFile,
          summary: `${entry.relFile} の適用を取り消しました。`,
          undoDepth: undoStack.length,
          redoDepth: redoStack.length,
        });
      });
    } catch (e) {
      return serverError(c, e, entry.relFile);
    } finally {
      inFlight.delete(entry.proposalId);
    }
  });
});

/** 最後に取り消した適用をやり直す。 */
api.post("/edit/redo", async (c) => {
  const entryRoot = getRoot();
  const body = await readOptionalJsonBody<{ expectedRoot?: unknown }>(c);
  if (body instanceof Response) return body;
  const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return c.json({ error: parsedExpectedRoot.error }, 400);
  }
  const switching = rejectDuringSwitch(c);
  if (switching) return switching;
  return withHistoryLock(async () => {
    ensureStoresForCurrentRoot();
    const root = getRoot();
    const mismatch = checkExpectedRoot(
      root,
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json({ error: mismatch.error }, 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    const epoch = projectEpoch;
    const entry = redoStack.at(-1);
    if (!entry)
      return c.json({ error: "やり直せる取り消しがありません。" }, 404);
    if (inFlight.has(entry.proposalId))
      return c.json({ error: "この提案は現在処理中です。" }, 409);
    if (!inRoot(root, entry.file))
      return c.json({ error: "対象がプロジェクト範囲外" }, 403);
    if (isProtectedPath(root, entry.file))
      return c.json({ error: PROTECTED_PATH_ERROR }, 403);
    inFlight.add(entry.proposalId);
    try {
      return await withFileLock(entry.file, async () => {
        const currentBytes = await readFile(entry.file);
        if (
          Buffer.compare(
            currentBytes,
            Buffer.from(entry.previousContent, "utf8")
          ) !== 0
        ) {
          return c.json(
            { error: "取り消し後にファイルが変更されているためやり直せません。" },
            409
          );
        }
        if (!isCurrentProject(root, epoch)) {
          return c.json(
            { error: "プロジェクトが切り替わったため中断しました" },
            409
          );
        }
        await atomicWrite(entry.file, entry.appliedContent, root);
        if (!isCurrentProject(root, epoch)) {
          return c.json(
            { error: "プロジェクトが切り替わったため中断しました" },
            409
          );
        }
        redoStack.pop();
        pushUndo(entry);
        pushHistory({
          id: randomUUID(),
          relFile: entry.relFile,
          appliedAt: new Date().toISOString(),
          kind: "redo",
        });
        return c.json({
          ok: true,
          file: entry.file,
          relFile: entry.relFile,
          summary: `${entry.relFile} をやり直しました。`,
          undoDepth: undoStack.length,
          redoDepth: redoStack.length,
        });
      });
    } catch (e) {
      return serverError(c, e, entry.relFile);
    } finally {
      inFlight.delete(entry.proposalId);
    }
  });
});

/** 編集履歴を新しい順で返す。 */
api.get("/edit/history", (c) => {
  ensureStoresForCurrentRoot();
  return c.json({ history: [...historyLog].reverse() });
});

function codeFenceFor(content: string): string {
  let maxRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function buildEditPrompt(
  relFile: string,
  content: string,
  d: DomDescriptor,
  line: number | undefined,
  instruction: string,
  isRefinement = false
): string {
  const fence = codeFenceFor(content);
  const fenceNote =
    fence.length > 3
      ? `\n- ソース内にバッククォート列が含まれるため、出力のコードブロックも ${fence} で囲む。`
      : "";
  return `あなたは熟練のフロントエンド開発者です。ユーザーが画面上の要素を選び、自然言語で変更を指示しました。
対象ファイルを編集し、**ファイル全体を1つのコードブロックで** 返してください。説明文は不要です。

# 対象ファイル: ${relFile}
${line ? `# 対象付近の行: ${line}` : ""}
# 選択された要素
- tag: ${d.tag}
- id: ${d.id || "(なし)"}
- classes: ${d.classes.join(" ") || "(なし)"}
- text: ${d.textSnippet || "(なし)"}

# ユーザーの指示
${instruction}

# 制約
- 指示に関係する最小限の変更に留め、それ以外の挙動・整形を変えない。
- 既存のコードスタイル/インデント/フレームワーク作法に合わせる。
- ファイル全体を完全な形で返す(省略やプレースホルダ禁止)。${fenceNote}

# ${
    isRefinement
      ? "現在の作業版（ユーザーの前回の指示を反映済み）"
      : "現在のファイル内容"
  }
${fence}
${content}
${fence}`;
}

// --- git (MVP minimal) ---
// root が親リポジトリのサブディレクトリの場合は、status・add・ステージ判定・commit をすべて
// pathspec `-- .`(cwd=root)でプロジェクト内に限る。root がリポジトリ直下なら pathspec は
// 付けない(pathspec 付きの commit はマージの完了コミットを作れないため)。
async function gitPathspec(root: string): Promise<readonly string[]> {
  const { stdout } = await pExecFile("git", ["rev-parse", "--show-prefix"], {
    cwd: root,
    env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
    timeout: GIT_OPERATION_TIMEOUT_MS,
    windowsHide: true,
  });
  return stdout.trim() === "" ? [] : ["--", "."];
}

// マージ・cherry-pick・revert・rebase の途中であることを示す git ディレクトリ内の名前。
const GIT_IN_PROGRESS_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
];

async function gitOperationInProgress(
  root: string,
  markers: readonly string[] = GIT_IN_PROGRESS_MARKERS
): Promise<boolean> {
  const { stdout } = await pExecFile(
    "git",
    ["rev-parse", ...markers.flatMap((name) => ["--git-path", name])],
    {
      cwd: root,
      env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
      timeout: GIT_OPERATION_TIMEOUT_MS,
      windowsHide: true,
    }
  );
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .some((p) => existsSync(resolve(root, p)));
}
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export function decodeGitStatusLine(buf: Buffer): string {
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    let out = "";
    for (const byte of buf) {
      if (byte < 0x20 || byte >= 0x7f) {
        out += `\\${byte.toString(8).padStart(3, "0")}`;
      } else {
        out += String.fromCharCode(byte);
      }
    }
    return out;
  }
}

function parseGitStatusLines(stdout: Buffer): string[] {
  const changes: string[] = [];
  let start = 0;
  for (let i = 0; i <= stdout.length; i++) {
    if (i < stdout.length && stdout[i] !== 0x0a) continue;
    let end = i;
    if (end > start && stdout[end - 1] === 0x0d) end--;
    if (end > start) {
      changes.push(decodeGitStatusLine(stdout.subarray(start, end)));
    }
    start = i + 1;
  }
  return changes;
}

api.get("/git/status", async (c) => {
  const root = getRoot();
  if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
  try {
    const pathspec = await gitPathspec(root);
    const { stdout } = await pExecFile(
      "git",
      ["-c", "core.quotepath=false", "status", "--porcelain", ...pathspec],
      {
        cwd: root,
        env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
        timeout: GIT_OPERATION_TIMEOUT_MS,
        windowsHide: true,
        encoding: "buffer",
      }
    );
    return c.json({ changes: parseGitStatusLines(stdout) });
  } catch (e) {
    return serverError(c, e);
  }
});

api.post("/git/commit", async (c) => {
  const entryRoot = getRoot();
  const body = await readJsonBody<{ message: string; expectedRoot?: unknown }>(c);
  if (body instanceof Response) return body;
  const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
  if (!parsedExpectedRoot.ok) {
    return c.json({ error: parsedExpectedRoot.error }, 400);
  }
  const { message } = body;
  const commitMessage = normalizeCommitMessage(message);
  if (!commitMessage.ok) return c.json({ error: commitMessage.error }, 400);

  const switching = rejectDuringSwitch(c);
  if (switching) return switching;
  return withHistoryLock(async () => {
    ensureStoresForCurrentRoot();
    const root = getRoot();
    const mismatch = checkExpectedRoot(
      root,
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json({ error: mismatch.error }, 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    try {
      const pathspec = await gitPathspec(root);
      // サブディレクトリから pathspec 付きでコミットするとマージ等を完了できず、範囲外の
      // 解決結果も扱えないため、git add の前に止める(副作用なし)。
      if (pathspec.length > 0 && (await gitOperationInProgress(root))) {
        return c.json(
          {
            error:
              "親リポジトリでマージ(または cherry-pick・revert・rebase)が進行中のため、サブディレクトリからはコミットできません。リポジトリ直下で完了してください。",
          },
          409
        );
      }
      await pExecFile("git", ["add", "-A", ...pathspec], {
        cwd: root,
        env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
        timeout: GIT_OPERATION_TIMEOUT_MS,
        windowsHide: true,
      });
      if (!(await hasStagedGitChanges(root, pathspec))) {
        // マージ結果が HEAD と同じ場合も、リポジトリ直下ならマージを完了できる。
        const isRootMerge =
          pathspec.length === 0 && (await gitOperationInProgress(root, ["MERGE_HEAD"]));
        if (!isRootMerge) return c.json({ error: "コミットする変更がありません" }, 409);
      }
      await pExecFile(
        "git",
        ["commit", "--no-gpg-sign", "-m", commitMessage.message, ...pathspec],
        {
          cwd: root,
          env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
          timeout: GIT_OPERATION_TIMEOUT_MS,
          windowsHide: true,
        }
      );
      return c.json({ ok: true });
    } catch (e) {
      return serverError(c, e);
    }
  });
});

// =========================================================================
// ストリーム型プレビュー API (CDP / Flutter VM Service / Android ADB)
// =========================================================================

api.get("/preview/stream/status", (c) => {
  return c.json(getStreamStatus());
});

api.post("/preview/stream/connect", async (c) => {
  const body = await readJsonBody<{
    kind?: unknown;
    endpoint?: unknown;
    serial?: unknown;
  }>(c);
  if (body instanceof Response) return body;

  const kind = typeof body.kind === "string" ? body.kind : "";
  try {
    if (kind === "cdp") {
      const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
      if (!endpoint) {
        return c.json({ error: "CDP エンドポイント URL (例: http://127.0.0.1:9222) を指定してください。" }, 400);
      }
      const status = await connectStreamAdapter(new CdpPreviewAdapter({ endpoint }));
      return c.json({ ok: true, status });
    }
    if (kind === "flutter") {
      const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
      if (!endpoint) {
        return c.json({ error: "Flutter VM Service URL (例: http://127.0.0.1:54321/.../) を指定してください。" }, 400);
      }
      const status = await connectStreamAdapter(new FlutterVmServiceAdapter({ endpoint }));
      return c.json({ ok: true, status });
    }
    if (kind === "android") {
      const serial = typeof body.serial === "string" ? body.serial.trim() : undefined;
      const status = await connectStreamAdapter(new AndroidAdbAdapter({ serial }));
      return c.json({ ok: true, status });
    }
    return c.json(
      { error: "未対応のアダプタ種別です。cdp / flutter / android のいずれかを指定してください。" },
      400
    );
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : String(e) },
      400
    );
  }
});

api.post("/preview/stream/disconnect", async (c) => {
  await disconnectStreamAdapter();
  return c.json({ ok: true, status: getStreamStatus() });
});

api.get("/preview/stream/frame", async (c) => {
  try {
    const frame = await captureStreamFrame();
    return c.json({ ok: true, frame });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : String(e) },
      400
    );
  }
});

api.post("/preview/stream/hit-test", async (c) => {
  const body = await readJsonBody<{ x?: unknown; y?: unknown }>(c);
  if (body instanceof Response) return body;
  if (
    typeof body.x !== "number" ||
    typeof body.y !== "number" ||
    !Number.isFinite(body.x) ||
    !Number.isFinite(body.y) ||
    body.x < 0 ||
    body.y < 0
  ) {
    return c.json({ error: "x, y は 0 以上の有限数値で指定してください。" }, 400);
  }
  try {
    const descriptor = await hitTestStream(body.x, body.y);
    return c.json({ ok: true, descriptor });
  } catch (e) {
    return c.json(
      { error: e instanceof Error ? e.message : String(e) },
      400
    );
  }
});
