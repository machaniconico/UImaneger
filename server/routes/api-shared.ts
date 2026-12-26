import { createUnifiedDiff } from "../lib/diff.ts";
import { clearCheckpoints, shiftCheckpoints } from "../lib/edit/checkpoint-store.ts";
import type { SentContext } from "../lib/edit/context-collector.ts";
import { DIFF_LIMIT, appendHistory, type HistoryRecord } from "../lib/edit/history-store.ts";
import { withBom } from "../lib/edit/text-format.ts";
import { env } from "../lib/env.ts";
import { IMAGE_MAX_BYTES_TOTAL } from "../lib/image-attachments.ts";
import { LlmProviderError } from "../lib/llm-provider.ts";
import { redactSecrets } from "../lib/llm-settings.ts";
import {
  PROTECTED_PATH_ERROR,
  isInsideRoot,
  isProtectedPath,
  realpathOrNearest,
} from "../lib/path-policy.ts";
import { isFdInsideRoot } from "../lib/project-probe.ts";
import { getRoot, openAndStart } from "../lib/state.ts";
import type { EditErrorCode, GenerationUsage, OutputValidationResult } from "../lib/types.ts";
import { sliceUtf8Bytes } from "../lib/utf8.ts";
import { MAX_EDIT_FILE_BYTES, __limits } from "./api-limits.ts";
import { NOT_REGULAR_FILE_ERROR } from "./git-helpers.ts";
import type { Context } from "hono";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, readlinkSync, realpathSync } from "node:fs";
import { chmod, lstat, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type ApiAppEnv = {
  Variables: {
    resolvedBindHost?: string;
  };
};

// --- diff提案フロー の メモリストア (プロセス内) ---
export type Confidence = "high" | "medium" | "low";

/** 複数ファイル提案の 1 ファイル分。 */
export interface ProposalFile {
  file: string;
  relFile: string;
  /** 提案生成時(読み取り時)の実体パス。書き込み時に現在の実体と一致しなければ拒否する。 */
  realFile: string;
  originalBytes: Buffer;
  original: string;
  proposed: string;
  hadBom: boolean;
}

export interface ProposalEntry {
  sentContext?: SentContext;
  expectedRoot: string;
  validation: OutputValidationResult;
  usage?: GenerationUsage;
  /** 複数ファイル提案では先頭ファイル(代表)。単一ファイル提案ではその対象。 */
  file: string;
  /** 提案生成時(読み取り時)の実体パス。書き込み時に現在の実体と一致しなければ拒否する。 */
  realFile: string;
  originalBytes: Buffer;
  original: string;
  proposed: string;
  relFile: string;
  line?: number;
  confidence: Confidence;
  instruction: string;
  createdAt: number;
  hadBom: boolean;
  /** 複数ファイル提案のときだけ設定する(全ファイル。先頭が上の代表フィールドと一致)。 */
  files?: ProposalFile[];
}

/** 複数ファイル Undo エントリの 1 ファイル分。 */
interface UndoFile {
  file: string;
  relFile: string;
  /** 提案生成時の実体パス(Undo/Redo でも別ファイルへの差し替えを拒否する) */
  realFile: string;
  previousContent: string;
  appliedContent: string;
}

export interface UndoEntry {
  file: string;
  relFile: string;
  /** 提案生成時の実体パス(Undo/Redo でも別ファイルへの差し替えを拒否する) */
  realFile: string;
  /** 適用直前のディスク内容 */
  previousContent: string;
  /** 適用後にディスク上へ書いた内容 */
  appliedContent: string;
  proposalId: string;
  /** 複数ファイル適用のときだけ設定する(全ファイル。先頭が上の代表フィールドと一致)。 */
  files?: UndoFile[];
}

interface HistoryEntry extends HistoryRecord {
  persisted?: boolean;
}

const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const PROPOSAL_MAX = 100;
const UNDO_MAX = 50;
export const JSON_BODY_MAX_BYTES = 2 * 1024 * 1024;
/**
 * 編集系(/edit, /edit/stream, /edit/candidate)が受け付ける body の読み取り上限。
 * 画像(デコード後合計 1.5 MiB = base64 で約 2 MiB)を含められるよう、通常の上限に画像分を足す。
 * 画像を除いた部分は引き続き JSON_BODY_MAX_BYTES で制限する(readEditJsonBody)。
 */
export const EDIT_JSON_BODY_MAX_BYTES =
  JSON_BODY_MAX_BYTES + Math.ceil(IMAGE_MAX_BYTES_TOTAL / 3) * 4 + 4096;
const HISTORY_MAX = 100;
export const proposalStore = new Map<string, ProposalEntry>();
export const undoStack: UndoEntry[] = [];
export const redoStack: UndoEntry[] = [];
export const historyLog: HistoryEntry[] = [];

/** apply/undo 中の proposalId を保護するための処理中セット(同一 proposalId の並行二重書き込み防止)。 */
export const inFlight = new Set<string>();
/** apply/undo の read-compare-write を対象ファイル単位で直列化するキュー。 */
const fileLocks = new Map<string, Promise<void>>();
/** apply/undo/redo の履歴トランザクション全体を直列化するキュー。 */
let historyLock = Promise.resolve();
// テスト/検証用途にストアを公開 (本番はプロセス内メモリ)
export const __stores = {
  get proposalStore() { ensureStoresForCurrentRoot(); return proposalStore; },
  get undoStack() { ensureStoresForCurrentRoot(); return undoStack; },
  get redoStack() { ensureStoresForCurrentRoot(); return redoStack; },
  get inFlight() { ensureStoresForCurrentRoot(); return inFlight; },
  get historyLog() { ensureStoresForCurrentRoot(); return historyLog; },
};
let storesRoot: string | null = null;
export let projectEpoch = 0;
/** 履歴ロック待ち・実行中のプロジェクト切替の数 */
export let pendingSwitches = 0;

const sanitizeForLog = redactSecrets;

class RollbackIncompleteError extends Error {}

export function editFailure(code: EditErrorCode, error: string) {
  return { ok: false as const, code, error };
}

export function llmFailure(e: LlmProviderError) {
  // Phase 3c の HTTP 502 / LLM_* 契約も保持する。
  if (e.code === "RATE_LIMITED")
    return { ok: false, code: "LLM_RATE_LIMITED", editCode: e.code, error: e.message };
  return { error: e.message, code: "LLM_" + e.code };
}

export function serverErrorPayload(c: Context, e: unknown, relFile?: string) {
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
  const error = clientErrorMessage(e, relFile);
  if (e instanceof RollbackIncompleteError) return editFailure("ROLLBACK_INCOMPLETE", error);
  return { error };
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

export function serverError(c: Context, e: unknown, relFile?: string, code?: "INTERNAL") {
  if (e instanceof LlmProviderError) {
    return c.json(llmFailure(e), ["NO_KEY", "INVALID_MODEL", "IMAGE_UNSUPPORTED"].includes(e.code) ? 400 : 502);
  }
  if (code) {
    serverErrorPayload(c, e, relFile);
    return c.json({ code, error: "Git 操作に失敗しました。" }, 500);
  }
  if (e instanceof WriteTargetRejectedError) return c.json({ error: e.message }, 403);
  return c.json(serverErrorPayload(c, e, relFile), 500);
}

export async function readJsonBody<T extends Record<string, unknown>>(
  c: Context, limit?: number
): Promise<T | Response> {
  const raw = await readJsonText(c, limit);
  if (limit && raw instanceof Response && raw.status === 413)
    return c.json({ error: "設定データが大きすぎます。", code: "BODY_TOO_LARGE" }, 413);
  if (raw instanceof Response) return raw;
  try {
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "JSON body はオブジェクトである必要があります", ...(limit && { code: "INVALID_BODY" }) }, 400);
    }
    return body as T;
  } catch {
    return c.json({ error: "JSON body が不正です", ...(limit && { code: "INVALID_JSON" }) }, 400);
  }
}

