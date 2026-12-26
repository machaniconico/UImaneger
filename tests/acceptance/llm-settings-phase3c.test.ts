// @vitest-environment node
// Phase 3-C 受け入れテスト: LLM プロバイダ設定(Anthropic / OpenAI / Gemini)。AC-3C-1〜97。
// 基準: phase3c-spec.md §9(実装者は編集禁止)。UI / startup の AC-3C-98〜122 は別ファイル。
//
// 方針
//  - claude.ts / llm-settings.ts / llm-provider.ts は実物を使う。@anthropic-ai/sdk は vi.mock、fetch は vi.stubGlobal。
//  - 設定ファイルは mkdtemp 配下へ UIM_LLM_SETTINGS_PATH で隔離する。実設定には触れない。
//  - [POSIX] / [symlink] / [home] の AC は、条件を満たさない環境では登録しない(skip は使わない)。
//
// 仕様に名前の無い呼び出し形状は、下の「ASSUMPTION」ヘルパに集約している(complete の引数名・画像添付の形・
// /api/edit の本文)。形状が違う場合はそのヘルパだけを直せば全 AC に反映される。
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../server/app.ts";
import { __stores } from "../../server/routes/api.ts";
import { openProject, stopProject } from "../../server/lib/state.ts";
import { env } from "../../server/lib/env.ts";
import * as claudeNs from "../../server/lib/claude.ts";
import * as providerNs from "../../server/lib/llm-provider.ts";
import * as settingsNs from "../../server/lib/llm-settings.ts";
import * as modelsNs from "../../server/lib/models.ts";
import * as childEnvNs from "../../server/lib/child-env.ts";

// ───────────────────────── モック(hoisted) ─────────────────────────

const sdk = vi.hoisted(() => {
  class APIError extends Error {
    status?: number;
    constructor(status?: number, message = "mock anthropic api error") {
      super(message);
      this.name = "APIError";
      this.status = status;
    }
  }
  class APIConnectionError extends APIError {
    constructor(message = "Connection error.") {
      super(undefined, message);
      this.name = "APIConnectionError";
    }
  }
  return {
    APIError,
    APIConnectionError,
    ctorCalls: [] as Array<Record<string, unknown>>,
    create: vi.fn(),
    stream: vi.fn(),
    retrieve: vi.fn(),
  };
});

const fsHooks = vi.hoisted(() => ({
  failRename: false,
  boom: (): Error => Object.assign(new Error("EIO: injected rename failure"), { code: "EIO" }),
}));

vi.mock("@anthropic-ai/sdk", () => {
  class Anthropic {
    static APIError = sdk.APIError;
    static APIConnectionError = sdk.APIConnectionError;
    messages = { create: sdk.create, stream: sdk.stream };
    models = { retrieve: sdk.retrieve };
    constructor(opts: Record<string, unknown> = {}) {
      sdk.ctorCalls.push(opts);
    }
  }
  return {
    default: Anthropic,
    Anthropic,
    APIError: sdk.APIError,
    APIConnectionError: sdk.APIConnectionError,
  };
});

// AC-3C-8 用: rename だけを失敗させられるようにする(他の fs 操作は素通し)。
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = ((a: any, b: any) => {
    if (fsHooks.failRename) throw fsHooks.boom();
    return actual.renameSync(a, b);
  }) as typeof actual.renameSync;
  const rename = ((a: any, b: any, cb: any) => {
    if (fsHooks.failRename) {
      queueMicrotask(() => cb(fsHooks.boom()));
      return;
    }
    return actual.rename(a, b, cb);
  }) as typeof actual.rename;
  const promises = {
    ...actual.promises,
    rename: async (a: any, b: any) => {
      if (fsHooks.failRename) throw fsHooks.boom();
      return actual.promises.rename(a, b);
    },
  };
  const merged = { ...actual, renameSync, rename, promises };
  return { ...merged, default: merged };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const rename = async (a: any, b: any) => {
    if (fsHooks.failRename) throw fsHooks.boom();
    return actual.rename(a, b);
  };
  const merged = { ...actual, rename };
  return { ...merged, default: merged };
});

// ───────────────────────── 型と定数 ─────────────────────────

type Pid = "anthropic" | "openai" | "gemini";
const PIDS: Pid[] = ["anthropic", "openai", "gemini"];
const LABEL: Record<Pid, string> = { anthropic: "Anthropic", openai: "OpenAI", gemini: "Gemini" };
const ENV_VAR: Record<Pid, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
};
const ENV_PROP: Record<Pid, string> = { anthropic: "anthropicKey", openai: "openaiKey", gemini: "geminiKey" };

// ファイル保存用 / env 用 / 検証の候補用。末尾 6 文字は互いに異なる(部分露出の検出用)。
const K: Record<Pid, string> = {
  anthropic: "sk-ant-api03-ACCEPT-ANTHROPIC-FILE-q7Xk9Z",
  openai: "sk-proj-ACCEPT-OPENAI-FILE-KEY-w3Rt5Y",
  gemini: "AIzaSyACCEPT_GEMINI_FILE_KEY_000000m4Np8Q",
};
const KENV: Record<Pid, string> = {
  anthropic: "sk-ant-api03-ACCEPT-ANTHROPIC-ENV-h2Jd6V",
  openai: "sk-proj-ACCEPT-OPENAI-ENV-KEY-b8Fs1L",
  gemini: "AIzaSyACCEPT_GEMINI_ENV_KEY_0000000c9Vx2T",
};
const uniq = (prefix: string): string => prefix + randomUUID().replace(/-/g, "");
const candKey = (p: Pid): string => uniq(p === "anthropic" ? "sk-ant-api03-" : p === "openai" ? "sk-proj-" : "AIzaSy");

const OAI_URL = "https://api.openai.com/v1/chat/completions";
const OAI_MODEL_URL = (m: string): string => `https://api.openai.com/v1/models/${encodeURIComponent(m)}`;
const GEM_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GEM_GEN = (m: string): string => `${GEM_BASE}/${encodeURIComponent(m)}:generateContent`;
const GEM_STREAM = (m: string): string => `${GEM_BASE}/${encodeURIComponent(m)}:streamGenerateContent?alt=sse`;
const GEM_MODEL_URL = (m: string): string => `${GEM_BASE}/${encodeURIComponent(m)}`;

const MODEL = { openai: "gpt-test-1", gemini: "gem-test-1", anthropic: "claude-test-1" } as const;

const isPosix = process.platform !== "win32";
const ENC = new TextEncoder();
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const noopIt = Object.assign(() => undefined, { each: () => () => undefined }) as unknown as typeof it;

const canSymlink = ((): boolean => {
  try {
    const d = mkdtempSync(join(tmpdir(), "uim-3c-probe-"));
    try {
      writeFileSync(join(d, "t"), "x");
      symlinkSync(join(d, "t"), join(d, "l"));
      return true;
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  } catch {
    return false;
  }
})();
const homeWritable = ((): boolean => {
  try {
    const d = mkdtempSync(join(homedir(), ".uim-3c-probe-"));
    rmSync(d, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
})();
const itPosix = isPosix ? it : noopIt;
const itSymlink = canSymlink ? it : noopIt;
const itHome = homeWritable && isPosix ? it : noopIt;

// ───────────────────────── 緩い型(仕様に型が無いもの) ─────────────────────────

interface VerifyInput {
  provider?: Pid;
  model?: string;
  apiKey?: string;
  signal?: AbortSignal;
}
interface VerifyOut {
  ok: boolean;
  provider: Pid;
  model: string;
  code?: string;
  error?: string;
}
const providerMod = providerNs as unknown as {
  LlmProviderError: new (...a: any[]) => Error;
  TruncatedError: new (...a: any[]) => Error;
  verifyConnection: (i?: VerifyInput) => Promise<VerifyOut>;
};
const claudeMod = claudeNs as unknown as {
  getClient: () => unknown;
  hasKey: () => boolean;
  TruncatedError: new (...a: any[]) => Error;
  complete: (o: unknown) => Promise<unknown>;
  streamComplete: (o: unknown) => Promise<unknown>;
};
const redactSecrets = settingsNs as unknown as { redactSecrets: (s: string) => string | Promise<string> };
const modelsMod = modelsNs as unknown as {
  DEFAULT_PROVIDER_MODELS: Record<Pid, string>;
  auxModelFor: (p: Pid, m: string) => string;
};
const buildChildEnv = (childEnvNs as unknown as {
  buildChildEnv: (extra?: Record<string, string>) => Record<string, string | undefined>;
}).buildChildEnv;

const mutableEnv = env as unknown as Record<string, string | undefined>;

// ───────────────────────── 共有状態 ─────────────────────────

const app = createApp({ production: false, useLogger: false, serverPort: 5174, clientPort: 5173 });
const BASE = "http://localhost:5174";

const fetchMock = vi.fn();
let tmp = "";
let settingsPath = "";
let projDir = "";
const savedEnvProps: Record<string, string | undefined> = {};
const savedProcEnv: Record<string, string | undefined> = {};
const PROC_ENV_TOUCHED = [
  "UIM_LLM_SETTINGS_PATH",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "GEMINI_BASE_URL",
  "GOOGLE_GEMINI_BASE_URL",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "APPDATA",
];

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "uim-llm3c-")));
  settingsPath = join(tmp, "llm-settings.json");
  for (const k of PROC_ENV_TOUCHED) savedProcEnv[k] = process.env[k];
  process.env.UIM_LLM_SETTINGS_PATH = settingsPath;
  for (const k of [...Object.values(ENV_PROP), "editModel"]) savedEnvProps[k] = mutableEnv[k];
  for (const p of PIDS) mutableEnv[ENV_PROP[p]] = "";

  sdk.ctorCalls.length = 0;
  sdk.create.mockReset();
  sdk.stream.mockReset();
  sdk.retrieve.mockReset();
  sdk.create.mockResolvedValue({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: "ANTHROPIC-OK" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  sdk.retrieve.mockResolvedValue({ id: "m", type: "model" });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);

  fsHooks.failRename = false;
  __stores.proposalStore.clear();
  __stores.undoStack.splice(0);
  __stores.redoStack.splice(0);
  __stores.historyLog.splice(0);
  __stores.inFlight.clear();
});

afterEach(async () => {
  fsHooks.failRename = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await stopProject();
  for (const [k, v] of Object.entries(savedEnvProps)) mutableEnv[k] = v;
  for (const [k, v] of Object.entries(savedProcEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  if (projDir) rmSync(projDir, { recursive: true, force: true });
  projDir = "";
});

// ───────────────────────── ヘルパ(設定・env) ─────────────────────────

function writeSettings(obj: unknown, mode = 0o600, path: string = settingsPath): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) + "\n", { mode });
  chmodSync(path, mode);
}

interface PerProvider {
  model?: string;
  apiKey?: string;
}
function seed(active: Pid, per: Partial<Record<Pid, PerProvider>> = {}): void {
  writeSettings({
    version: 1,
    activeProvider: active,
    providers: { anthropic: per.anthropic ?? {}, openai: per.openai ?? {}, gemini: per.gemini ?? {} },
  });
}
function seedAllKeys(active: Pid): void {
  seed(active, {
    anthropic: { apiKey: K.anthropic, model: MODEL.anthropic },
    openai: { apiKey: K.openai, model: MODEL.openai },
    gemini: { apiKey: K.gemini, model: MODEL.gemini },
  });
}
function setEnvKey(p: Pid, v: string): void {
  mutableEnv[ENV_PROP[p]] = v;
}
const readText = (p: string = settingsPath): string => readFileSync(p, "utf8");
const readJson = (p: string = settingsPath): any => JSON.parse(readFileSync(p, "utf8"));

async function withProcessEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withUmask0<T>(fn: () => Promise<T>): Promise<T> {
  let prev: number | null = null;
  try {
    prev = process.umask(0);
  } catch {
    prev = null; // worker では umask を変更できない。通常 umask のまま検証する。
  }
  try {
    return await fn();
  } finally {
    if (prev !== null) process.umask(prev);
  }
}

// ───────────────────────── ヘルパ(HTTP) ─────────────────────────

