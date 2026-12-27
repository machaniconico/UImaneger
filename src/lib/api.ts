import type { listAndroidEmulators } from "../../server/lib/adapters/android-adapter.ts";
import type { listIosSimulators } from "../../server/lib/adapters/ios-adapter.ts";

import type { CdpEmulationOptions, StreamInputAction, StreamStatus } from "../../server/lib/preview-adapter.ts";
export type { CdpEmulationOptions, StreamInputAction, StreamStatus };
import type {
  LlmProviderId, LlmSettingsView, LlmSettingsPatch, VerifyInput, VerifyResult,
  Candidate,
  GitEntry, GitDiff, GitResyncResult,
  DomDescriptor,
  EditCheckpoint,
  EditContextPreview,
  EditProposal,
  QuickEditOperation,
  EditRecipe,
  HistoryEntry,
  ImageAttachment,
  ProjectInfo,
  SubApp,
  StreamAdapterKind,
} from "./types.ts";
import { SERVER_UNREACHABLE_MESSAGE, isNetworkError } from "./network.ts";

export interface EmulatorList {
  android: Awaited<ReturnType<typeof listAndroidEmulators>>;
  ios: Awaited<ReturnType<typeof listIosSimulators>>;
}

export interface StreamConnectParams {
  kind: StreamAdapterKind;
  endpoint?: string;
  serial?: string;
  udid?: string;
}

/** ステータス取得のタイムアウト(超えたら接続不可として扱う) */
export const STATUS_TIMEOUT_MS = 10_000;
/** 編集ストリームが何も受信しない時間の上限 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000;

function abortError(): DOMException {
  return new DOMException("中止しました", "AbortError");
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** fetch の通信失敗を日本語の案内にする(中断・その他はそのまま)。 */
function translateFetchError(error: unknown): unknown {
  return isNetworkError(error) ? new Error(SERVER_UNREACHABLE_MESSAGE) : error;
}

/** ステータスコード別の日本語メッセージ。サーバが分かる日本語を返していればそれを優先する。 */
function httpErrorMessage(status: number, serverError: string): string {
  const english = new Set(["forbidden", "unsupported media type"]);
  if (serverError && !english.has(serverError.toLowerCase())) return serverError;
  if (status === 403)
    return "この操作は許可されていません（HTTP 403）。アクセス元のオリジンを確認してください";
  if (status === 413) return "送信内容が大きすぎます（HTTP 413）";
  if (status === 415) return "対応していない形式のリクエストです（HTTP 415）";
  if (status >= 500) return `サーバでエラーが発生しました（HTTP ${status}）`;
  return `リクエストに失敗しました（HTTP ${status}）`;
}

export class ApiError extends Error {
  readonly code?: string;
  readonly editCode?: string;
  readonly status: number;
  readonly statusText: string;
  readonly serverError: string;
  readonly bodyText: string;

  constructor(
    message: string,
    options: {
      status: number;
      statusText: string;
      code?: string;
      editCode?: string;
      serverError?: string;
      bodyText?: string;
    }
  ) {
    super(message);
    this.name = "ApiError";
    this.code = options.code;
    this.editCode = options.editCode;
    this.status = options.status;
    this.statusText = options.statusText;
    this.serverError = options.serverError ?? "";
    this.bodyText = options.bodyText ?? "";
  }
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** Response が HTTP エラーなら例外を投げ、成功なら JSON を返す。 */
async function parseJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let code: string | undefined;
    let editCode: string | undefined;
    let serverError = "";
    let bodyText = "";
    try {
      bodyText = await res.text();
      try {
        const j = JSON.parse(bodyText);
        if (typeof j?.code === "string") code = j.code;
        if (typeof j?.editCode === "string") editCode = j.editCode;
        serverError = j && typeof j.error === "string" ? j.error : "";
      } catch {
        // JSON でない、または error フィールドがない場合は status のみを表示する
      }
    } catch {
      // ボディ読み取り失敗は status のみを表示する
    }
    throw new ApiError(httpErrorMessage(res.status, serverError), {
      status: res.status,
      statusText: res.statusText,
      code, editCode, serverError,
      bodyText,
    });
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error(`サーバの応答を解析できませんでした（HTTP ${res.status}）`);
  }
}