/**
 * 編集系の body。画像(images[].data の base64 文字列)の分だけ通常より大きく読み取るが、
 * 画像を除いた部分は JSON_BODY_MAX_BYTES を超えたら 413 にする(画像が無ければ従来と同じ上限)。
 */
export async function readEditJsonBody<T extends Record<string, unknown>>(
  c: Context
): Promise<T | Response> {
  const raw = await readJsonText(c, EDIT_JSON_BODY_MAX_BYTES);
  if (raw instanceof Response) return raw;
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.json({ error: "JSON body が不正です" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "JSON body はオブジェクトである必要があります" }, 400);
  }
  let imageChars = 0;
  const images = (body as { images?: unknown }).images;
  if (Array.isArray(images)) {
    for (const image of images) {
      const data = (image as { data?: unknown } | null)?.data;
      if (typeof data === "string") imageChars += data.length;
    }
  }
  if (Buffer.byteLength(raw, "utf8") - imageChars > JSON_BODY_MAX_BYTES) {
    return jsonBodyTooLarge(c);
  }
  return body as T;
}

export async function readOptionalJsonBody<T extends Record<string, unknown>>(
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

function jsonBodyTooLarge(c: Context): Response {
  return c.json(
    { error: `JSON body が大きすぎます (${JSON_BODY_MAX_BYTES} bytes まで)` },
    413
  );
}

async function readJsonText(
  c: Context,
  maxBytes = JSON_BODY_MAX_BYTES
): Promise<string | Response> {
  const contentLength = c.req.header("content-length");
  if (contentLength !== undefined) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return c.json({ error: "Content-Length が不正です" }, 400);
    }
    if (parsed > maxBytes) return jsonBodyTooLarge(c);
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
      if (received > maxBytes) {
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

export function ensureStoresForCurrentRoot(): void {
  const root = getRoot();
  if (root === storesRoot) return;
  resetEditState();
}

export function resetEditState(): void {
  clearCheckpoints();
  proposalStore.clear();
  undoStack.splice(0);
  redoStack.splice(0);
  historyLog.splice(0);
  inFlight.clear();
  storesRoot = getRoot();
  projectEpoch++;
}

export function isCurrentProject(root: string, epoch: number): boolean {
  ensureStoresForCurrentRoot();
  return getRoot() === root && projectEpoch === epoch;
}

export async function withHistoryLock<T>(fn: () => Promise<T>): Promise<T> {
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
  return withFileLockByKey(realpathOrNearest(abs) ?? abs, fn);
}

/**
 * 確定済みの鍵(実体パス)でロックを取る。ここでは realpath を再解決しない
 * (複数ロックの取得中に symlink が差し替わっても、別の鍵に化けて自分自身を待たないため)。
 */
async function withFileLockByKey<T>(
  key: string,
  fn: () => Promise<T>
): Promise<T> {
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

export function isWithinPath(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** 書き込み先が検査後に保護パスやプロジェクト外へ変わった時に atomicWrite が投げる。 */
export class WriteTargetRejectedError extends Error {
  constructor() {
    super("書き込み先が検査後に変わったため中止しました");
    this.name = "WriteTargetRejectedError";
  }
}

/**
 * atomicWrite に expected を渡した時、一時ファイルを書き終えた rename 直前の再照合で
 * ディスクの内容が expected と違えば投げる(一時ファイルは消し、対象は上書きしない)。
 */
export class StaleWriteError extends Error {
  constructor(readonly state: "different" | "not-regular" | "retargeted") {
    super(
      state === "not-regular"
        ? NOT_REGULAR_FILE_ERROR
        : state === "retargeted"
          ? RETARGETED_FILE_ERROR
          : "書き込み中に対象ファイルが外部で変更されたため中止しました"
    );
    this.name = "StaleWriteError";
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
 * options.expected を渡すと、一時ファイルの作成・書込・mode 設定を終えた後、rename の直前に
 * ディスクの現在内容が expected と一致するか再照合し、違えば StaleWriteError で中止する
 * (一時ファイル書込中の外部編集を rename で上書きしない)。
 */
export async function atomicWrite(
  path: string,
  content: string | Uint8Array,
  root?: string,
  options: { expected?: Uint8Array; expectedTarget?: string } = {}
): Promise<void> {
  const abs = resolve(path);
  const target = realpathOrNearest(abs) ?? abs;
  // 提案時の実体と違う(同一内容の別ファイルへの symlink 差し替え等)なら書かない
  if (options.expectedTarget !== undefined && target !== options.expectedTarget) {
    throw new StaleWriteError("retargeted");
  }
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
    if (options.expected !== undefined) {
      const state = await compareWithDisk(target, options.expected);
      if (state !== "same") throw new StaleWriteError(state);
    }
    await rename(tmp, target);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

export class EditFileReadError extends Error {
  constructor(
    readonly kind: "not-regular" | "too-large" | "outside",
    message: string
  ) {
    super(message);
    this.name = "EditFileReadError";
  }
}

export const RETARGETED_FILE_ERROR =
  "対象ファイルの実体が提案時と変わっている(別ファイルへの symlink 差し替え等)ため処理できません。";

/** 実体パス(解決できなければ null = 不一致扱い)。 */
export function realFileOf(file: string): string | null {
  return realpathOrNearest(resolve(file));
}

/** 現在の実体パスが提案時に記録した実体パスと一致するか。 */
export function isSameRealFile(file: string, realFile: string): boolean {
  return realFileOf(file) === realFile;
}

/** StaleWriteError を 409 の文言へ。 */
export function staleWriteMessage(e: StaleWriteError, staleError: string): string {
  return e.state === "not-regular"
    ? NOT_REGULAR_FILE_ERROR
    : e.state === "retargeted"
      ? RETARGETED_FILE_ERROR
      : staleError;
}

/**
 * 通常ファイルだけを上限付きで読む。O_NONBLOCK で開いて fstat で通常ファイルと確認してから
 * 同じ fd で読むため、FIFO などに差し替えられていても待たずに EditFileReadError("not-regular") になる。
 * maxBytes を超える(読み取り中に伸びた場合も含む)なら読み切らず "too-large"。
 */
export async function readRegularFileBounded(
  file: string,
  maxBytes: number,
  root?: string
): Promise<Buffer> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  if (root === undefined) {
    handle = await open(file, flags);
  } else {
    // 検査済みのパスでも読む直前に symlink へ差し替えられうるので、実体を解決し直して
    // root 内・非保護を確かめ、その実体を O_NOFOLLOW で開く(末端の差し替えは ELOOP で失敗)。
    const outside = () =>
      new EditFileReadError("outside", "プロジェクト外または保護対象のファイルです");
    let target: string;
    try {
      target = realpathSync.native(resolve(file));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw e;
      throw outside();
    }
    if (!inRoot(root, target) || isProtectedPath(root, target)) throw outside();
    try {
      handle = await open(target, flags | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ELOOP") throw outside();
      throw e;
    }
    // O_NOFOLLOW がない環境では、open 後の末端が同じ通常ファイルか確認する。
    if (!fsConstants.O_NOFOLLOW) {
      try {
        const lst = await lstat(target, { bigint: true });
        const st = await handle.stat({ bigint: true });
        if (!lst.isFile() || lst.isSymbolicLink() || lst.dev !== st.dev || lst.ino !== st.ino) {
          throw outside();
        }
      } catch {
        await handle.close().catch(() => {});
        throw outside();
      }
    }
    // 開いた後にも実際に開いた物(/proc/self/fd)が root 内・非保護かを確かめる(Linux のみ)
    if (!isFdTargetAllowed(root, handle.fd)) {
      await handle.close().catch(() => {});
      throw outside();
    }
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new EditFileReadError("not-regular", "通常ファイルではありません");
    }
    const tooLarge = () =>
      new EditFileReadError("too-large", `ファイルが ${maxBytes} bytes を超えています`);
    if (st.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const room = maxBytes + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(256 * 1024, room));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge();
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Linux のみ: 開いた fd の実体(/proc/self/fd)が root 配下かつ保護パスでないか。
 * 取得できない時は false(安全側)。他 OS では検証手段が無いので true。
 */
function isFdTargetAllowed(root: string, fd: number): boolean {
  if (process.platform !== "linux") return true;
  if (!isFdInsideRoot(root, fd)) return false;
  try {
    return !isProtectedPath(root, readlinkSync(`/proc/self/fd/${fd}`));
  } catch {
    return false;
  }
}

/**
 * 編集対象ファイルの読み込み(MAX_EDIT_FILE_BYTES まで)。root を渡すと、検査後の symlink
 * 差し替え(TOCTOU)で root 外・保護パスの内容を読まないよう、開く直前と開いた後に実体を再検証する。
 */
export function readEditableFile(file: string, root?: string): Promise<Buffer> {
  return readRegularFileBounded(file, MAX_EDIT_FILE_BYTES, root);
}

export function editFileReadErrorMessage(rel: string, e: EditFileReadError): string {
  if (e.kind === "outside") {
    return `${rel} の解決先がプロジェクト外または保護対象に変わったため中断しました。`;
  }
  return e.kind === "too-large"
    ? `${rel} は大きすぎるため編集できません(${MAX_EDIT_FILE_BYTES / (1024 * 1024)} MiB まで)。`
    : `${rel} は通常ファイルではないため編集できません。`;
}

/**
 * ディスク上の現在内容が expected と一致するか。expected より大きいファイルは読まず不一致扱い。
 * FIFO などの非通常ファイルは待たずに "not-regular"(履歴ロックを保持したまま停止しない)。
 */
export async function compareWithDisk(
  file: string,
  expected: Uint8Array
): Promise<"same" | "different" | "not-regular"> {
  try {
    const current = await readRegularFileBounded(file, expected.byteLength);
    return Buffer.compare(current, expected) === 0 ? "same" : "different";
  } catch (e) {
    if (e instanceof EditFileReadError) {
      return e.kind === "too-large" ? "different" : "not-regular";
    }
    throw e;
  }
}

export function decodeEditableUtf8(buf: Buffer):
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

/** 期限切れ・過剰件数の提案を破棄(TTL 30分 / 上限 PROPOSAL_MAX)。 */
export function pruneProposals(): void {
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
export const proposalBytes = (e: ProposalEntry): number =>
  (e.files ?? [e]).reduce(
    (sum, f) =>
      sum +
      f.originalBytes.byteLength +
      utf8Bytes(f.original) +
      utf8Bytes(f.proposed),
    utf8Bytes(e.instruction)
  );
const undoEntryBytes = (e: UndoEntry): number =>
  (e.files ?? [e]).reduce(
    (sum, f) => sum + utf8Bytes(f.previousContent) + utf8Bytes(f.appliedContent),
    0
  );
const historyEntryBytes = (e: HistoryEntry): number =>
  utf8Bytes(e.diff) +
  utf8Bytes(e.summary) +
  utf8Bytes(e.instruction) +
  utf8Bytes(e.relFile) +
  (e.relFiles ?? []).reduce((sum, f) => sum + utf8Bytes(f), 0);

/** 提案追加時に退避できない領域（in-flight 提案 + undo + redo + history）の合計バイト。 */
export function nonEvictableBytesForProposal(): number {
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
export function enforceStoreByteLimit(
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
  // 大きなスナップショットを先に退避し、操作の一覧はできるだけ残す。
  for (const entry of historyLog) {
    if (!needsEvict()) break;
    historyTotal -= utf8Bytes(entry.diff);
    delete entry.diff;
  }
  // 表示用 historyLog は復元手段ではないため、redo/undo より先に退避する。
  while (needsEvict() && historyLog.length > 0) {
    historyTotal -= historyEntryBytes(historyLog.shift()!);
  }
  for (const stack of [redoStack, undoStack]) {
    while (needsEvict() && stack.length > 0) {
      const dropped = stack.shift()!;
      if (stack === undoStack) shiftCheckpoints(dropped.proposalId);
      historyTotal -= undoEntryBytes(dropped);
    }
  }
}

/** undo スタックへ積みつつ件数上限(UNDO_MAX)・合計バイト上限を維持。古いものから破棄。 */
export function pushUndo(entry: UndoEntry): void {
  undoStack.push(entry);
  while (undoStack.length > UNDO_MAX) shiftCheckpoints(undoStack.shift()!.proposalId);
  enforceStoreByteLimit();
}

/** redo スタックへ積みつつ件数上限(UNDO_MAX)・合計バイト上限を維持。古いものから破棄。 */
export function pushRedo(entry: UndoEntry): void {
  redoStack.push(entry);
  while (redoStack.length > UNDO_MAX) redoStack.shift();
  enforceStoreByteLimit();
}

/** 編集履歴へ記録しつつ件数上限(HISTORY_MAX)・合計バイト上限を維持。古いものから破棄。 */
export function pushHistory(root: string, change: UndoEntry, entry: HistoryEntry): void {
  let snapshot = "";
  for (const f of change.files ?? [change]) {
    const before = withBom(f.previousContent, false);
    const after = withBom(f.appliedContent, false);
    const diff = entry.kind === "undo"
      ? createUnifiedDiff(after, before, f.relFile)
      : createUnifiedDiff(before, after, f.relFile);
    const remaining = DIFF_LIMIT - Buffer.byteLength(snapshot);
    snapshot += sliceUtf8Bytes(diff, remaining);
    if (Buffer.byteLength(diff) >= remaining) break;
  }
  entry.diff = snapshot;
  appendHistory(root, entry);
  historyLog.push(entry);
  while (historyLog.length > HISTORY_MAX) historyLog.shift();
  enforceStoreByteLimit();
}

/**
 * root 配下かを realpath で判定(シンボリックリンク経由のトラバーサルを防止)。
 * ファイルが未存在の場合は親ディレクトリを realpath して判定する。
 */
export function inRoot(root: string, file: string): boolean {
  if (typeof root !== "string" || typeof file !== "string") return false;
  return isInsideRoot(root, file);
}

/**
 * ルート切替は apply/undo/redo と同じ履歴ロック内で行う。書き込み中に切り替わると
 * 旧プロジェクトのファイルだけ書き換わり、応答 409・履歴なしになるため、進行中の
 * 書き込みと履歴記録が終わるまで切替を待たせる。
 */
export async function switchProject(path: string, command: string | undefined) {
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
export function rejectDuringSwitch(c: Context): Response | null {
  if (pendingSwitches === 0) return null;
  return c.json({ code: "SWITCHING", error: "プロジェクトを切り替え中です。切替の完了後にやり直してください。" }, 409);
}

export const PROJECT_SWITCHED_ERROR = "プロジェクトが切り替わったため中断しました";

/**
 * 複数ファイルのロックを、確定済みの鍵(提案時の実体パス realFile)で取ってから fn を実行する。
 * 鍵は最初に一度だけ確定し、重複排除・昇順ソートしてから取る(取得順を揃えてデッドロックを防ぐ)。
 * 取得中に realpath を再解決しないので、途中で B が A への symlink に差し替わっても
 * A と同じ鍵を二重に取って自分自身を待つことは構造的に起きない(差し替えは書き込み前の照合で 409)。
 */
export async function withFileLocks<T>(
  realFiles: string[],
  fn: () => Promise<T>
): Promise<T> {
  const keys = [...new Set(realFiles)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const run = (i: number): Promise<T> =>
    i >= keys.length ? fn() : withFileLockByKey(keys[i], () => run(i + 1));
  return run(0);
}

export interface FileWrite {
  file: string;
  relFile: string;
  /** 提案時の実体パス。現在の実体と違えば何も書かない(別ファイルへの symlink 差し替え対策) */
  realFile: string;
  /** 書き込み前にディスクがこの内容と一致していなければ何も書かない(stale 検出) */
  expected: Buffer;
  next: string | Uint8Array;
  /** 途中で失敗したときに戻す内容 */
  revert: string | Uint8Array;
}

type TransactionResult =
  | { ok: true }
  | { ok: false; status: 403 | 409; error: string; code?: EditErrorCode };

/**
 * 複数ファイルの all-or-nothing 書き込み(呼び出し側で withFileLocks 済みであること)。
 * 先に全ファイルのパスポリシーと現在内容を照合し、1 つでも違えば何も書かず 409(403)。
 * 各ファイルの書き込み直前にも再照合し、先行ファイルの書き込み中に外部編集されていたら
 * そのファイルは上書きせず中止する。中止・失敗時は、現在の内容が自分の書いた内容と一致する
 * ファイルだけを元へ戻す(外部で変更されたファイルは触らない)。戻せなかったファイルは例外文に列挙する。
 */
export async function writeFilesTransaction(
  root: string,
  writes: FileWrite[],
  options: { staleError: string; isCurrent: () => boolean }
): Promise<TransactionResult> {
  // ロック待ちの間にパスが差し替わっていないか(範囲外・保護パスへの symlink 等)を全件先に確認する
  for (const w of writes) {
    if (!inRoot(root, w.file)) {
      return { ok: false, status: 403, error: "解決先がプロジェクト範囲外" };
    }
    if (isProtectedPath(root, w.file)) {
      return { ok: false, status: 403, error: PROTECTED_PATH_ERROR };
    }
  }
  for (const w of writes) {
    if (!isSameRealFile(w.file, w.realFile)) {
      return { ok: false, status: 409, code: "STALE_PROPOSAL", error: RETARGETED_FILE_ERROR };
    }
    const state = await compareWithDisk(w.file, w.expected);
    if (state === "not-regular") {
      return { ok: false, status: 409, code: "STALE_PROPOSAL", error: NOT_REGULAR_FILE_ERROR };
    }
    if (state === "different") {
      return { ok: false, status: 409, code: "STALE_PROPOSAL", error: options.staleError };
    }
  }
  if (!options.isCurrent()) {
    return { status: 409, ...editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR) };
  }
  const written: Array<{ write: FileWrite; after: Buffer }> = [];
  let failure:
    | { kind: "rejected"; error: string }
    | { kind: "threw"; error: unknown }
    | null = null;
  for (const w of writes) {
    try {
      // 先行ファイルの書き込み中に外部編集された場合に上書きしないよう、書く直前に再照合する
      if (!isSameRealFile(w.file, w.realFile)) {
        failure = { kind: "rejected", error: RETARGETED_FILE_ERROR };
        break;
      }
      const state = await compareWithDisk(w.file, w.expected);
      if (state !== "same") {
        failure = {
          kind: "rejected",
          error: state === "not-regular" ? NOT_REGULAR_FILE_ERROR : options.staleError,
        };
        break;
      }
      // 一時ファイルの書込を終えた rename 直前にも再照合する(書込中の外部編集を上書きしない)
      await atomicWrite(w.file, w.next, root, {
        expected: w.expected,
        expectedTarget: w.realFile,
      });
      written.push({
        write: w,
        after:
          typeof w.next === "string"
            ? Buffer.from(w.next, "utf8")
            : Buffer.from(w.next),
      });
    } catch (e) {
      failure =
        e instanceof StaleWriteError
          ? { kind: "rejected", error: staleWriteMessage(e, options.staleError) }
          : { kind: "threw", error: e };
      break;
    }
  }
  if (!failure) return { ok: true };

  const notReverted: string[] = [];
  for (const { write, after } of written.reverse()) {
    try {
      // 自分が書いた内容のままのときだけ戻す(その後の外部変更を壊さない)
      if ((await compareWithDisk(write.file, after)) !== "same") {
        notReverted.push(`${write.relFile}(外部で変更されたため未変更)`);
        continue;
      }
      // rename 直前にも自分が書いた内容のままか再照合する(一時ファイル書込中の外部編集を壊さない)
      await atomicWrite(write.file, write.revert, root, {
        expected: after,
        expectedTarget: write.realFile,
      });
    } catch (e) {
      notReverted.push(
        e instanceof StaleWriteError
          ? `${write.relFile}(外部で変更されたため未変更)`
          : write.relFile
      );
    }
  }
  if (notReverted.length > 0) {
    throw new RollbackIncompleteError(
      `書き込みに失敗し、次のファイルを元に戻せませんでした: ${notReverted.join(", ")}`,
      { cause: failure.error }
    );
  }
  if (failure.kind === "threw") throw failure.error;
  return { ok: false, status: 409, code: "STALE_PROPOSAL", error: failure.error };
}

/** 履歴・メッセージ用の表示名(複数ファイルは「先頭 ほかN件」)。 */
export function describeFiles(relFiles: string[]): string {
  return relFiles.length <= 1
    ? (relFiles[0] ?? "")
    : `${relFiles[0]} ほか${relFiles.length - 1}件`;
}