interface ApiRes {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiRes> {
  const init: RequestInit = { method, headers: body !== undefined ? { "content-type": "application/json", ...headers } : { ...headers } };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await Promise.resolve(app.request(BASE + path, init));
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}
const getView = (): Promise<ApiRes> => api("GET", "/api/settings/llm");
const putLlm = (b: unknown, headers: Record<string, string> = {}): Promise<ApiRes> => api("PUT", "/api/settings/llm", b, headers);
const postVerify = (b: unknown, headers: Record<string, string> = {}): Promise<ApiRes> =>
  api("POST", "/api/settings/llm/verify", b, headers);

// ───────────────────────── ヘルパ(fetch / SSE) ─────────────────────────

function jsonRes(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
function sseResponse(chunks: Array<string | Uint8Array>): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(typeof ch === "string" ? ENC.encode(ch) : ch);
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
function respondJson(status: number, body: unknown): void {
  fetchMock.mockImplementation(async () => jsonRes(status, body));
}
function respondSse(chunks: Array<string | Uint8Array>): void {
  fetchMock.mockImplementation(async () => sseResponse(chunks));
}

interface Controlled {
  state: { cancelled: boolean; aborted: boolean };
  response: () => Response;
  push: (s: string | Uint8Array) => void;
  end: () => void;
  error: (e: unknown) => void;
}
function controlledStream(): Controlled {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false, aborted: false };
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return {
    state,
    response: () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    push: (s) => ctrl.enqueue(typeof s === "string" ? ENC.encode(s) : s),
    end: () => ctrl.close(),
    error: (e) => ctrl.error(e),
  };
}
function mockFetchStream(s: Controlled): void {
  fetchMock.mockImplementation(async (_u: unknown, init?: RequestInit) => {
    init?.signal?.addEventListener("abort", () => {
      s.state.aborted = true;
      try {
        s.error(new DOMException("The operation was aborted.", "AbortError"));
      } catch {
        /* 既に閉じている */
      }
    });
    return s.response();
  });
}
function mockFetchHang(): void {
  fetchMock.mockImplementation(
    (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener(
          "abort",
          () => rej(init.signal?.reason ?? new DOMException("aborted", "AbortError")),
          { once: true },
        );
      }),
  );
}

// OpenAI / Gemini の本文ビルダ
const oaiJson = (content: string | null, finish = "stop"): unknown => ({
  id: "chatcmpl-1",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finish }],
});
const oaiEvent = (delta?: string, finish?: string): string =>
  `data: ${JSON.stringify({
    choices: [{ index: 0, delta: delta === undefined ? {} : { content: delta }, finish_reason: finish ?? null }],
  })}\n\n`;
const OAI_DONE = "data: [DONE]\n\n";
const gemJson = (text: string, finish = "STOP"): unknown => ({
  candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: finish }],
});
const gemEvent = (parts: Array<{ text: string; thought?: boolean }>, finish?: string): string =>
  `data: ${JSON.stringify({
    candidates: [{ content: { role: "model", parts }, ...(finish ? { finishReason: finish } : {}) }],
  })}\r\n\r\n`;

interface FCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  init: any;
}
function normHeaders(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  if (h instanceof Headers) {
    h.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  if (Array.isArray(h)) {
    for (const [k, v] of h) out[String(k).toLowerCase()] = String(v);
    return out;
  }
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) out[k.toLowerCase()] = String(v);
  return out;
}
function fetchCalls(): FCall[] {
  return fetchMock.mock.calls.map(([input, init]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as Request).url);
    let body: any = undefined;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    return { url, method: String(init?.method ?? "GET").toUpperCase(), headers: normHeaders(init?.headers), body, init: init ?? {} };
  });
}

function captureConsole(): { text: () => string; restore: () => void } {
  const lines: string[] = [];
  const fmt = (x: unknown): string => {
    if (x instanceof Error) return `${x.message}\n${x.stack ?? ""}`;
    if (typeof x === "string") return x;
    try {
      return JSON.stringify(x);
    } catch {
      return String(x);
    }
  };
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      lines.push(a.map(fmt).join(" "));
    }),
  );
  return { text: () => lines.join("\n"), restore: () => spies.forEach((s) => s.mockRestore()) };
}

async function waitFor(cond: () => boolean, label = "condition", tries = 1500): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setTimeout(r, 2));
  }
  throw new Error(`waitFor timeout: ${label}`);
}
const settle = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 15));

// ───────────────────────── ASSUMPTION: 呼び出し形状 ─────────────────────────

interface Img {
  mediaType: string;
  mimeType: string;
  media_type: string;
  data: string;
}
const img = (mt: string, data: string): Img => ({ mediaType: mt, mimeType: mt, media_type: mt, data });

interface CallArgs {
  provider?: Pid;
  model?: string;
  system?: string;
  user?: string;
  images?: Img[];
  adaptive?: boolean;
  allowTruncated?: boolean;
  signal?: AbortSignal;
  onProgress?: (p: { chars: number; tail: string }) => void;
}
function buildOpts(a: CallArgs): Record<string, unknown> {
  const { user = "hello", system = "SYS", ...rest } = a;
  return { ...rest, system, user, prompt: user };
}
const callComplete = (a: CallArgs = {}): Promise<unknown> => claudeMod.complete(buildOpts(a));
const callStream = (a: CallArgs = {}): Promise<unknown> => claudeMod.streamComplete(buildOpts(a));
const textOf = (x: unknown): string => {
  if (typeof x === "string") return x;
  const t = (x as { text?: unknown } | null)?.text;
  return typeof t === "string" ? t : JSON.stringify(x);
};

/** /api/edit 系の本文。形状が違う場合はここだけ直す。 */
function editBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { instruction: "見出しを WORLD-3C に変更", files: ["index.html"], ...extra };
}
async function openFixtureProject(): Promise<void> {
  projDir = realpathSync(mkdtempSync(join(tmpdir(), "uim-3c-proj-")));
  writeFileSync(join(projDir, "index.html"), "<!doctype html>\n<html><body><h1>Hello</h1></body></html>\n");
  await openProject(projDir, { command: "echo test-server-ready" });
}
const PROPOSAL_HTML = "<!doctype html>\n<html><body><h1>WORLD-3C</h1></body></html>\n";

// ───────────────────────── エラー検証ヘルパ ─────────────────────────

interface LlmErrShape extends Error {
  code: string;
}
async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => undefined,
    (e: unknown) => e ?? new Error("rejected with nullish"),
  );
}
async function expectLlmError(p: Promise<unknown>, code: string): Promise<LlmErrShape> {
  const e = await rejection(p);
  expect(e, "呼び出しは reject されるべき").toBeDefined();
  expect(e).toBeInstanceOf(Error);
  expect((e as LlmErrShape).code).toBe(code);
  expect(e).toBeInstanceOf(providerMod.LlmProviderError);
  return e as LlmErrShape;
}
async function expectAbort(p: Promise<unknown>): Promise<void> {
  const e = await rejection(p);
  expect(e, "呼び出しは AbortError で reject されるべき").toBeDefined();
  expect((e as { name?: string }).name).toBe("AbortError");
}

// ═════════════════════════ 9.1 永続設定 ═════════════════════════