/** GET。通信失敗だけ日本語の案内にする。timeoutMs 指定時は超過で「接続できません」扱い。 */
async function get<T>(url: string, timeoutMs?: number, init?: RequestInit): Promise<T> {
  const controller = timeoutMs ? new AbortController() : undefined;
  let timedOut = false;
  const timer = controller
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : undefined;
  try {
    const res = controller
      ? await fetch(url, { ...init, signal: controller.signal })
      : init ? await fetch(url, init) : await fetch(url);
    return await parseJson<T>(res);
  } catch (e) {
    if (timedOut) throw new Error(SERVER_UNREACHABLE_MESSAGE);
    throw translateFetchError(e);
  } finally {
    clearTimeout(timer);
  }
}

interface PostOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * POST。サーバ側で書き込みが完了し得る操作(apply / undo / redo / open / clone)は
 * 中止もタイムアウトも付けない(表示と実状態がずれるため)。
 * 書き込みを伴わない生成系だけ options で signal / timeoutMs を渡す。
 */
async function post<T>(
  url: string,
  body: unknown,
  options: PostOptions = {},
  method: "POST" | "PUT" | "DELETE" = "POST"
): Promise<T> {
  const { signal, timeoutMs } = options;
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
  if (!signal && !timeoutMs) {
    try {
      return await parseJson<T>(await fetch(url, init));
    } catch (e) {
      throw translateFetchError(e);
    }
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : undefined;
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return await parseJson<T>(res);
  } catch (e) {
    if (timedOut)
      throw new Error(
        `サーバの応答がありません（${(timeoutMs ?? 0) / 1000}秒でタイムアウトしました）`
      );
    if (signal?.aborted) throw abortError();
    throw translateFetchError(e);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function put<T>(url: string, body: unknown) {
  return post<T>(url, body, {}, "PUT");
}

export interface CloneResp {
  info?: ProjectInfo;
  error?: string;
  warning?: string;
  cloneRoot?: string;
}

/** エラー応答の本文にある clone 先。無ければ null */
function cloneRootOf(bodyText: string): string | null {
  try {
    const body = JSON.parse(bodyText);
    return typeof body?.cloneRoot === "string" && body.cloneRoot ? body.cloneRoot : null;
  } catch {
    return null;
  }
}

export interface StatusResp {
  provider?: LlmProviderId;
  model?: string;
  info: ProjectInfo | null;
  hasKey: boolean;
  logs: string[];
  undoDepth?: number;
  redoDepth?: number;
  historyCount?: number;
}

export interface EditSelection {
  file: string;
  include?: boolean;
  hunkIndices?: number[];
}

export interface EditStreamBody {
  descriptors?: DomDescriptor[];
  /** 要素と targetFiles は併用可能 */
  descriptor?: DomDescriptor;
  /** ファイル直接指定モード(project root 相対・1〜5 件) */
  targetFiles?: string[];
  images?: ImageAttachment[];
  instruction: string;
  previousProposalId?: string;
  model?: string;
  expectedRoot?: string;
}

export interface ProjectFilesResp {
  ok: boolean;
  files: string[];
  /** 上限(500 件)で打ち切った */
  truncated: boolean;
}

export interface EditModel {
  id: string;
  label: string;
  note: string;
}

export interface ModelsResp {
  models: EditModel[];
  default: string;
}

export interface EditStreamHandlers {
  onStage: (event: {
    stage: "resolving" | "generating";
    file?: string;
  }) => void;
  onProgress: (event: { chars: number; tail: string }) => void;
}

export interface EditStreamOptions {
  /** 呼び出し側からの中止用 */
  signal?: AbortSignal;
}

async function editStream(
  body: EditStreamBody,
  handlers: EditStreamHandlers,
  options: EditStreamOptions = {}
): Promise<EditProposal> {
  const controller = new AbortController();
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  // fetch・read のどちらが待機中でも中断を即座に伝えるため、abort を reject する Promise と競わせる
  let rejectAborted!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAborted = reject;
  });
  aborted.catch(() => {});
  const fail = (reason: unknown) => {
    controller.abort();
    rejectAborted(reason);
  };
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      fail(
        new Error(
          `編集ストリームが${STREAM_IDLE_TIMEOUT_MS / 1000}秒間何も受信しなかったため中断しました`
        )
      );
    }, STREAM_IDLE_TIMEOUT_MS);
  };
  const onAbort = () => fail(abortError());
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
  resetIdle();

  try {
    let res: Response;
    try {
      res = await Promise.race([
        fetch("/api/edit/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        }),
        aborted,
      ]);
    } catch (e) {
      throw idleTimedOut || isAbortError(e) ? e : translateFetchError(e);
    }
    // 通常 POST と同じエラー整形(JSON の error だけを出す・日本語化)を使う
    if (!res.ok) await parseJson<never>(res);
    if (!res.body) {
      throw new Error("編集ストリームの応答本文を読み取れませんでした");
    }
    return await readEditStream(
      res.body.getReader(),
      handlers,
      aborted,
      resetIdle,
      () => idleTimedOut
    );
  } finally {
    clearTimeout(idleTimer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

async function readEditStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  handlers: EditStreamHandlers,
  aborted: Promise<never>,
  onChunk: () => void,
  isIdleTimedOut: () => boolean
): Promise<EditProposal> {
  const decoder = new TextDecoder();
  let buffer = "";
  let result: EditProposal | undefined;

  const processFrame = (frame: string) => {
    const dataLines = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6));
    if (dataLines.length === 0) return;

    let event: unknown;
    try {
      event = JSON.parse(dataLines.join("\n"));
    } catch (error) {
      throw new Error(
        `編集ストリームのイベントを解析できませんでした: ${String(
          (error as Error)?.message || error
        )}`
      );
    }
    if (!event || typeof event !== "object" || !("type" in event)) return;

    const payload = event as Record<string, unknown>;
    if (
      payload.type === "stage" &&
      (payload.stage === "resolving" || payload.stage === "generating")
    ) {
      handlers.onStage({
        stage: payload.stage,
        ...(typeof payload.file === "string" ? { file: payload.file } : {}),
      });
    } else if (
      payload.type === "progress" &&
      typeof payload.chars === "number" &&
      typeof payload.tail === "string"
    ) {
      handlers.onProgress({ chars: payload.chars, tail: payload.tail });
    } else if (payload.type === "result") {
      const { type: _type, ...finalResult } = payload;
      result = finalResult as unknown as EditProposal;
    }
  };

  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), aborted]);
      } catch (e) {
        throw isIdleTimedOut() || isAbortError(e) ? e : translateFetchError(e);
      }
      const { done, value } = chunk;
      onChunk();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        const separator =
          buffer.slice(boundary).match(/^(?:\r?\n){2}/)?.[0] ?? "\n\n";
        buffer = buffer.slice(boundary + separator.length);
        processFrame(frame);
        boundary = buffer.search(/\r?\n\r?\n/);
      }
      if (result || done) break;
    }

    if (!result && buffer.trim()) processFrame(buffer);
    if (!result) {
      throw new Error("編集ストリームが完了しましたが、最終結果を受信できませんでした");
    }
    return result;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export interface GitStatusResp {
  changes: string[];
  entries?: GitEntry[];
  head?: string | null;
  beforeHead?: string | null;
}

export const api = {
  getModels: (): Promise<ModelsResp> => get<ModelsResp>("/api/models"),
  getLlmSettings: () => get<LlmSettingsView>("/api/settings/llm", STATUS_TIMEOUT_MS, {
    method: "GET", headers: { "content-type": "application/json" },
  }),
  saveLlmSettings: (patch: LlmSettingsPatch) => put<LlmSettingsView>("/api/settings/llm", patch),
  verifyLlm: (body: VerifyInput) => post<VerifyResult>("/api/settings/llm/verify", body, { timeoutMs: 20_000 }),
  status: (): Promise<StatusResp> =>
    get<StatusResp>("/api/status", STATUS_TIMEOUT_MS),
  open: (path: string, runCommand?: string) =>
    post<{ info?: ProjectInfo; error?: string }>("/api/project/open", {
      path,
      runCommand,
    }),
  /** clone 後の起動だけが失敗した場合は、例外にせず error と clone 先(cloneRoot)を返す */
  clone: async (repo: string, runCommand?: string): Promise<CloneResp> => {
    try {
      return await post<CloneResp>("/api/project/clone", { repo, runCommand });
    } catch (e) {
      const cloneRoot = e instanceof ApiError ? cloneRootOf(e.bodyText) : null;
      if (!cloneRoot) throw e;
      return { error: getErrorMessage(e), cloneRoot };
    }
  },
  subApps: (root: string) =>
    get<{ root: string; apps: SubApp[] }>(
      `/api/project/subapps?root=${encodeURIComponent(root)}`,
      STATUS_TIMEOUT_MS
    ),
  start: () => post<{ info?: ProjectInfo; error?: string }>("/api/project/start", {}),
  stop: () => post<{ info: ProjectInfo | null }>("/api/project/stop", {}),

  /** 指示 → 提案(差分)を取得。まだ適用しない。 */
  edit: (descriptor: DomDescriptor | DomDescriptor[], instruction: string, expectedRoot?: string) =>
    post<EditProposal>("/api/edit", {
      ...(Array.isArray(descriptor) ? { descriptors: descriptor } : { descriptor }),
      instruction,
      ...(expectedRoot ? { expectedRoot } : {}),
    }),
  quickEdit: (body: { descriptor: DomDescriptor; operation: QuickEditOperation; expectedRoot?: string }) =>
    post<EditProposal>("/api/edit/quick", body),
  editStream,
  editDerive: (body: { proposalId: string; expectedRoot: string; selections: EditSelection[] }) =>
    post<EditProposal>("/api/edit/derive", body),
  /** 候補ファイルを指定して提案を作る。 */
  editCandidate: (
    candidate: Candidate,
    descriptor: DomDescriptor,
    instruction: string,
    model?: string,
    signal?: AbortSignal,
    expectedRoot?: string,
    images?: ImageAttachment[]
  ) =>
    post<EditProposal>(
      "/api/edit/candidate",
      {
        file: candidate.file,
        line: candidate.line,
        descriptor,
        instruction,
        ...(model ? { model } : {}),
        ...(expectedRoot ? { expectedRoot } : {}),
        ...(images?.length ? { images } : {}),
      },
      { signal, timeoutMs: STREAM_IDLE_TIMEOUT_MS }
    ),
  /** 直接ファイル指定ピッカー用: 編集可能ファイルの相対パス一覧(query は部分一致で絞り込み)。 */
  projectFiles: (query = "", expectedRoot?: string): Promise<ProjectFilesResp> => {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (expectedRoot) params.set("expectedRoot", expectedRoot);
    const qs = params.toString();
    return get<ProjectFilesResp>(
      `/api/project/files${qs ? `?${qs}` : ""}`,
      STATUS_TIMEOUT_MS
    );
  },
  /** 提案を適用(実書き込み)。 */
  startProposalPreview: (proposalId: string, expectedRoot: string) =>
    post<{ ok: true; proposalId: string; previewUrl: string; port: number }>(
      "/api/edit/proposal-preview", { proposalId, expectedRoot }),
  stopProposalPreview: (proposalId?: string) => post<{ ok: true; stopped: boolean }>(
    "/api/edit/proposal-preview" + (proposalId === undefined ? "" : "?proposalId=" + encodeURIComponent(proposalId)),
    {}, {}, "DELETE"),
  applyEdit: (proposalId: string, expectedRoot?: string) =>
    post<{
      ok: boolean;
      code?: string;
      editCode?: string;
      file?: string;
      relFile?: string;
      relFiles?: string[];
      error?: string;
      undoDepth?: number;
    }>("/api/edit/apply", {
      proposalId,
      ...(expectedRoot ? { expectedRoot } : {}),
    }),
  rejectEdit: (proposalId: string, expectedRoot?: string) =>
    post<{ ok: boolean; error?: string }>("/api/edit/reject", {
      proposalId,
      ...(expectedRoot ? { expectedRoot } : {}),
    }),
  undoEdit: (expectedRoot?: string) =>
    post<{
      ok: boolean;
      relFile?: string;
      relFiles?: string[];
      error?: string;
      undoDepth?: number;
      redoDepth?: number;
    }>(
      "/api/edit/undo",
      expectedRoot ? { expectedRoot } : {}
    ),
  gitStatus: (): Promise<GitStatusResp> =>
    get<GitStatusResp>("/api/git/status"),
  gitDiff: (file: string, expectedRoot: string) =>
    get<GitDiff>(`/api/git/diff?${new URLSearchParams({ file, expectedRoot })}`),
  gitDiscard: (file: string, expectedRoot: string) =>
    post<{ ok: true; file: string; action: "deleted" | "restored" }>(
      "/api/git/discard", { file, expectedRoot, confirm: true }
    ),
  gitResyncBefore: (expectedRoot: string) =>
    post<GitResyncResult>("/api/git/resync-before", { expectedRoot }),
  gitCommit: (message: string, expectedRoot?: string, files?: string[]) =>
    post<{ ok: boolean }>("/api/git/commit", {
      message,
      ...(files?.length ? { files } : {}),
      ...(expectedRoot ? { expectedRoot } : {}),
    }),
  redoEdit: (expectedRoot?: string) =>
    post<{
      ok: boolean;
      relFile?: string;
      relFiles?: string[];
      error?: string;
      undoDepth?: number;
      redoDepth?: number;
    }>(
      "/api/edit/redo",
      expectedRoot ? { expectedRoot } : {}
    ),
  editContext: (expectedRoot?: string) =>
    get<EditContextPreview>("/api/edit/context" + (expectedRoot ? "?" + new URLSearchParams({ expectedRoot }) : "")),
  editRecipes: (expectedRoot?: string) =>
    get<{ recipes: EditRecipe[] }>("/api/edit/recipes" + (expectedRoot ? "?" + new URLSearchParams({ expectedRoot }) : "")),
  createEditRecipe: (input: Pick<EditRecipe, "title" | "instruction">) =>
    post<{ ok: true; recipe: EditRecipe }>("/api/edit/recipes", input),
  deleteEditRecipe: (id: string) =>
    post<{ ok: true }>(`/api/edit/recipes/${encodeURIComponent(id)}`, {}, {}, "DELETE"),
  editCheckpoints: (expectedRoot?: string) =>
    get<{ checkpoints: EditCheckpoint[] }>("/api/edit/checkpoints" +
      (expectedRoot ? "?" + new URLSearchParams({ expectedRoot }) : "")),
  createCheckpoint: (label: string, expectedRoot?: string) =>
    post<{ ok: true; checkpoint: EditCheckpoint }>("/api/edit/checkpoints", { label, expectedRoot }),
  restoreCheckpoint: (id: string, expectedRoot?: string) =>
    post<{ ok: true; restoredSteps: number; undoDepth: number; redoDepth: number }>(
      `/api/edit/checkpoints/${encodeURIComponent(id)}/restore`, { expectedRoot }),
  deleteCheckpoint: (id: string, expectedRoot?: string) =>
    post<{ ok: true }>(`/api/edit/checkpoints/${encodeURIComponent(id)}`, { expectedRoot }, {}, "DELETE"),
  editHistory: () => get<{ history: HistoryEntry[] }>("/api/edit/history"),
  listEmulators: () => get<EmulatorList>("/api/preview/emulators"),
  startAndroidEmulator: (avd: string) =>
    post<{ ok: true }>("/api/preview/emulators/android/start", { avd }),
  stopAndroidEmulator: (serial: string) =>
    post<{ ok: true }>("/api/preview/emulators/android/stop", { serial }),
  bootIosSimulator: (udid: string) =>
    post<{ ok: true }>("/api/preview/emulators/ios/boot", { udid }),
  shutdownIosSimulator: (udid: string) =>
    post<{ ok: true }>("/api/preview/emulators/ios/shutdown", { udid }),
  streamStatus: () =>
    get<StreamStatus>(
      "/api/preview/stream/status"
    ),
  streamConnect: (params: StreamConnectParams) =>
    post<{
      ok: boolean;
      status?: StreamStatus;
      error?: string;
    }>("/api/preview/stream/connect", params),
  streamEmulate: (options: CdpEmulationOptions | { reset: true }) =>
    post<{ ok: true; status: StreamStatus }>("/api/preview/stream/emulate", options),
  streamInput: (action: StreamInputAction) =>
    post<{ ok: true }>("/api/preview/stream/input", action),
  streamDisconnect: () =>
    post<{ ok: boolean }>("/api/preview/stream/disconnect", {}),
  streamFrame: () =>
    get<{
      ok: boolean;
      frame: {
        mimeType: "image/png" | "image/jpeg";
        dataBase64: string;
        width: number;
        height: number;
        capturedAt: number;
      };
    }>("/api/preview/stream/frame"),
  streamHitTest: (x: number, y: number) =>
    post<{ ok: boolean; descriptor: DomDescriptor | null }>(
      "/api/preview/stream/hit-test",
      { x, y }
    ),
};