describe("Phase 3-C 永続設定", () => {
  it("AC-3C-1: 設定ファイルが無いとき activeProvider は anthropic、storage.status は missing になる", async () => {
    expect(existsSync(settingsPath)).toBe(false);
    const r = await getView();
    expect(r.status, r.text).toBe(200);
    expect(r.json.activeProvider).toBe("anthropic");
    expect(r.json.storage.status).toBe("missing");
  });

  it.each(PIDS)("AC-3C-2: 保存済みキーが無いプロバイダは env のキーへフォールバックし keySource が env になる (%s)", async (p) => {
    setEnvKey(p, KENV[p]);
    const r = await getView();
    expect(r.status, r.text).toBe(200);
    for (const q of PIDS) {
      expect(r.json.providers[q].keySource, q).toBe(q === p ? "env" : "none");
      expect(r.json.providers[q].hasKey, q).toBe(q === p);
    }
  });

  it("AC-3C-3: 保存済みキーは env のキーより優先され keySource が file になる", async () => {
    seed("openai", { openai: { apiKey: K.openai } });
    setEnvKey("openai", KENV.openai);
    const r = await getView();
    expect(r.json.providers.openai.keySource).toBe("file");
    expect(r.json.providers.openai.hasKey).toBe(true);
  });

  it("AC-3C-4: 空白のみ・プレースホルダ(sk-ant-xxxx)の env キーは未設定扱いで keySource が none になる", async () => {
    // env.ts の正規化は読み込み時に走るため、モジュールを読み直して検証する。
    await withProcessEnv(
      { ANTHROPIC_API_KEY: "sk-ant-xxxxxxxx", OPENAI_API_KEY: "   ", GEMINI_API_KEY: "\t \n" },
      async () => {
        vi.resetModules();
        const fresh = await import("../../server/app.ts");
        const freshApp = fresh.createApp({ production: false, useLogger: false, serverPort: 5174, clientPort: 5173 });
        const res = await Promise.resolve(freshApp.request(BASE + "/api/settings/llm"));
        expect(res.status).toBe(200);
        const j: any = await res.json();
        for (const p of PIDS) {
          expect(j.providers[p].keySource, p).toBe("none");
          expect(j.providers[p].hasKey, p).toBe(false);
        }
      },
    );
  });

  itPosix("AC-3C-5: 新規保存したファイルのモードは umask 000 でも 0600 になる [POSIX]", async () => {
    await withUmask0(async () => {
      const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
      expect(r.status, r.text).toBe(200);
    });
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
  });

  itPosix("AC-3C-6: 親ディレクトリが無ければ 0700 で作成して保存する [POSIX]", async () => {
    const a = join(tmp, "a");
    const b = join(a, "b");
    process.env.UIM_LLM_SETTINGS_PATH = join(b, "llm-settings.json");
    await withUmask0(async () => {
      const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
      expect(r.status, r.text).toBe(200);
    });
    expect(statSync(b).mode & 0o777).toBe(0o700);
    expect(statSync(a).mode & 0o777).toBe(0o700);
    expect(existsSync(join(b, "llm-settings.json"))).toBe(true);
  });

  itPosix("AC-3C-7: 保存は同一ディレクトリの一時ファイルから rename で行い、成功後に一時ファイルを残さない", async () => {
    seed("anthropic", { anthropic: { apiKey: K.anthropic } });
    const before = readText();
    const alias = join(tmp, "alias.json");
    let hardlinked = true;
    try {
      linkSync(settingsPath, alias);
    } catch {
      hardlinked = false;
    }
    const inoBefore = statSync(settingsPath).ino;
    const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    expect(r.status, r.text).toBe(200);
    expect(readText()).not.toBe(before);
    // 直接の上書きなら同じ inode / ハードリンク先も変わる。rename なら旧 inode が別名側に残る。
    if (hardlinked) expect(readText(alias)).toBe(before);
    else expect(statSync(settingsPath).ino).not.toBe(inoBefore);
    expect(readdirSync(tmp).filter((n) => n !== "llm-settings.json" && n !== "alias.json")).toEqual([]);
  });

  it("AC-3C-8: rename が失敗したとき元ファイルの内容は変わらず、一時ファイルも残らない", async () => {
    seed("anthropic", { anthropic: { apiKey: K.anthropic } });
    const before = readText();
    fsHooks.failRename = true;
    let r: ApiRes;
    try {
      r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    } finally {
      fsHooks.failRename = false;
    }
    expect(r.status, r.text).toBe(500);
    expect(String(r.json?.code)).toMatch(/^SETTINGS_/);
    expect(readText()).toBe(before);
    expect(readdirSync(tmp)).toEqual(["llm-settings.json"]);
  });

  itSymlink("AC-3C-9: 設定パスが symlink のとき status は symlink になり、リンク先に書かれたキーを使わない [symlink]", async () => {
    const real = join(tmp, "real.json");
    writeSettings({ version: 1, activeProvider: "openai", providers: { anthropic: {}, openai: { apiKey: K.openai }, gemini: {} } }, 0o600, real);
    symlinkSync(real, settingsPath);
    const r = await getView();
    expect(r.status, r.text).toBe(200);
    expect(r.json.storage.status).toBe("symlink");
    expect(r.json.activeProvider).toBe("anthropic");
    expect(r.json.providers.openai.hasKey).toBe(false);
    expect(r.json.providers.openai.keySource).toBe("none");
  });

  itSymlink("AC-3C-10: 設定パスが symlink のとき保存を SETTINGS_PATH_SYMLINK で拒否し、リンク先を書き換えない [symlink]", async () => {
    const real = join(tmp, "real.json");
    writeSettings({ version: 1, activeProvider: "anthropic", providers: { anthropic: {}, openai: {}, gemini: {} } }, 0o600, real);
    const before = readText(real);
    symlinkSync(real, settingsPath);
    const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    expect(r.status, r.text).toBe(500);
    expect(r.json.code).toBe("SETTINGS_PATH_SYMLINK");
    expect(readText(real)).toBe(before);
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
  });

  itSymlink("AC-3C-11: 親ディレクトリが symlink のとき保存を SETTINGS_PATH_SYMLINK で拒否する [symlink]", async () => {
    const realDir = join(tmp, "realdir");
    mkdirSync(realDir);
    symlinkSync(realDir, join(tmp, "linkdir"), "dir");
    process.env.UIM_LLM_SETTINGS_PATH = join(tmp, "linkdir", "llm-settings.json");
    const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    expect(r.status, r.text).toBe(500);
    expect(r.json.code).toBe("SETTINGS_PATH_SYMLINK");
    expect(readdirSync(realDir)).toEqual([]);
  });

  itPosix("AC-3C-12: モード 0644 の既存ファイルの保存済みキーは使わず status が insecure になり、次の保存で 0600 に戻る [POSIX]", async () => {
    writeSettings(
      { version: 1, activeProvider: "openai", providers: { anthropic: {}, openai: { apiKey: K.openai }, gemini: {} } },
      0o644,
    );
    const g = await getView();
    expect(g.json.storage.status).toBe("insecure");
    expect(g.json.providers.openai.hasKey).toBe(false);
    expect(g.json.providers.openai.keySource).toBe("none");

    const r = await putLlm({ providers: { gemini: { apiKey: K.gemini } } });
    expect(r.status, r.text).toBe(200);
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
    const g2 = await getView();
    expect(g2.json.storage.status).toBe("ok");
  });

  it("AC-3C-13: 設定パスがディレクトリのとき status は invalid になり、保存を SETTINGS_NOT_REGULAR_FILE で拒否する", async () => {
    mkdirSync(settingsPath);
    const g = await getView();
    expect(g.status, g.text).toBe(200);
    expect(g.json.storage.status).toBe("invalid");
    const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    expect(r.status, r.text).toBe(500);
    expect(r.json.code).toBe("SETTINGS_NOT_REGULAR_FILE");
    expect(statSync(settingsPath).isDirectory()).toBe(true);
    expect(readdirSync(settingsPath)).toEqual([]);
  });

  const validOpenai = { version: 1, activeProvider: "openai", providers: { anthropic: {}, openai: { apiKey: K.openai }, gemini: {} } };
  const INVALID_FILES: Array<[string, string]> = [
    ["壊れた JSON", "{not json"],
    ["型違い(apiKey が数値)", JSON.stringify({ version: 1, activeProvider: "openai", providers: { openai: { apiKey: 12345678 } } })],
    ["未知のトップレベルキー", JSON.stringify({ ...validOpenai, extra: true })],
    ["未知のプロバイダ", JSON.stringify({ version: 1, activeProvider: "openai", providers: { openai: { apiKey: K.openai }, mistral: {} } })],
    ["64 KiB 超", JSON.stringify(validOpenai, null, 2) + "\n" + " ".repeat(66_000)],
  ];
  it.each(INVALID_FILES)("AC-3C-14: 壊れた JSON・スキーマ違反・64 KiB 超のファイルは例外を投げず、status invalid の空設定として扱う (%s)", async (_label, content) => {
    writeSettings(content, 0o600);
    const r = await getView();
    expect(r.status, r.text).toBe(200);
    expect(r.json.storage.status).toBe("invalid");
    expect(r.json.activeProvider).toBe("anthropic");
    expect(r.json.providers.openai.hasKey).toBe(false);
    expect(r.json.providers.openai.keySource).toBe("none");
  });

  it("AC-3C-15: version が 1 より大きいファイルは status unsupported-version になり、保存を SETTINGS_UNSUPPORTED_VERSION で拒否して上書きしない", async () => {
    writeSettings({ ...validOpenai, version: 2 }, 0o600);
    const before = readText();
    const g = await getView();
    expect(g.json.storage.status).toBe("unsupported-version");
    const r = await putLlm({ providers: { gemini: { apiKey: K.gemini } } });
    expect(r.status, r.text).toBe(409);
    expect(r.json.code).toBe("SETTINGS_UNSUPPORTED_VERSION");
    expect(readText()).toBe(before);
  });

  it("AC-3C-16: UIM_LLM_SETTINGS_PATH を呼び出しごとに評価し、指定した絶対パスへ保存する", async () => {
    const a = join(tmp, "a", "llm-settings.json");
    const b = join(tmp, "b", "llm-settings.json");
    process.env.UIM_LLM_SETTINGS_PATH = a;
    expect((await putLlm({ providers: { openai: { apiKey: K.openai } } })).status).toBe(200);
    expect(readJson(a).providers.openai.apiKey).toBe(K.openai);
    const aBefore = readText(a);

    process.env.UIM_LLM_SETTINGS_PATH = b;
    const g = await getView();
    expect(g.json.storage.status).toBe("missing");
    expect(g.json.providers.openai.hasKey).toBe(false);
    expect((await putLlm({ providers: { gemini: { apiKey: K.gemini } } })).status).toBe(200);
    expect(readJson(b).providers.gemini.apiKey).toBe(K.gemini);
    expect(readText(a)).toBe(aBefore);
  });

  const BAD_PATHS = [`rel-3c-${randomUUID()}/llm-settings.json`, ""];
  it.each(BAD_PATHS)("AC-3C-17: UIM_LLM_SETTINGS_PATH が相対パスのとき status は invalid-path になり、保存を SETTINGS_PATH_INVALID で拒否して既定パスにも書かない (%j)", async (bad) => {
    const fakeHome = join(tmp, "fake-home");
    const fakeXdg = join(tmp, "fake-xdg");
    const fakeAppData = join(tmp, "fake-appdata");
    try {
      await withProcessEnv(
        {
          UIM_LLM_SETTINGS_PATH: bad,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          XDG_CONFIG_HOME: fakeXdg,
          APPDATA: fakeAppData,
        },
        async () => {
          const g = await getView();
          expect(g.status, g.text).toBe(200);
          expect(g.json.storage.status).toBe("invalid-path");
          const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
          expect(r.status, r.text).toBe(500);
          expect(r.json.code).toBe("SETTINGS_PATH_INVALID");
        },
      );
      for (const d of [fakeHome, fakeXdg, fakeAppData]) expect(existsSync(d), d).toBe(false);
      if (bad) expect(existsSync(resolve(bad.split("/")[0]))).toBe(false);
    } finally {
      if (bad) rmSync(resolve(bad.split("/")[0]), { recursive: true, force: true });
    }
  });

  it("AC-3C-18: 部分保存は、指定しなかったプロバイダのキーとモデルを保持する", async () => {
    expect((await putLlm({ providers: { openai: { apiKey: K.openai, model: "oai-model-1" } } })).status).toBe(200);
    const r = await putLlm({ providers: { gemini: { apiKey: K.gemini } } });
    expect(r.status, r.text).toBe(200);
    const g = await getView();
    expect(g.json.providers.openai.keySource).toBe("file");
    expect(g.json.providers.openai.model).toBe("oai-model-1");
    expect(g.json.providers.gemini.keySource).toBe("file");
    expect(g.json.activeProvider).toBe("anthropic");
    const f = readJson();
    expect(f.providers.openai).toEqual({ apiKey: K.openai, model: "oai-model-1" });
    expect(f.providers.gemini.apiKey).toBe(K.gemini);
  });

  it("AC-3C-19: apiKey に null を渡すと保存済みキーを消し、env のキーへ戻る", async () => {
    seed("openai", { openai: { apiKey: K.openai } });
    setEnvKey("openai", KENV.openai);
    expect((await getView()).json.providers.openai.keySource).toBe("file");
    const r = await putLlm({ providers: { openai: { apiKey: null } } });
    expect(r.status, r.text).toBe(200);
    expect(r.json.providers.openai.keySource).toBe("env");
    expect(r.json.providers.openai.hasKey).toBe(true);
    expect(readText()).not.toContain(K.openai);
  });

  it("AC-3C-20: model に null を渡すと既定モデルへ戻る", async () => {
    seed("openai", { openai: { model: "oai-model-1" } });
    const g = await getView();
    expect(g.json.providers.openai.model).toBe("oai-model-1");
    expect(g.json.providers.openai.modelSource).toBe("file");
    const r = await putLlm({ providers: { openai: { model: null } } });
    expect(r.status, r.text).toBe(200);
    expect(r.json.providers.openai.model).toBe(modelsMod.DEFAULT_PROVIDER_MODELS.openai);
    expect(r.json.providers.openai.modelSource).toBe("default");
    expect(readJson().providers.openai?.model).toBeUndefined();
  });

  it("AC-3C-21: 同時に実行した 2 つの保存は直列化され、両方の変更が残る", async () => {
    const results = await Promise.all([
      putLlm({ providers: { openai: { apiKey: K.openai } } }),
      putLlm({ providers: { gemini: { apiKey: K.gemini } } }),
      putLlm({ providers: { anthropic: { model: "claude-par-1" } } }),
      putLlm({ providers: { openai: { model: "oai-par-1" } } }),
      putLlm({ providers: { gemini: { model: "gem-par-1" } } }),
      putLlm({ providers: { anthropic: { apiKey: K.anthropic } } }),
    ]);
    for (const r of results) expect(r.status, r.text).toBe(200);
    const f = readJson();
    expect(f.providers.openai).toEqual({ apiKey: K.openai, model: "oai-par-1" });
    expect(f.providers.gemini).toEqual({ apiKey: K.gemini, model: "gem-par-1" });
    expect(f.providers.anthropic).toEqual({ apiKey: K.anthropic, model: "claude-par-1" });
    expect(readdirSync(tmp)).toEqual(["llm-settings.json"]);
  });

  it("AC-3C-22: 外部でファイルを書き換えると、次の読み取りで反映される", async () => {
    // "openai" と "gemini" は同じ 6 文字。サイズ・mtime が同一でも古い値を返さないこと。
    const mk = (active: Pid): string =>
      JSON.stringify({ version: 1, activeProvider: active, providers: { anthropic: {}, openai: {}, gemini: {} } }, null, 2) + "\n";
    writeSettings(mk("openai"));
    expect((await getView()).json.activeProvider).toBe("openai");
    const st = statSync(settingsPath);
    writeSettings(mk("gemini"));
    utimesSync(settingsPath, st.atime, st.mtime);
    expect((await getView()).json.activeProvider).toBe("gemini");

    // PUT 後の外部書き換えも反映される。
    expect((await putLlm({ activeProvider: "anthropic" })).status).toBe(200);
    writeSettings(mk("openai"));
    expect((await getView()).json.activeProvider).toBe("openai");
  });

  it("AC-3C-23: 保存済みキーを process.env に書き込まない", async () => {
    const before = { ...process.env };
    for (const p of PIDS) expect((await putLlm({ providers: { [p]: { apiKey: K[p] } } })).status).toBe(200);
    for (const p of PIDS) {
      expect(Object.values(process.env).some((v) => typeof v === "string" && v.includes(K[p])), p).toBe(false);
      expect(mutableEnv[ENV_PROP[p]] ?? "", p).toBe("");
    }
    expect(Object.keys(process.env).sort()).toEqual(Object.keys(before).sort());
  });

  it("AC-3C-24: 保存ファイルは version 1 の形式で、キー未保存のプロバイダに apiKey プロパティを持たない", async () => {
    expect((await putLlm({ providers: { openai: { apiKey: K.openai } } })).status).toBe(200);
    const raw = readText();
    const f = JSON.parse(raw);
    expect(f.version).toBe(1);
    expect(["anthropic", "openai", "gemini"]).toContain(f.activeProvider);
    expect(f.providers.openai.apiKey).toBe(K.openai);
    for (const p of ["anthropic", "gemini"]) expect(Object.prototype.hasOwnProperty.call(f.providers[p] ?? {}, "apiKey"), p).toBe(false);
    expect(raw).not.toMatch(/null|""/);
    expect(raw.charCodeAt(0)).not.toBe(0xfeff);
    expect(raw).toBe(JSON.stringify(f, null, 2) + "\n");
  });

  it("AC-3C-25: redactSecrets は保存済み・env の 3 プロバイダのキーと、sk-ant-・sk-・AIza 形式の文字列を [REDACTED] にする", async () => {
    seed("anthropic", { anthropic: { apiKey: K.anthropic }, openai: { apiKey: K.openai } });
    setEnvKey("gemini", KENV.gemini);
    setEnvKey("anthropic", KENV.anthropic);
    const shaped = ["sk-ant-abc123def456ghi789", "sk-ABCDEFGHIJKLMNOPQRSTUV", "AIza" + "x1Y2".repeat(10)];
    const src = [K.anthropic, K.openai, KENV.gemini, KENV.anthropic, ...shaped].map((s) => `<${s}>`).join(" ") + " plain-text";
    const out = String(await Promise.resolve(redactSecrets.redactSecrets(src)));
    for (const s of [K.anthropic, K.openai, KENV.gemini, KENV.anthropic, ...shaped]) expect(out, s).not.toContain(s);
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("plain-text");
  });
});

// ═════════════════════════ 9.2 プロバイダ層 ═════════════════════════

describe("Phase 3-C プロバイダ層", () => {
  it("AC-3C-26: 設定ファイルが無く env.anthropicKey があるとき、complete は従来と同じ引数で messages.create を呼ぶ", async () => {
    expect(existsSync(settingsPath)).toBe(false);
    const key = uniq("sk-ant-api03-");
    setEnvKey("anthropic", key);
    const out = await callComplete({ system: "SYS-26", user: "USER-26" });
    expect(textOf(out)).toContain("ANTHROPIC-OK");
    expect(sdk.create).toHaveBeenCalledTimes(1);
    const [params] = sdk.create.mock.calls[0] as [any];
    expect(params.model).toBe(mutableEnv.editModel);
    expect(JSON.stringify(params.system)).toContain("SYS-26");
    expect(params.messages).toHaveLength(1);
    expect(params.messages[0].role).toBe("user");
    expect(JSON.stringify(params.messages[0].content)).toContain("USER-26");
    expect(typeof params.max_tokens).toBe("number");
    expect(sdk.ctorCalls.at(-1)?.apiKey).toBe(key);
  });

  it("AC-3C-27: Anthropic クライアントは baseURL https://api.anthropic.com で生成し、ANTHROPIC_BASE_URL を無視する", async () => {
    const key = uniq("sk-ant-api03-");
    seed("anthropic", { anthropic: { apiKey: key } });
    await withProcessEnv({ ANTHROPIC_BASE_URL: "https://gateway.example.test/anthropic" }, async () => {
      await callComplete();
    });
    expect(sdk.ctorCalls.length).toBeGreaterThan(0);
    for (const c of sdk.ctorCalls) expect(c.baseURL).toBe("https://api.anthropic.com");
    expect(sdk.ctorCalls.at(-1)?.apiKey).toBe(key);
  });

  it("AC-3C-28: 保存済み Anthropic キーを変更すると、次の呼び出しから新しいキーのクライアントを使う", async () => {
    const k1 = uniq("sk-ant-api03-");
    const k2 = uniq("sk-ant-api03-");
    seed("anthropic", { anthropic: { apiKey: k1 } });
    await callComplete();
    expect(sdk.ctorCalls.at(-1)?.apiKey).toBe(k1);
    expect((await putLlm({ providers: { anthropic: { apiKey: k2 } } })).status).toBe(200);
    await callComplete();
    expect(sdk.ctorCalls.at(-1)?.apiKey).toBe(k2);
    expect(sdk.create).toHaveBeenCalledTimes(2);
  });

  it("AC-3C-29: アクティブが anthropic でキーが無いとき、getClient と complete は ANTHROPIC_API_KEY を含むエラーを投げる", async () => {
    expect(() => claudeMod.getClient()).toThrow(/ANTHROPIC_API_KEY/);
    const e = await rejection(callComplete());
    expect(e).toBeDefined();
    expect(String((e as Error).message)).toContain("ANTHROPIC_API_KEY");
    expect(sdk.create).not.toHaveBeenCalled();
  });

  const HASKEY_CASES: Array<[Pid, "file" | "env" | "none"]> = PIDS.flatMap((p) =>
    (["file", "env", "none"] as const).map((s) => [p, s] as [Pid, "file" | "env" | "none"]),
  );
  it.each(HASKEY_CASES)("AC-3C-30: hasKey はアクティブプロバイダのキー有無だけを返す (%s / %s)", async (p, src) => {
    const per: Partial<Record<Pid, PerProvider>> = {};
    for (const q of PIDS) if (q !== p) per[q] = { apiKey: K[q] }; // 他プロバイダは常にキーあり
    if (src === "file") per[p] = { apiKey: K[p] };
    seed(p, per);
    if (src === "env") setEnvKey(p, KENV[p]);
    expect(claudeMod.hasKey()).toBe(src !== "none");
  });

  it("AC-3C-31: claude.ts と llm-provider.ts の TruncatedError は同一クラスである", () => {
    expect(claudeMod.TruncatedError).toBeDefined();
    expect(claudeMod.TruncatedError).toBe(providerMod.TruncatedError);
  });

  // ───── OpenAI ─────
  const seedOai = (): void => seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });

  it("AC-3C-32: openai: complete は chat/completions へ Bearer 認証・redirect error で POST し、system と user を messages に入れる", async () => {
    seedOai();
    respondJson(200, oaiJson("RESULT-32"));
    const out = await callComplete({ system: "SYS-32", user: "USER-32" });
    expect(textOf(out)).toBe("RESULT-32");
    const calls = fetchCalls();
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c.url).toBe(OAI_URL);
    expect(c.method).toBe("POST");
    expect(c.headers.authorization).toBe(`Bearer ${K.openai}`);
    expect(c.init.redirect).toBe("error");
    expect(c.body.model).toBe(MODEL.openai);
    expect(c.body.stream).not.toBe(true);
    expect(c.body.messages[0]).toEqual({ role: "system", content: "SYS-32" });
    expect(c.body.messages[1]).toEqual({ role: "user", content: "USER-32" });
  });

  it("AC-3C-33: openai: max_tokens と max_completion_tokens を送らない", async () => {
    seedOai();
    respondJson(200, oaiJson("x"));
    await callComplete();
    respondSse([oaiEvent("x"), oaiEvent(undefined, "stop"), OAI_DONE]);
    await callStream();
    for (const c of fetchCalls()) {
      expect(c.body, c.url).not.toHaveProperty("max_tokens");
      expect(c.body, c.url).not.toHaveProperty("max_completion_tokens");
    }
  });

  it("AC-3C-34: openai: 画像は添付順の image_url(data URL)の後に text を置く", async () => {
    seedOai();
    respondJson(200, oaiJson("x"));
    await callComplete({ user: "USER-34", images: [img("image/png", "QUJD"), img("image/jpeg", "REVG")] });
    const content = fetchCalls()[0].body.messages.at(-1).content;
    expect(content).toHaveLength(3);
    expect(content[0]).toMatchObject({ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } });
    expect(content[1]).toMatchObject({ type: "image_url", image_url: { url: "data:image/jpeg;base64,REVG" } });
    expect(content[2]).toEqual({ type: "text", text: "USER-34" });
  });

  it("AC-3C-35: openai: finish_reason が length のとき TruncatedError を投げ、allowTruncated なら本文を返す", async () => {
    seedOai();
    respondJson(200, oaiJson("PART", "length"));
    await expect(callComplete()).rejects.toBeInstanceOf(providerMod.TruncatedError);
    expect(textOf(await callComplete({ allowTruncated: true }))).toBe("PART");
    respondSse([oaiEvent("PA"), oaiEvent("RT"), oaiEvent(undefined, "length"), OAI_DONE]);
    await expect(callStream()).rejects.toBeInstanceOf(providerMod.TruncatedError);
    expect(textOf(await callStream({ allowTruncated: true }))).toBe("PART");
  });

  it("AC-3C-36: openai: streamComplete は SSE の delta.content を連結して返し、[DONE] で終わる", async () => {
    seedOai();
    respondSse([oaiEvent("Hel"), oaiEvent("lo"), oaiEvent(undefined, "stop"), OAI_DONE]);
    const out = await callStream();
    expect(textOf(out)).toBe("Hello");
    const c = fetchCalls()[0];
    expect(c.url).toBe(OAI_URL);
    expect(c.body.stream).toBe(true);
    expect(c.init.redirect).toBe("error");
  });

  const SPLIT_SIZES = [1, 2, 5, 7];
  it.each(SPLIT_SIZES)("AC-3C-37: openai: SSE の行・JSON・マルチバイト文字がチャンク境界で分割されても復元する (%i バイトずつ)", async (size) => {
    seedOai();
    const full = ENC.encode(oaiEvent("こんにちは") + oaiEvent("世界🌏") + oaiEvent(undefined, "stop") + OAI_DONE);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < full.length; i += size) chunks.push(full.slice(i, i + size));
    respondSse(chunks);
    expect(textOf(await callStream())).toBe("こんにちは世界🌏");
  });

  it("AC-3C-37: openai: CRLF・コメント行・空行を含む SSE も復元する", async () => {
    seedOai();
    const crlf = (s: string): string => s.replace(/\n/g, "\r\n");
    respondSse([
      ": keep-alive\r\n\r\n",
      "\r\n",
      crlf(oaiEvent("A")),
      ": comment between events\r\n",
      crlf(oaiEvent("B")),
      crlf(oaiEvent(undefined, "stop")),
      crlf(OAI_DONE),
    ]);
    expect(textOf(await callStream())).toBe("AB");
  });

  async function runProgress(spacingMs: number): Promise<{ progress: Array<{ chars: number; tail: string }>; out: string; full: string }> {
    seedOai();
    const s = controlledStream();
    mockFetchStream(s);
    const progress: Array<{ chars: number; tail: string }> = [];
    const parts = ["a", "b", "c", "d"].map((c) => c.repeat(100));
    vi.useFakeTimers({ toFake: ["Date", "performance", "hrtime"] });
    try {
      const p = callStream({ onProgress: (x) => progress.push({ chars: x.chars, tail: x.tail }) });
      await waitFor(() => fetchMock.mock.calls.length > 0, "fetch");
      for (const part of parts) {
        s.push(oaiEvent(part));
        await settle();
        if (spacingMs > 0) vi.advanceTimersByTime(spacingMs);
      }
      s.push(oaiEvent(undefined, "stop"));
      s.push(OAI_DONE);
      s.end();
      const out = await p;
      return { progress, out: textOf(out), full: parts.join("") };
    } finally {
      vi.useRealTimers();
    }
  }

  it("AC-3C-38: openai: onProgress は 150ms 間隔で間引き、最後に全文の chars と末尾 120 文字の tail を通知する (連続到着)", async () => {
    const { progress, out, full } = await runProgress(0);
    expect(out).toBe(full);
    expect(progress.length).toBeGreaterThanOrEqual(1);
    expect(progress.length).toBeLessThanOrEqual(2); // 間引かれている(先頭 + 終了時 flush まで)
    const last = progress.at(-1)!;
    expect(last.chars).toBe(full.length);
    expect(last.tail).toBe(full.slice(-120));
  });

  it("AC-3C-38: openai: 150ms 以上空いて届くチャンクは個別に通知され、chars は単調に増える (間隔 200ms)", async () => {
    const { progress, out, full } = await runProgress(200);
    expect(out).toBe(full);
    expect(progress.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < progress.length; i++) expect(progress[i].chars).toBeGreaterThanOrEqual(progress[i - 1].chars);
    const last = progress.at(-1)!;
    expect(last.chars).toBe(full.length);
    expect(last.tail).toBe(full.slice(-120));
  });

  it("AC-3C-39: openai: finish_reason を受け取る前にストリームが切れたら STREAM_INTERRUPTED を投げ、部分テキストを返さない", async () => {
    seedOai();
    respondSse([oaiEvent("partial text")]);
    await expectLlmError(callStream(), "STREAM_INTERRUPTED");
    respondSse([oaiEvent("partial text")]);
    await expectLlmError(callStream({ allowTruncated: true }), "STREAM_INTERRUPTED");
  });

  it("AC-3C-40: openai: finish_reason が content_filter のとき CONTENT_BLOCKED を投げる", async () => {
    seedOai();
    respondJson(200, oaiJson("", "content_filter"));
    await expectLlmError(callComplete(), "CONTENT_BLOCKED");
    respondSse([oaiEvent("x"), oaiEvent(undefined, "content_filter"), OAI_DONE]);
    await expectLlmError(callStream(), "CONTENT_BLOCKED");
  });

  it("AC-3C-41: openai: 開始前に abort 済みなら fetch を呼ばず AbortError を投げる", async () => {
    seedOai();
    const ac = new AbortController();
    ac.abort();
    await expectAbort(callComplete({ signal: ac.signal }));
    await expectAbort(callStream({ signal: ac.signal }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("AC-3C-42: openai: ストリーム中に abort すると AbortError で終了し、応答の読み取りを中止する", async () => {
    seedOai();
    const s = controlledStream();
    mockFetchStream(s);
    const ac = new AbortController();
    const p = callStream({ signal: ac.signal });
    const pending = rejection(p);
    await waitFor(() => fetchMock.mock.calls.length > 0, "fetch");
    s.push(oaiEvent("first"));
    await settle();
    ac.abort();
    const e = await pending;
    expect(e).toBeDefined();
    expect((e as { name?: string }).name).toBe("AbortError");
    expect(s.state.aborted || s.state.cancelled).toBe(true);
  });

  const OAI_STATUS: Array<[number, string]> = [
    [401, "INVALID_KEY"],
    [403, "PERMISSION_DENIED"],
    [404, "MODEL_NOT_FOUND"],
    [429, "RATE_LIMITED"],
    [422, "BAD_REQUEST"],
    [500, "UPSTREAM"],
  ];
  it.each(OAI_STATUS)("AC-3C-43: openai: HTTP %i を %s に対応付ける", async (status, code) => {
    seedOai();
    respondJson(status, { error: { message: "UPSTREAM-BODY-43" } });
    const e = await expectLlmError(callComplete(), code);
    expect(e.message).not.toContain("UPSTREAM-BODY-43");
    expect(e.message).toMatch(/OpenAI/i);
  });
  it("AC-3C-43: openai: fetch 失敗(ネットワーク)を NETWORK に対応付ける", async () => {
    seedOai();
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expectLlmError(callComplete(), "NETWORK");
  });

  it("AC-3C-44: openai: 上流のエラー本文がキーを含んでも、例外の message と console 出力にキーも上流本文も現れない", async () => {
    seedOai();
    const phrase = "UPSTREAM-SECRET-PHRASE-44";
    respondJson(500, { error: { message: `${phrase} bad key ${K.openai} / Bearer ${K.openai}` } });
    const cap = captureConsole();
    try {
      const e = await expectLlmError(callComplete(), "UPSTREAM");
      const blob = `${e.message}\n${e.stack ?? ""}\n${cap.text()}`;
      expect(blob).not.toContain(K.openai);
      expect(blob).not.toContain(phrase);
      respondSse([oaiEvent("x")]);
      respondJson(500, { error: { message: `${phrase} ${K.openai}` } });
      const e2 = await expectLlmError(callStream(), "UPSTREAM");
      expect(`${e2.message}\n${cap.text()}`).not.toContain(K.openai);
      expect(`${e2.message}\n${cap.text()}`).not.toContain(phrase);
    } finally {
      cap.restore();
    }
  });

  // ───── Gemini ─────
  const seedGem = (): void => seed("gemini", { gemini: { apiKey: K.gemini, model: MODEL.gemini } });

  it("AC-3C-45: gemini: complete は v1beta/models/{model}:generateContent へ x-goog-api-key ヘッダで POST し、URL にキーを含めない", async () => {
    seedGem();
    respondJson(200, gemJson("RESULT-45"));
    expect(textOf(await callComplete())).toBe("RESULT-45");
    const calls = fetchCalls();
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c.url).toBe(GEM_GEN(MODEL.gemini));
    expect(c.url).not.toContain(K.gemini);
    expect(c.url).not.toMatch(/[?&]key=/);
    expect(c.method).toBe("POST");
    expect(c.headers["x-goog-api-key"]).toBe(K.gemini);
    expect(c.init.redirect).toBe("error");
  });

  it("AC-3C-46: gemini: system は systemInstruction、画像は inlineData の後に text を置き、maxOutputTokens を送らない", async () => {
    seedGem();
    respondJson(200, gemJson("x"));
    await callComplete({ system: "SYS-46", user: "USER-46", images: [img("image/png", "QUJD"), img("image/webp", "REVG")] });
    const body = fetchCalls()[0].body;
    expect(body.systemInstruction).toEqual({ parts: [{ text: "SYS-46" }] });
    expect(body.contents).toHaveLength(1);
    expect(body.contents[0].role).toBe("user");
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: "image/png", data: "QUJD" } },
      { inlineData: { mimeType: "image/webp", data: "REVG" } },
      { text: "USER-46" },
    ]);
    expect(JSON.stringify(body)).not.toContain("maxOutputTokens");
  });

  it("AC-3C-47: gemini: image/gif を添付すると fetch を呼ばず IMAGE_UNSUPPORTED を投げる", async () => {
    seedGem();
    respondJson(200, gemJson("x"));
    await expectLlmError(callComplete({ images: [img("image/gif", "R0lGODlh")] }), "IMAGE_UNSUPPORTED");
    await expectLlmError(callStream({ images: [img("image/png", "QUJD"), img("image/gif", "R0lGODlh")] }), "IMAGE_UNSUPPORTED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("AC-3C-48: gemini: finishReason が MAX_TOKENS のとき TruncatedError を投げ、allowTruncated なら本文を返す", async () => {
    seedGem();
    respondJson(200, gemJson("PART", "MAX_TOKENS"));
    await expect(callComplete()).rejects.toBeInstanceOf(providerMod.TruncatedError);
    expect(textOf(await callComplete({ allowTruncated: true }))).toBe("PART");
    respondSse([gemEvent([{ text: "PA" }]), gemEvent([{ text: "RT" }], "MAX_TOKENS")]);
    await expect(callStream()).rejects.toBeInstanceOf(providerMod.TruncatedError);
    expect(textOf(await callStream({ allowTruncated: true }))).toBe("PART");
  });

  it("AC-3C-49: gemini: streamComplete は streamGenerateContent?alt=sse の text パートを連結し、thought パートを除外する", async () => {
    seedGem();
    respondSse([
      gemEvent([{ text: "THINKING-49", thought: true }, { text: "Hel" }]),
      gemEvent([{ text: "lo" }], "STOP"),
    ]);
    expect(textOf(await callStream())).toBe("Hello");
    const c = fetchCalls()[0];
    expect(c.url).toBe(GEM_STREAM(MODEL.gemini));
    expect(c.headers["x-goog-api-key"]).toBe(K.gemini);
    expect(c.url).not.toContain(K.gemini);
    expect(c.init.redirect).toBe("error");
  });

  it("AC-3C-50: gemini: finishReason を受け取る前にストリームが切れたら STREAM_INTERRUPTED を投げる", async () => {
    seedGem();
    respondSse([gemEvent([{ text: "partial" }])]);
    await expectLlmError(callStream(), "STREAM_INTERRUPTED");
    respondSse([gemEvent([{ text: "partial" }])]);
    await expectLlmError(callStream({ allowTruncated: true }), "STREAM_INTERRUPTED");
  });

  const GEM_BLOCKED: Array<[string, unknown]> = [
    ["finishReason SAFETY", gemJson("x", "SAFETY")],
    ["finishReason RECITATION", { candidates: [{ finishReason: "RECITATION" }] }],
    ["promptFeedback.blockReason", { promptFeedback: { blockReason: "SAFETY" } }],
  ];
  it.each(GEM_BLOCKED)("AC-3C-51: gemini: %s のとき CONTENT_BLOCKED を投げる", async (_label, body) => {
    seedGem();
    respondJson(200, body);
    await expectLlmError(callComplete(), "CONTENT_BLOCKED");
    respondSse([`data: ${JSON.stringify(body)}\n\n`]);
    await expectLlmError(callStream(), "CONTENT_BLOCKED");
  });

  it("AC-3C-52: gemini: 開始前とストリーム中の abort がどちらも AbortError になる", async () => {
    seedGem();
    const pre = new AbortController();
    pre.abort();
    await expectAbort(callComplete({ signal: pre.signal }));
    await expectAbort(callStream({ signal: pre.signal }));
    expect(fetchMock).not.toHaveBeenCalled();

    const s = controlledStream();
    mockFetchStream(s);
    const ac = new AbortController();
    const pending = rejection(callStream({ signal: ac.signal }));
    await waitFor(() => fetchMock.mock.calls.length > 0, "fetch");
    s.push(gemEvent([{ text: "first" }]));
    await settle();
    ac.abort();
    const e = await pending;
    expect(e).toBeDefined();
    expect((e as { name?: string }).name).toBe("AbortError");
    expect(s.state.aborted || s.state.cancelled).toBe(true);
  });

  const API_KEY_INVALID = {
    error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] },
  };
  const GEM_STATUS: Array<[string, number, unknown, string]> = [
    ["400 + API_KEY_INVALID", 400, API_KEY_INVALID, "INVALID_KEY"],
    ["403", 403, { error: { message: "UPSTREAM-BODY-53" } }, "PERMISSION_DENIED"],
    ["404", 404, { error: { message: "UPSTREAM-BODY-53" } }, "MODEL_NOT_FOUND"],
    ["429", 429, { error: { message: "UPSTREAM-BODY-53" } }, "RATE_LIMITED"],
    ["400(その他)", 400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "UPSTREAM-BODY-53" } }, "BAD_REQUEST"],
    ["500", 500, { error: { message: "UPSTREAM-BODY-53" } }, "UPSTREAM"],
  ];
  it.each(GEM_STATUS)("AC-3C-53: gemini: HTTP %s を対応するコードに対応付ける (%#)", async (_label, status, body, code) => {
    seedGem();
    respondJson(status, body);
    const e = await expectLlmError(callComplete(), code);
    expect(e.message).not.toContain("UPSTREAM-BODY-53");
    expect(e.message).toMatch(/Gemini/i);
  });

  const BASE_URL_VARS = ["OPENAI_BASE_URL", "OPENAI_API_BASE", "GEMINI_BASE_URL", "GOOGLE_GEMINI_BASE_URL"];
  it.each(BASE_URL_VARS)("AC-3C-54: %s を設定しても送信先 URL は変わらない", async (name) => {
    seedAllKeys("openai");
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).includes("generativelanguage") ? jsonRes(200, gemJson("g")) : jsonRes(200, oaiJson("o")),
    );
    await withProcessEnv({ [name]: "https://evil.example.test/v1" }, async () => {
      await callComplete({ provider: "openai" });
      await callComplete({ provider: "gemini" });
      await providerMod.verifyConnection({ provider: "openai" });
      await providerMod.verifyConnection({ provider: "gemini" });
    });
    const urls = fetchCalls().map((c) => c.url);
    expect(urls.length).toBeGreaterThanOrEqual(4);
    for (const u of urls) {
      expect(u).not.toContain("evil.example.test");
      expect(u.startsWith("https://api.openai.com/") || u.startsWith("https://generativelanguage.googleapis.com/"), u).toBe(true);
    }
  });

  const BAD_MODELS = ["a/b", "a?x=1", "gpt:4", "gpt 4", "../etc/passwd", "%2e%2e", "-lead", "a\nb", "a".repeat(129)];
  const BAD_MODEL_CASES: Array<[Pid, string]> = (["openai", "gemini"] as const).flatMap((p) =>
    BAD_MODELS.map((m) => [p, m] as [Pid, string]),
  );
  it.each(BAD_MODEL_CASES)("AC-3C-55: %s: 不正なモデル ID %j は INVALID_MODEL で拒否し、fetch を呼ばない", async (p, bad) => {
    seedAllKeys(p);
    respondJson(200, p === "openai" ? oaiJson("x") : gemJson("x"));
    await expectLlmError(callComplete({ provider: p, model: bad }), "INVALID_MODEL");
    const v = await providerMod.verifyConnection({ provider: p, model: bad });
    expect(v.ok).toBe(false);
    expect(v.code).toBe("INVALID_MODEL");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("AC-3C-56: opts.provider を指定すると、アクティブプロバイダと無関係にそのプロバイダへ送る", async () => {
    seedAllKeys("gemini");
    respondJson(200, oaiJson("x"));
    await callComplete({ provider: "openai" });
    let c = fetchCalls().at(-1)!;
    expect(c.url).toBe(OAI_URL);
    expect(c.headers.authorization).toBe(`Bearer ${K.openai}`);

    seedAllKeys("openai");
    respondJson(200, gemJson("x"));
    await callComplete({ provider: "gemini" });
    c = fetchCalls().at(-1)!;
    expect(c.url).toBe(GEM_GEN(MODEL.gemini));
    expect(c.headers["x-goog-api-key"]).toBe(K.gemini);

    seedAllKeys("openai");
    await callComplete({ provider: "anthropic" });
    expect(sdk.create).toHaveBeenCalledTimes(1);
  });

  const NON_ANTHROPIC: Pid[] = ["openai", "gemini"];
  it.each(NON_ANTHROPIC)("AC-3C-57: adaptive は anthropic 以外で無視され、リクエスト本文に thinking を含めない (%s)", async (p) => {
    seedAllKeys(p);
    respondJson(200, p === "openai" ? oaiJson("x") : gemJson("x"));
    await callComplete({ adaptive: true });
    respondSse(p === "openai" ? [oaiEvent("x"), oaiEvent(undefined, "stop"), OAI_DONE] : [gemEvent([{ text: "x" }], "STOP")]);
    await callStream({ adaptive: true });
    const calls = fetchCalls();
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(JSON.stringify(c.body).toLowerCase()).not.toContain("thinking");
  });

  it.each(NON_ANTHROPIC)("AC-3C-58: fetch による送信は自動リトライしない (%s)", async (p) => {
    seedAllKeys(p);
    respondJson(500, { error: { message: "boom" } });
    await expectLlmError(callComplete(), "UPSTREAM");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    respondJson(500, { error: { message: "boom" } });
    await expectLlmError(callStream(), "UPSTREAM");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expectLlmError(callComplete(), "NETWORK");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(PIDS)("AC-3C-59: verifyConnection は anthropic で models.retrieve、openai・gemini でモデル取得 GET を使い、成功時 ok true を返す (%s)", async (p) => {
    seedAllKeys(p);
    fetchMock.mockImplementation(async () => jsonRes(200, { id: MODEL[p], name: MODEL[p] }));
    const v = await providerMod.verifyConnection({ provider: p });
    expect(v).toMatchObject({ ok: true, provider: p, model: MODEL[p] });
    if (p === "anthropic") {
      expect(sdk.retrieve).toHaveBeenCalledTimes(1);
      expect(sdk.retrieve.mock.calls[0][0]).toBe(MODEL.anthropic);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sdk.ctorCalls.at(-1)?.apiKey).toBe(K.anthropic);
      expect(sdk.ctorCalls.at(-1)?.baseURL).toBe("https://api.anthropic.com");
    } else {
      const calls = fetchCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe("GET");
      expect(calls[0].init.redirect).toBe("error");
      if (p === "openai") {
        expect(calls[0].url).toBe(OAI_MODEL_URL(MODEL.openai));
        expect(calls[0].headers.authorization).toBe(`Bearer ${K.openai}`);
      } else {
        expect(calls[0].url).toBe(GEM_MODEL_URL(MODEL.gemini));
        expect(calls[0].headers["x-goog-api-key"]).toBe(K.gemini);
        expect(calls[0].url).not.toContain(K.gemini);
      }
    }
  });

  type FailKind = "INVALID_KEY" | "MODEL_NOT_FOUND" | "RATE_LIMITED" | "NETWORK";
  const FAIL_STATUS: Record<Exclude<FailKind, "NETWORK">, number> = { INVALID_KEY: 401, MODEL_NOT_FOUND: 404, RATE_LIMITED: 429 };
  function injectFailure(p: Pid, kind: FailKind): void {
    if (p === "anthropic") {
      if (kind === "NETWORK") sdk.retrieve.mockRejectedValue(new sdk.APIConnectionError());
      else sdk.retrieve.mockRejectedValue(new sdk.APIError(FAIL_STATUS[kind], "UPSTREAM-BODY-60"));
      return;
    }
    if (kind === "NETWORK") {
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    } else if (p === "gemini" && kind === "INVALID_KEY") {
      fetchMock.mockImplementation(async () => jsonRes(400, API_KEY_INVALID));
    } else {
      fetchMock.mockImplementation(async () => jsonRes(FAIL_STATUS[kind], { error: { message: "UPSTREAM-BODY-60" } }));
    }
  }
  const FAIL_CASES: Array<[Pid, FailKind]> = PIDS.flatMap((p) =>
    (["INVALID_KEY", "MODEL_NOT_FOUND", "RATE_LIMITED", "NETWORK"] as const).map((k) => [p, k] as [Pid, FailKind]),
  );
  it.each(FAIL_CASES)("AC-3C-60: verifyConnection は失敗を例外にせず、ok false とコードで返す (%s / %s)", async (p, kind) => {
    seedAllKeys(p);
    injectFailure(p, kind);
    const v = await providerMod.verifyConnection({ provider: p });
    expect(v.ok).toBe(false);
    expect(v.provider).toBe(p);
    expect(v.code).toBe(kind);
    expect(typeof v.error).toBe("string");
    expect((v.error ?? "").length).toBeGreaterThan(0);
    expect(v.error).not.toContain("UPSTREAM-BODY-60");
    expect(v.error).not.toContain(K[p]);
  });

  it.each(PIDS)("AC-3C-61: verifyConnection はキーが無いとき外部へ通信せず NO_KEY を返す (%s)", async (p) => {
    seed(p, { [p]: { model: MODEL[p] } });
    const v = await providerMod.verifyConnection({ provider: p });
    expect(v).toMatchObject({ ok: false, provider: p, code: "NO_KEY" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sdk.retrieve).not.toHaveBeenCalled();
  });

  it("AC-3C-62: verifyConnection は 15 秒応答が無いとき TIMEOUT を返す", async () => {
    seedAllKeys("openai");
    mockFetchHang();
    sdk.retrieve.mockImplementation(
      (_m: unknown, opts?: { signal?: AbortSignal; timeout?: number }) =>
        new Promise((_res, rej) => {
          opts?.signal?.addEventListener("abort", () => rej(opts.signal?.reason ?? new DOMException("aborted", "AbortError")), { once: true });
          if (typeof opts?.timeout === "number") {
            setTimeout(() => rej(Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" })), opts.timeout);
          }
        }),
    );
    const t0 = Date.now();
    const results = await Promise.all(PIDS.map((p) => providerMod.verifyConnection({ provider: p })));
    const elapsed = Date.now() - t0;
    for (const [i, v] of results.entries()) {
      expect(v.ok, PIDS[i]).toBe(false);
      expect(v.code, PIDS[i]).toBe("TIMEOUT");
    }
    expect(elapsed).toBeGreaterThanOrEqual(14_000);
    expect(elapsed).toBeLessThan(25_000);
  }, 40_000);

  it.each(PIDS)("AC-3C-63: verifyConnection に候補キーを渡すとそのキーで検証し、設定ファイルを変更しない (%s)", async (p) => {
    const cand = candKey(p);
    fetchMock.mockImplementation(async () => jsonRes(200, { id: MODEL[p] }));

    // 設定ファイルが無い場合
    expect(existsSync(settingsPath)).toBe(false);
    const v1 = await providerMod.verifyConnection({ provider: p, model: MODEL[p], apiKey: cand });
    expect(v1.ok).toBe(true);
    expect(existsSync(settingsPath)).toBe(false);

    // 保存済みキーがある場合
    seed(p, { [p]: { apiKey: K[p], model: MODEL[p] } });
    const before = readText();
    const cand2 = candKey(p);
    const v2 = await providerMod.verifyConnection({ provider: p, apiKey: cand2 });
    expect(v2.ok).toBe(true);
    expect(readText()).toBe(before);
    expect(readText()).not.toContain(cand2);

    if (p === "anthropic") {
      expect(sdk.retrieve).toHaveBeenCalledTimes(2);
      const keys = sdk.ctorCalls.map((c) => c.apiKey);
      expect(keys).toContain(cand);
      expect(keys).toContain(cand2);
      expect(keys).not.toContain(K.anthropic);
    } else {
      const calls = fetchCalls();
      expect(calls).toHaveLength(2);
      const auth = (c: FCall): string => (p === "openai" ? c.headers.authorization : c.headers["x-goog-api-key"]);
      const wrap = (k: string): string => (p === "openai" ? `Bearer ${k}` : k);
      expect(auth(calls[0])).toBe(wrap(cand));
      expect(auth(calls[1])).toBe(wrap(cand2));
    }
  });
});

// ═════════════════════════ 9.3 HTTP API ═════════════════════════

describe("Phase 3-C HTTP API", () => {
  it("AC-3C-64: GET /api/settings/llm は 3 プロバイダの model・hasKey・keySource と storage を返す", async () => {
    seed("anthropic", { anthropic: { apiKey: K.anthropic, model: "claude-file-1" } });
    setEnvKey("openai", KENV.openai);
    const r = await getView();
    expect(r.status, r.text).toBe(200);
    expect(r.json.activeProvider).toBe("anthropic");
    const p = r.json.providers;
    expect(Object.keys(p).sort()).toEqual([...PIDS].sort());
    for (const id of PIDS) {
      expect(p[id].label).toBe(LABEL[id]);
      expect(p[id].envVar).toBe(ENV_VAR[id]);
      expect(typeof p[id].model).toBe("string");
      expect(typeof p[id].defaultModel).toBe("string");
      expect(typeof p[id].hasKey).toBe("boolean");
    }
    expect(p.anthropic).toMatchObject({ keySource: "file", hasKey: true, model: "claude-file-1", modelSource: "file" });
    expect(p.openai).toMatchObject({ keySource: "env", hasKey: true, modelSource: "default", model: modelsMod.DEFAULT_PROVIDER_MODELS.openai });
    expect(p.gemini).toMatchObject({ keySource: "none", hasKey: false, modelSource: "default", model: modelsMod.DEFAULT_PROVIDER_MODELS.gemini });
    expect(r.json.storage.status).toBe("ok");
    expect(typeof r.json.storage.displayPath).toBe("string");
  });

  it("AC-3C-65: GET の応答本文に、保存済みキーも env のキーも apiKey プロパティも含まれない", async () => {
    seedAllKeys("anthropic");
    for (const p of PIDS) setEnvKey(p, KENV[p]);
    const r = await getView();
    expect(r.status).toBe(200);
    for (const p of PIDS) {
      for (const k of [K[p], KENV[p]]) {
        expect(r.text, p).not.toContain(k);
        expect(r.text, p).not.toContain(k.slice(-6));
        expect(r.text, p).not.toContain(k.slice(0, 14));
      }
    }
    expect(r.text).not.toMatch(/apiKey/i);
    const put = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    expect(put.text).not.toContain(K.openai);
    expect(put.text).not.toMatch(/apiKey/i);
  });

  itHome("AC-3C-66: storage.displayPath はホームディレクトリを ~ に置き換え、絶対ホームパスを含まない [home]", async () => {
    const dir = mkdtempSync(join(homedir(), ".uim-3c-"));
    try {
      process.env.UIM_LLM_SETTINGS_PATH = join(dir, "llm-settings.json");
      const r = await getView();
      expect(r.status, r.text).toBe(200);
      expect(r.json.storage.displayPath.startsWith("~")).toBe(true);
      expect(r.json.storage.displayPath).toContain("llm-settings.json");
      expect(r.text).not.toContain(homedir());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC-3C-67: PUT で activeProvider を切り替えると保存され、GET と /api/status に反映される", async () => {
    seedAllKeys("anthropic");
    const r = await putLlm({ activeProvider: "openai" });
    expect(r.status, r.text).toBe(200);
    expect(r.json.activeProvider).toBe("openai");
    expect(readJson().activeProvider).toBe("openai");
    expect((await getView()).json.activeProvider).toBe("openai");
    const st = await api("GET", "/api/status");
    expect(st.status, st.text).toBe(200);
    expect(st.json.provider).toBe("openai");
    expect(st.json.model).toBe(MODEL.openai);
  });

  it("AC-3C-68: PUT で apiKey を保存すると hasKey true・keySource file になり、応答にキーを含まない", async () => {
    const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    expect(r.status, r.text).toBe(200);
    expect(r.json.providers.openai).toMatchObject({ hasKey: true, keySource: "file" });
    expect(r.text).not.toContain(K.openai);
    expect(readJson().providers.openai.apiKey).toBe(K.openai);
    expect((await getView()).json.providers.openai).toMatchObject({ hasKey: true, keySource: "file" });
  });

  it("AC-3C-69: PUT で apiKey null を送ると保存済みキーが消える", async () => {
    seed("anthropic", { gemini: { apiKey: K.gemini } });
    const r = await putLlm({ providers: { gemini: { apiKey: null } } });
    expect(r.status, r.text).toBe(200);
    expect(r.json.providers.gemini).toMatchObject({ hasKey: false, keySource: "none" });
    expect(readText()).not.toContain(K.gemini);
  });

  it("AC-3C-70: PUT で model を保存でき、null で既定モデルへ戻る", async () => {
    const r = await putLlm({ providers: { gemini: { model: "gem-custom-1" } } });
    expect(r.status, r.text).toBe(200);
    expect(r.json.providers.gemini).toMatchObject({ model: "gem-custom-1", modelSource: "file" });
    const r2 = await putLlm({ providers: { gemini: { model: null } } });
    expect(r2.status, r2.text).toBe(200);
    expect(r2.json.providers.gemini).toMatchObject({ model: modelsMod.DEFAULT_PROVIDER_MODELS.gemini, modelSource: "default" });
  });

  const BAD_PUTS: Array<[string, unknown, string[]]> = [
    ["未知プロバイダ(activeProvider)", { activeProvider: "mistral" }, ["INVALID_PROVIDER"]],
    ["activeProvider が数値", { activeProvider: 5 }, ["INVALID_PROVIDER", "INVALID_BODY"]],
    ["未知プロバイダ(providers)", { providers: { mistral: { model: "m-1" } } }, ["INVALID_PROVIDER", "UNKNOWN_FIELD"]],
    ["未知フィールド(トップ)", { foo: 1 }, ["UNKNOWN_FIELD"]],
    ["未知フィールド(プロバイダ内)", { providers: { openai: { foo: 1 } } }, ["UNKNOWN_FIELD"]],
    ["baseUrl(トップ)", { baseUrl: "https://evil.example" }, ["UNKNOWN_FIELD"]],
    ["baseUrl(プロバイダ内)", { providers: { openai: { baseUrl: "https://evil.example" } } }, ["UNKNOWN_FIELD"]],
    ["endpoint", { providers: { gemini: { endpoint: "https://evil.example" } } }, ["UNKNOWN_FIELD"]],
    ["url", { url: "https://evil.example" }, ["UNKNOWN_FIELD"]],
    ["apiKey 空文字", { providers: { openai: { apiKey: "" } } }, ["INVALID_API_KEY"]],
    ["apiKey 空白含み", { providers: { openai: { apiKey: "sk-proj-has space-1234" } } }, ["INVALID_API_KEY"]],
    ["apiKey 制御文字", { providers: { openai: { apiKey: "sk-proj-ctrl\u0007char-1234" } } }, ["INVALID_API_KEY"]],
    ["apiKey 513 文字", { providers: { openai: { apiKey: "k".repeat(513) } } }, ["INVALID_API_KEY"]],
    ["apiKey プレースホルダ", { providers: { anthropic: { apiKey: "sk-ant-xxxxxxxxxxxx" } } }, ["INVALID_API_KEY"]],
    ["apiKey 短すぎ", { providers: { openai: { apiKey: "short12" } } }, ["INVALID_API_KEY"]],
    ["apiKey が数値", { providers: { openai: { apiKey: 12345678 } } }, ["INVALID_API_KEY", "INVALID_BODY"]],
    ["model スラッシュ", { providers: { openai: { model: "a/b" } } }, ["INVALID_MODEL"]],
    ["model 空文字", { providers: { openai: { model: "" } } }, ["INVALID_MODEL"]],
    ["model 先頭ハイフン", { providers: { gemini: { model: "-x" } } }, ["INVALID_MODEL"]],
    ["model が数値", { providers: { openai: { model: 5 } } }, ["INVALID_MODEL", "INVALID_BODY"]],
    ["providers が配列", { providers: [] }, ["INVALID_BODY"]],
    ["配列本文", [], ["INVALID_BODY"]],
    ["文字列本文", '"text"', ["INVALID_BODY"]],
    ["null 本文", null, ["INVALID_BODY"]],
  ];
  it.each(BAD_PUTS)("AC-3C-71: PUT の不正な入力は 400 と対応するコードを返し、設定ファイルを変更しない (%s)", async (_label, body, codes) => {
    seed("anthropic", { anthropic: { apiKey: K.anthropic } });
    const before = readText();
    const r = await putLlm(body);
    expect(r.status, r.text).toBe(400);
    expect(codes, r.text).toContain(r.json?.code);
    expect(typeof r.json?.error).toBe("string");
    expect(readText()).toBe(before);
    expect(readdirSync(tmp)).toEqual(["llm-settings.json"]);
  });

  it("AC-3C-72: PUT の壊れた JSON は 400 INVALID_JSON を返す", async () => {
    const r = await putLlm("{not json");
    expect(r.status, r.text).toBe(400);
    expect(r.json.code).toBe("INVALID_JSON");
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("AC-3C-73: PUT の 400 応答は、送信された apiKey の値を含まない", async () => {
    const secret = "SECRETVALUE-sk-proj-9z8y7x6w5v4u";
    const bodies: unknown[] = [
      { providers: { openai: { apiKey: `bad key with spaces ${secret}` } } },
      { providers: { openai: { apiKey: secret, baseUrl: "https://evil.example" } } },
      { providers: { mistral: { apiKey: secret } } },
      `{"providers":{"openai":{"apiKey":"${secret}`,
    ];
    for (const b of bodies) {
      const r = await putLlm(b);
      expect(r.status, r.text).toBe(400);
      expect(r.text).not.toContain(secret);
      expect(r.text).not.toContain("9z8y7x6w5v4u");
    }
  });

  it("AC-3C-74: PUT は Content-Type が application/json でなければ 415 を返す", async () => {
    const body = JSON.stringify({ activeProvider: "openai" });
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const r = await putLlm(body, { "content-type": ct });
      expect(r.status, ct).toBe(415);
    }
    expect(existsSync(settingsPath)).toBe(false);
    const v = await postVerify("{}", { "content-type": "text/plain" });
    expect(v.status).toBe(415);
  });

  const BAD_ORIGINS = ["http://evil.example", "null", "https://localhost:5174", "http://localhost:9999", "http://app.localhost:5174"];
  it.each(BAD_ORIGINS)("AC-3C-75: PUT と verify は、許可していない Origin(%s)からの要求に 403 を返す", async (origin) => {
    seed("anthropic", { anthropic: { apiKey: K.anthropic } });
    const before = readText();
    const put = await putLlm({ activeProvider: "openai" }, { origin });
    expect(put.status, put.text).toBe(403);
    const ver = await postVerify({ provider: "openai" }, { origin });
    expect(ver.status, ver.text).toBe(403);
    expect(readText()).toBe(before);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("AC-3C-76: PUT の本文が 16 KiB を超えると 413 BODY_TOO_LARGE を返す", async () => {
    const big = JSON.stringify({ providers: { openai: { model: "m-1" } }, pad: "x".repeat(17_000) });
    expect(big.length).toBeGreaterThan(16 * 1024);
    const r = await putLlm(big);
    expect(r.status, r.text.slice(0, 200)).toBe(413);
    expect(r.json.code).toBe("BODY_TOO_LARGE");
    expect(existsSync(settingsPath)).toBe(false);
  });

  itSymlink("AC-3C-77: 保存に失敗したとき 500 とコードを返し、応答に絶対パスを含まない [symlink]", async () => {
    const real = join(tmp, "real.json");
    writeFileSync(real, "{}", { mode: 0o600 });
    symlinkSync(real, settingsPath);
    const r = await putLlm({ providers: { openai: { apiKey: K.openai } } });
    expect(r.status, r.text).toBe(500);
    expect(typeof r.json.code).toBe("string");
    expect(r.text).not.toContain(tmp);
    expect(r.text).not.toContain(settingsPath);
    expect(r.text).not.toContain(real);
    expect(r.text).not.toContain(K.openai);
  });

  it("AC-3C-78: POST verify は成功時 200 ok true と provider・model を返す", async () => {
    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    fetchMock.mockImplementation(async () => jsonRes(200, { id: MODEL.openai }));
    const r = await postVerify({ provider: "openai" });
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ ok: true, provider: "openai", model: MODEL.openai });
    const r2 = await postVerify({});
    expect(r2.status, r2.text).toBe(200);
    expect(r2.json).toMatchObject({ ok: true, provider: "openai", model: MODEL.openai });
  });

  it("AC-3C-79: POST verify は上流の失敗を 200 ok false とコードで返す", async () => {
    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    respondJson(401, { error: { message: "UPSTREAM-BODY-79" } });
    const r = await postVerify({ provider: "openai" });
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ ok: false, provider: "openai", code: "INVALID_KEY" });
    expect(typeof r.json.error).toBe("string");
    expect(r.text).not.toContain("UPSTREAM-BODY-79");
  });

  const VERIFY_BAD: Array<[string, unknown]> = [
    ["url", { url: "https://169.254.169.254/" }],
    ["baseUrl", { provider: "openai", baseUrl: "https://evil.example" }],
    ["endpoint", { provider: "gemini", endpoint: "https://evil.example" }],
    ["未知フィールド", { provider: "openai", foo: 1 }],
  ];
  it.each(VERIFY_BAD)("AC-3C-80: POST verify は %s を含む本文を 400 UNKNOWN_FIELD で拒否し、外部へ通信しない", async (_label, body) => {
    seedAllKeys("openai");
    const r = await postVerify(body);
    expect(r.status, r.text).toBe(400);
    expect(r.json.code).toBe("UNKNOWN_FIELD");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sdk.retrieve).not.toHaveBeenCalled();
  });

  it("AC-3C-81: POST verify に未保存の apiKey を渡しても、設定ファイルは変わらない", async () => {
    const cand = candKey("openai");
    fetchMock.mockImplementation(async () => jsonRes(200, { id: MODEL.openai }));
    const r1 = await postVerify({ provider: "openai", model: MODEL.openai, apiKey: cand });
    expect(r1.status, r1.text).toBe(200);
    expect(r1.json.ok).toBe(true);
    expect(fetchCalls()[0].headers.authorization).toBe(`Bearer ${cand}`);
    expect(existsSync(settingsPath)).toBe(false);

    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    const before = readText();
    const cand2 = candKey("openai");
    const r2 = await postVerify({ provider: "openai", apiKey: cand2 });
    expect(r2.status, r2.text).toBe(200);
    expect(readText()).toBe(before);
    expect(r2.text).not.toContain(cand2);
  });

  it("AC-3C-82: verify の実行中に 2 本目を送ると 429 VERIFY_BUSY を返す", async () => {
    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    const hold: { release: ((r: Response) => void) | null } = { release: null };
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((res) => {
          hold.release = res;
        }),
    );
    fetchMock.mockImplementation(async () => jsonRes(200, { id: MODEL.openai }));
    const first = postVerify({ provider: "openai" });
    await waitFor(() => hold.release !== null, "1 本目が fetch に到達");
    const second = await postVerify({ provider: "openai" });
    expect(second.status, second.text).toBe(429);
    expect(second.json.code).toBe("VERIFY_BUSY");
    hold.release?.(jsonRes(200, { id: MODEL.openai }));
    const r1 = await first;
    expect(r1.status, r1.text).toBe(200);
    expect(r1.json.ok).toBe(true);
    const third = await postVerify({ provider: "openai" });
    expect(third.status, third.text).toBe(200);
  });

  it("AC-3C-83: verify の失敗応答と console 出力に API キーが含まれない", async () => {
    const cand = candKey("openai");
    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    const phrase = "UPSTREAM-SECRET-PHRASE-83";
    respondJson(401, { error: { message: `${phrase} invalid key ${cand} ${K.openai}` } });
    const cap = captureConsole();
    try {
      const r = await postVerify({ provider: "openai", apiKey: cand });
      expect(r.status, r.text).toBe(200);
      expect(r.json.ok).toBe(false);
      const blob = `${r.text}\n${cap.text()}`;
      for (const s of [cand, K.openai, phrase]) expect(blob).not.toContain(s);
      fetchMock.mockRejectedValue(new TypeError(`fetch failed for ${cand}`));
      const r2 = await postVerify({ provider: "openai", apiKey: cand });
      expect(`${r2.text}\n${cap.text()}`).not.toContain(cand);
    } finally {
      cap.restore();
    }
  });

  it("AC-3C-84: /api/status は provider と model を返し、hasKey はアクティブプロバイダに追従する", async () => {
    seed("openai", { anthropic: { apiKey: K.anthropic } });
    let st = await api("GET", "/api/status");
    expect(st.status, st.text).toBe(200);
    expect(st.json).toMatchObject({ provider: "openai", hasKey: false, model: modelsMod.DEFAULT_PROVIDER_MODELS.openai });
    setEnvKey("openai", KENV.openai);
    st = await api("GET", "/api/status");
    expect(st.json).toMatchObject({ provider: "openai", hasKey: true });
    seed("gemini", { anthropic: { apiKey: K.anthropic }, openai: { apiKey: K.openai } });
    setEnvKey("openai", "");
    st = await api("GET", "/api/status");
    expect(st.json).toMatchObject({ provider: "gemini", hasKey: false, model: modelsMod.DEFAULT_PROVIDER_MODELS.gemini });
    seed("anthropic", { anthropic: { apiKey: K.anthropic } });
    st = await api("GET", "/api/status");
    expect(st.json).toMatchObject({ provider: "anthropic", hasKey: true, model: mutableEnv.editModel });
  });

  it("AC-3C-85: PUT の直後の /api/status は、再起動なしで新しい hasKey と provider を返す", async () => {
    expect((await api("GET", "/api/status")).json.hasKey).toBe(false);
    expect((await putLlm({ providers: { anthropic: { apiKey: K.anthropic } } })).status).toBe(200);
    expect((await api("GET", "/api/status")).json).toMatchObject({ provider: "anthropic", hasKey: true });
    expect((await putLlm({ activeProvider: "openai" })).status).toBe(200);
    expect((await api("GET", "/api/status")).json).toMatchObject({ provider: "openai", hasKey: false });
    expect((await putLlm({ providers: { openai: { apiKey: K.openai } } })).status).toBe(200);
    expect((await api("GET", "/api/status")).json).toMatchObject({ provider: "openai", hasKey: true });
  });

  it("AC-3C-86: GET /api/health は ok・hasKey・provider だけを返す", async () => {
    seed("gemini", { gemini: { apiKey: K.gemini } });
    const r = await api("GET", "/api/health");
    expect(r.status, r.text).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(["hasKey", "ok", "provider"]);
    expect(r.json).toEqual({ ok: true, hasKey: true, provider: "gemini" });
  });

  it("AC-3C-87: GET /health は従来どおり text の ok を返す", async () => {
    const res = await Promise.resolve(app.request(BASE + "/health"));
    expect(res.status).toBe(200);
    expect((await res.text()).trim()).toBe("ok");
  });

  it.each(PIDS)("AC-3C-88: /api/models は anthropic のとき従来の一覧、openai・gemini のとき設定モデル 1 件を返す (%s)", async (p) => {
    const listOf = (j: any): Array<{ id: string; label: string; note?: string }> => (Array.isArray(j) ? j : j.models);
    if (p === "anthropic") {
      seed("anthropic", {});
      const r = await api("GET", "/api/models");
      expect(r.status, r.text).toBe(200);
      expect(listOf(r.json).length).toBeGreaterThan(1);
      expect(r.json.default).toBe(mutableEnv.editModel);
      seed("anthropic", { anthropic: { model: "claude-custom-9" } });
      const r2 = await api("GET", "/api/models");
      expect(listOf(r2.json).map((m) => m.id)).toContain("claude-custom-9");
      expect(r2.json.default).toBe("claude-custom-9");
    } else {
      seed(p, { [p]: { model: MODEL[p] } });
      const r = await api("GET", "/api/models");
      expect(r.status, r.text).toBe(200);
      expect(listOf(r.json)).toEqual([{ id: MODEL[p], label: MODEL[p], note: LABEL[p] }]);
      expect(r.json.default).toBe(MODEL[p]);
      seed(p, {});
      const r2 = await api("GET", "/api/models");
      expect(listOf(r2.json).map((m) => m.id)).toEqual([modelsMod.DEFAULT_PROVIDER_MODELS[p]]);
    }
  });

  it.each(PIDS)("AC-3C-89: アクティブプロバイダのキーが無いとき /api/edit は 400 LLM_NO_KEY を返す (%s)", async (p) => {
    await openFixtureProject();
    const per: Partial<Record<Pid, PerProvider>> = {};
    for (const q of PIDS) if (q !== p) per[q] = { apiKey: K[q] };
    seed(p, per);
    const r = await api("POST", "/api/edit", editBody());
    expect(r.status, r.text).toBe(400);
    expect(r.json.code).toBe("LLM_NO_KEY");
    if (p === "anthropic") expect(r.json.error).toContain("ANTHROPIC_API_KEY 未設定");
    else expect(r.json.error).toContain(`${LABEL[p]} の API キーが未設定です`);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it("AC-3C-90: アクティブが openai のとき /api/edit は OpenAI へ送信して提案を返し、添付画像を image_url で送る", async () => {
    await openFixtureProject();
    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    respondJson(200, oaiJson(PROPOSAL_HTML));
    const r = await api("POST", "/api/edit", editBody({ images: [{ mediaType: "image/png", data: "QUJD" }] }));
    expect(r.status, r.text).toBe(200);
    expect(r.text).toContain("WORLD-3C");
    const calls = fetchCalls().filter((c) => c.url === OAI_URL);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.headers.authorization === `Bearer ${K.openai}`)).toBe(true);
    expect(calls.some((c) => JSON.stringify(c.body.messages).includes("data:image/png;base64,QUJD"))).toBe(true);
    expect(calls.some((c) => JSON.stringify(c.body.messages).includes('"image_url"'))).toBe(true);
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it("AC-3C-91: アクティブが gemini のとき /api/edit/stream は Gemini のストリームから進捗と提案を返す", async () => {
    await openFixtureProject();
    seed("gemini", { gemini: { apiKey: K.gemini, model: MODEL.gemini } });
    const half = Math.floor(PROPOSAL_HTML.length / 2);
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).includes("streamGenerateContent")
        ? sseResponse([
            gemEvent([{ text: PROPOSAL_HTML.slice(0, half) }]),
            gemEvent([{ text: PROPOSAL_HTML.slice(half) }], "STOP"),
          ])
        : jsonRes(200, gemJson(PROPOSAL_HTML)),
    );
    const r = await api("POST", "/api/edit/stream", editBody());
    expect(r.status, r.text).toBe(200);
    expect(r.text).toMatch(/progress/i);
    expect(r.text).toContain("WORLD-3C");
    expect(fetchCalls().some((c) => c.url === GEM_STREAM(MODEL.gemini))).toBe(true);
    expect(fetchCalls().every((c) => c.headers["x-goog-api-key"] === K.gemini)).toBe(true);
  });

  it("AC-3C-92: アクティブが openai のとき、Claude のモデル ID を指定した /api/edit は 400「許可されていないモデルです」を返す", async () => {
    await openFixtureProject();
    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    respondJson(200, oaiJson(PROPOSAL_HTML));
    const r = await api("POST", "/api/edit", editBody({ model: "claude-sonnet-4-5" }));
    expect(r.status, r.text).toBe(400);
    expect(r.json.error).toContain("許可されていないモデルです");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sdk.create).not.toHaveBeenCalled();
  });

  const EDIT_FAILS: Array<[string, number, string]> = [
    ["429", 429, "LLM_RATE_LIMITED"],
    ["500", 500, "LLM_UPSTREAM"],
    ["401", 401, "LLM_INVALID_KEY"],
  ];
  it.each(EDIT_FAILS)("AC-3C-93: プロバイダの失敗(HTTP %s)は /api/edit で 502 と LLM_ 付きコードになり、上流本文を含まない", async (_l, status, code) => {
    await openFixtureProject();
    seed("openai", { openai: { apiKey: K.openai, model: MODEL.openai } });
    respondJson(status, { error: { message: `UPSTREAM-LEAK-93 ${K.openai}` } });
    const r = await api("POST", "/api/edit", editBody());
    expect(r.status, r.text).toBe(502);
    expect(r.json.code).toBe(code);
    expect(r.text).not.toContain("UPSTREAM-LEAK-93");
    expect(r.text).not.toContain(K.openai);
  });
  it("AC-3C-93: IMAGE_UNSUPPORTED は 400 LLM_IMAGE_UNSUPPORTED になる(gemini + GIF)", async () => {
    await openFixtureProject();
    seed("gemini", { gemini: { apiKey: K.gemini, model: MODEL.gemini } });
    respondJson(200, gemJson(PROPOSAL_HTML));
    const r = await api("POST", "/api/edit", editBody({ images: [{ mediaType: "image/gif", data: "R0lGODlh" }] }));
    expect(r.status, r.text).toBe(400);
    expect(r.json.code).toBe("LLM_IMAGE_UNSUPPORTED");
  });

  it("AC-3C-94: auxModelFor は anthropic で claude-haiku-4-5、それ以外で設定モデルを返す", () => {
    expect(modelsMod.auxModelFor("anthropic", "claude-opus-x")).toBe("claude-haiku-4-5");
    expect(modelsMod.auxModelFor("openai", "gpt-test-1")).toBe("gpt-test-1");
    expect(modelsMod.auxModelFor("gemini", "gem-test-1")).toBe("gem-test-1");
  });
});

// ═════════════════════════ 9.4 互換・境界 ═════════════════════════

describe("Phase 3-C 互換・境界", () => {
  it("AC-3C-95: buildChildEnv は OPENAI_API_KEY と GEMINI_API_KEY を子プロセスへ渡さず、extra で明示した値は残す", async () => {
    await withProcessEnv({ OPENAI_API_KEY: "sk-proj-shell-openai-0001", GEMINI_API_KEY: "AIzaShellGemini0000000000000000000001" }, async () => {
      const child = buildChildEnv();
      expect(child).not.toHaveProperty("OPENAI_API_KEY");
      expect(child).not.toHaveProperty("GEMINI_API_KEY");
      expect(Object.values(child).join("\n")).not.toContain("sk-proj-shell-openai-0001");
      expect(child.PATH ?? child.Path).toBe(process.env.PATH ?? process.env.Path);

      const withExtra = buildChildEnv({ OPENAI_API_KEY: "explicit-openai-value", GEMINI_API_KEY: "explicit-gemini-value" });
      expect(withExtra.OPENAI_API_KEY).toBe("explicit-openai-value");
      expect(withExtra.GEMINI_API_KEY).toBe("explicit-gemini-value");
    });
  });

  it("AC-3C-96: server/routes と resolver.ts が claude.ts から import する値は complete・streamComplete・hasKey・stripCodeFence・TruncatedError の範囲に収まる", () => {
    const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
    const allowed = new Set(["complete", "streamComplete", "hasKey", "stripCodeFence", "TruncatedError"]);
    const find = (cands: string[]): string[] => cands.map((c) => join(ROOT, c)).filter((p) => existsSync(p));
    const routesDir = join(ROOT, "server/routes");
    const apiFiles = readdirSync(routesDir)
      .filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map(f => join(routesDir, f));
    const resolverFiles = find(["server/lib/resolver.ts", "server/resolver.ts", "server/routes/resolver.ts"]);
    expect(resolverFiles.length, "resolver.ts が見つからない").toBeGreaterThan(0);

    const checkImports = (file: string) => {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      let count = 0;
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
          || !/\/claude(?:\.[jt]s)?$/.test(statement.moduleSpecifier.text)) continue;
        const clause = statement.importClause;
        if (clause?.isTypeOnly) continue;
        const bindings = clause?.namedBindings;
        expect(clause?.name, `${file}: default import`).toBeUndefined();
        expect(bindings && ts.isNamedImports(bindings), `${file}: 名前付き import が必要`).toBe(true);
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        for (const specifier of bindings.elements) {
          if (specifier.isTypeOnly) continue;
          const name = (specifier.propertyName ?? specifier.name).text;
          expect(allowed.has(name), `${file}: claude.ts から ${name} を import している`).toBe(true);
          count++;
        }
      }
      return count;
    };
    const routeImportCount = apiFiles.reduce((total, file) => total + checkImports(file), 0);
    expect(routeImportCount, "server/routes が claude.ts から何も import していない(検出失敗)").toBeGreaterThan(0);
    for (const file of resolverFiles) {
      if (!apiFiles.includes(file)) checkImports(file);
    }
  });

  it("AC-3C-97: package.json の dependencies と devDependencies に openai・@google/generative-ai・@google/genai・axios・node-fetch・undici・got が無い", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const forbidden = ["openai", "@google/generative-ai", "@google/genai", "axios", "node-fetch", "undici", "got"];
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const names = Object.keys(pkg[section] ?? {});
      for (const f of forbidden) expect(names, `${section} に ${f}`).not.toContain(f);
    }
  });
});
