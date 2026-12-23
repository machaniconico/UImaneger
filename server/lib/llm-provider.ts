import type { GenerationUsage } from "./types.ts";
import Anthropic from "@anthropic-ai/sdk";
import type { LlmProviderId, VerifyInput } from "../../src/lib/types.ts";
import { labels, resolveActiveLlm, validModel } from "./llm-settings.ts";

export const LLM_ENDPOINTS = Object.freeze({
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/models",
});
const messages = {
  NO_KEY: "API キーが未設定です。設定画面で保存してください。",
  INVALID_KEY: "API キーが無効です。",
  PERMISSION_DENIED: "アクセス権限がありません。",
  MODEL_NOT_FOUND: "モデルが見つかりません。",
  RATE_LIMITED: "利用上限に達しました。時間をおいて再試行してください。",
  BAD_REQUEST: "リクエストが拒否されました。",
  UPSTREAM: "正常な応答を取得できませんでした。",
  NETWORK: "通信に失敗しました。",
  TIMEOUT: "通信がタイムアウトしました。",
  STREAM_INTERRUPTED: "応答が途中で切れました。再試行してください。",
  CONTENT_BLOCKED: "コンテンツがブロックされました。",
  IMAGE_UNSUPPORTED: "GIF 画像は使用できません。",
  INVALID_MODEL: "モデル ID が不正です。",
};
export type LlmErrorCode = keyof typeof messages;
export class LlmProviderError extends Error {
  readonly provider: LlmProviderId;
  readonly code: LlmErrorCode;
  constructor(provider: LlmProviderId, code: LlmErrorCode) {
    super(
      provider === "anthropic" && code === "NO_KEY"
        ? "ANTHROPIC_API_KEY 未設定。設定画面または .env で設定してください。"
        : labels[provider] + " の " + messages[code],
    );
    this.provider = provider;
    this.code = code;
    this.name = "LlmProviderError";
  }
}
function httpError(provider: LlmProviderId, status: number, body = "") {
  const code =
    status === 401 ||
    (provider === "gemini" &&
      status === 400 &&
      body.includes("API_KEY_INVALID"))
      ? "INVALID_KEY"
      : status === 403
        ? "PERMISSION_DENIED"
        : status === 404
          ? "MODEL_NOT_FOUND"
          : status === 429
            ? "RATE_LIMITED"
            : status >= 400 && status < 500
              ? "BAD_REQUEST"
              : "UPSTREAM";
  return new LlmProviderError(provider, code);
}
// SDK のバージョンによっては APIUserAbortError.name が "Error" になる。
function normalizeAbort(error: unknown) {
  if (
    (typeof Anthropic.APIUserAbortError === "function" &&
      error instanceof Anthropic.APIUserAbortError) ||
    (error as Error)?.name === "APIUserAbortError"
  )
    return new DOMException("The operation was aborted.", "AbortError");
  return error;
}

// Discard upstream text at the HTTP boundary.
export function editError(error: unknown): unknown {
  error = normalizeAbort(error);
  if (
    typeof Anthropic.APIError !== "function" ||
    !(error instanceof Anthropic.APIError)
  )
    return error;
  if (error.status) return httpError("anthropic", error.status);
  return new LlmProviderError(
    "anthropic",
    error.name === "APIConnectionTimeoutError" ? "TIMEOUT" : "NETWORK",
  );
}

function newClient(key: string) {
  return new Anthropic({
    apiKey: key,
    authToken: null,
    logLevel: "off",
    baseURL: LLM_ENDPOINTS.anthropic,
    fetchOptions: { redirect: "error" },
  });
}
let cached: { key: string; client: Anthropic } | undefined;
function anthropic(key: string) {
  if (!key) throw new LlmProviderError("anthropic", "NO_KEY");
  if (cached?.key !== key)
    cached = {
      key,
      client: newClient(key),
    };
  return cached.client;
}
export function getClient() {
  return anthropic(resolveActiveLlm("anthropic").apiKey);
}
export function hasKey() {
  return !!resolveActiveLlm().apiKey;
}
/** Vision 入力として添付できる画像(base64 本文のみ。`data:` 接頭辞は含めない)。 */
export interface ImageAttachment {
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
}

export interface CompleteOpts {
  provider?: LlmProviderId;
  model?: string;
  system?: string;
  // Anthropic のみ。OpenAI / Gemini は出力上限と推論枠をモデル既定に委ねる。
  maxTokens?: number;
  onUsage?: (usage: GenerationUsage) => void;
  allowTruncated?: boolean;
  /** 中断シグナル。発火したら SDK のストリームを abort する。 */
  signal?: AbortSignal;
  /** 参考画像・スクリーンショット。ある場合は image ブロック + text ブロックで送る。 */
  images?: ImageAttachment[];
}

/**
 * user メッセージの content を組む。画像が無ければ従来どおり文字列、
 * あれば image ブロック(添付順)の後ろに text ブロックを置く。
 */
export function buildUserContent(
  prompt: string,
  images?: ImageAttachment[],
):
  | string
  | Array<
      | {
          type: "image";
          source: {
            type: "base64";
            media_type: ImageAttachment["mediaType"];
            data: string;
          };
        }
      | { type: "text"; text: string }
    > {
  if (!images || images.length === 0) return prompt;
  return [
    ...images.map((image) => ({
      type: "image" as const,
      source: {
        type: "base64" as const,
        media_type: image.mediaType,
        data: image.data,
      },
    })),
    { type: "text" as const, text: prompt },
  ];
}

const TRUNCATED_MESSAGE =
  "max_tokens に到達したため応答が切り詰められました。ファイルが大きすぎる可能性があります。";

/**
 * max_tokens に到達し応答が切り詰められた場合に投げる例外。
 * complete の戻り値型(Promise<string>)を維持しつつ、呼び出し側へ切り詰めを伝える。
 */
export class TruncatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TruncatedError";
  }
}

function extractText(
  content: Array<{ type: string; text?: string }>,
  stopReason: string | null,
  allowTruncated: boolean | undefined,
): string {
  const block = content.find((b) => b.type === "text");
  const text = block && block.type === "text" ? block.text || "" : "";
  if (stopReason === "max_tokens" && !allowTruncated) {
    throw new TruncatedError(TRUNCATED_MESSAGE);
  }
  return text;
}

type Progress = (info: { chars: number; tail: string }) => void;
function progress(onProgress?: Progress) {
  let text = "",
    lastAt = 0,
    reported = -1;
  function flush() {
    if (reported === text.length) return;
    reported = text.length;
    onProgress?.({ chars: text.length, tail: text.slice(-120) });
  }
  return {
    add(delta: string) {
      text += delta;
      const now = Date.now();
      if (now - lastAt >= 150) {
        lastAt = now;
        flush();
      }
    },
    flush,
    get text() {
      return text;
    },
  };
}

type Config = ReturnType<typeof resolveActiveLlm>;
function snapshot(opts: VerifyInput) {
  const config = resolveActiveLlm(opts.provider);
  config.model = opts.model ?? config.model;
  config.apiKey = opts.apiKey?.trim() ?? config.apiKey;
  return config;
}
function check({ provider, model, apiKey }: Config) {
  if (!validModel(model)) throw new LlmProviderError(provider, "INVALID_MODEL");
  if (!apiKey) throw new LlmProviderError(provider, "NO_KEY");
}
function requestBody(
  provider: LlmProviderId,
  model: string,
  prompt: string,
  { images = [], system, onUsage }: CompleteOpts,
  stream: boolean,
) {
  if (provider === "openai") {
    const content = images.length
      ? [
          ...images.map((i) => ({
            type: "image_url",
            image_url: { url: `data:${i.mediaType};base64,${i.data}` },
          })),
          { type: "text", text: prompt },
        ]
      : prompt;
    return {
      model,
      ...(stream ? { stream: true } : {}),
      ...(stream && onUsage ? { stream_options: { include_usage: true } } : {}),
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        { role: "user", content },
      ],
    };
  }
  if (images.some((i) => i.mediaType === "image/gif"))
    throw new LlmProviderError(provider, "IMAGE_UNSUPPORTED");
  return {
    systemInstruction: system ? { parts: [{ text: system }] } : undefined,
    contents: [
      {
        role: "user",
        parts: [
          ...images.map((i) => ({
            inlineData: { mimeType: i.mediaType, data: i.data },
          })),
          { text: prompt },
        ],
      },
    ],
  };
}
async function errorBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  let remaining = 65536,
    text = "";
  const decoder = new TextDecoder();
  try {
    while (remaining > 0) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.length;
    }
    return text;
  } finally {
    void reader.cancel().catch(() => {});
  }
}
async function* events(
  response: Response,
  signal: AbortSignal,
  reset: () => void,
) {
  const reader = response.body?.getReader();
  if (!reader) return;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      reset();
      const lines = (pending + decoder.decode(value, { stream: !done })).split(
        /\r?\n/,
      );
      pending = done ? "" : lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        if (data) yield JSON.parse(data);
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

function reportUsage(
  opts: CompleteOpts, start: number, finishReason?: string | null,
  inputTokens?: number, outputTokens?: number,
) {
  opts.onUsage?.({
    durationMs: Math.round(performance.now() - start),
    ...(typeof finishReason === "string" && { finishReason }),
    ...(typeof inputTokens === "number" && { inputTokens }),
    ...(typeof outputTokens === "number" && { outputTokens }),
  });
}

interface Payload {
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: unknown;
  choices?: Array<{
    finish_reason?: string;
    message?: { content: string | null };
    delta?: { content?: string };
  }>;
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
  }>;
}
async function decode(
  start: number,
  response: Response,
  provider: LlmProviderId,
  stream: boolean,
  opts: CompleteOpts,
  signal: AbortSignal,
  reset: () => void,
  onProgress?: Progress,
) {
  const output = progress(onProgress);
  let finish: string | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  function accept(data: Payload) {
    if (!data || data.error) throw new LlmProviderError(provider, "UPSTREAM");
    let text;
    if (provider === "openai") {
      inputTokens = data.usage?.prompt_tokens ?? inputTokens;
      outputTokens = data.usage?.completion_tokens ?? outputTokens;
      const choice = data.choices?.[0];
      if (stream && !choice && data.usage) return;
      if (!choice || (!stream && !choice.message))
        throw new LlmProviderError(provider, "UPSTREAM");
      finish = choice.finish_reason ?? finish;
      text = stream ? choice.delta?.content : choice.message?.content;
    } else {
      inputTokens = data.usageMetadata?.promptTokenCount ?? inputTokens;
      outputTokens = data.usageMetadata?.candidatesTokenCount ?? outputTokens;
      if (data.promptFeedback?.blockReason)
        throw new LlmProviderError(provider, "CONTENT_BLOCKED");
      const candidate = data.candidates?.[0];
      if (stream && !candidate) return;
      if (!candidate) throw new LlmProviderError(provider, "UPSTREAM");
      finish = candidate.finishReason ?? finish;
      text = candidate.content?.parts
        ?.filter((p) => !p.thought)
        .map((p) => p.text ?? "")
        .join("");
    }
    if (
      finish &&
      [
        "content_filter",
        "SAFETY",
        "RECITATION",
        "BLOCKLIST",
        "PROHIBITED_CONTENT",
        "SPII",
      ].includes(finish)
    )
      throw new LlmProviderError(provider, "CONTENT_BLOCKED");
    if (text != null && typeof text !== "string")
      throw new LlmProviderError(provider, "UPSTREAM");
    if (text) output.add(text);
  }
  try {
    if (stream) {
      for await (const data of events(response, signal, reset)) accept(data);
      if (!finish) throw new LlmProviderError(provider, "STREAM_INTERRUPTED");
      output.flush();
    } else accept(await response.json());
  } catch (e) {
    if (e instanceof LlmProviderError) throw e;
    throw new LlmProviderError(
      provider,
      stream && !(e instanceof SyntaxError) ? "STREAM_INTERRUPTED" : "UPSTREAM",
    );
  }
  reportUsage(opts, start, finish, inputTokens, outputTokens);
  if ((finish === "length" || finish === "MAX_TOKENS") && !opts.allowTruncated)
    throw new TruncatedError(TRUNCATED_MESSAGE);
  return output.text;
}

async function request(
  config: Config,
  opts: CompleteOpts,
  prompt?: string,
  stream = false,
  onProgress?: Progress,
) {
  const { provider, model, apiKey } = config;
  const start = performance.now();
  const verify = prompt === undefined;
  const timer = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timer.signal])
    : timer.signal;
  const timeout = verify ? 15000 : stream ? 120000 : 300000;
  let handle: ReturnType<typeof setTimeout>;
  function reset() {
    clearTimeout(handle);
    handle = setTimeout(() => timer.abort(), timeout);
  }
  reset();
  try {
    signal.throwIfAborted();
    if (provider === "anthropic") {
      // The SDK takes request options after the optional query parameters.
      const stopped = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
      await Promise.race([
        newClient(apiKey).models.retrieve(
          model,
          {},
          { signal, timeout, maxRetries: 0 },
        ),
        stopped,
      ]);
      return "";
    }
    const id = encodeURIComponent(model);
    const url =
      provider === "openai"
        ? LLM_ENDPOINTS.openai +
          (verify ? "/models/" + id : "/chat/completions")
        : LLM_ENDPOINTS.gemini +
          "/" +
          id +
          (verify
            ? ""
            : stream
              ? ":streamGenerateContent?alt=sse"
              : ":generateContent");
    const headers: Record<string, string> =
      provider === "openai"
        ? { Authorization: "Bearer " + apiKey }
        : { "x-goog-api-key": apiKey };
    if (!verify) headers["Content-Type"] = "application/json";
    const response = await fetch(url, {
      method: verify ? "GET" : "POST",
      redirect: "error",
      headers,
      signal,
      body: verify
        ? undefined
        : JSON.stringify(requestBody(provider, model, prompt, opts, stream)),
    });
    if (!response.ok)
      throw httpError(provider, response.status, await errorBody(response));
    if (verify) {
      await response.body?.cancel();
      return "";
    }
    return await decode(
      start,
      response,
      provider,
      stream,
      opts,
      signal,
      reset,
      onProgress,
    );
  } catch (e) {
    opts.signal?.throwIfAborted();
    if (
      timer.signal.aborted ||
      (e as Error)?.name === "APIConnectionTimeoutError"
    )
      throw new LlmProviderError(provider, "TIMEOUT");
    if (e instanceof LlmProviderError || e instanceof TruncatedError) throw e;
    const status = (e as { status?: number })?.status;
    throw status
      ? httpError(provider, status)
      : new LlmProviderError(provider, "NETWORK");
  } finally {
    clearTimeout(handle!);
  }
}
export async function verifyConnection(
  input: VerifyInput & { signal?: AbortSignal } = {},
) {
  const config = snapshot(input);
  const { provider, model } = config;
  try {
    input.signal?.throwIfAborted();
    check(config);
    await request(config, input);
    return { ok: true as const, provider, model };
  } catch (e) {
    const err =
      e instanceof LlmProviderError
        ? e
        : new LlmProviderError(provider, "NETWORK");
    return {
      ok: false as const,
      provider,
      model,
      code: err.code,
      error: err.message,
    };
  }
}
/** 単純なテキスト補完。最初の text ブロックを返す。切り詰め時は TruncatedError を投げる。 */
export async function complete(
  prompt: string,
  opts: CompleteOpts = {},
): Promise<string> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const config = snapshot(opts);
  check(config);
  if (config.provider !== "anthropic") return request(config, opts, prompt);
  const start = performance.now();
  const c = anthropic(config.apiKey);
  const res = await c.messages.create(
    {
      model: config.model,
      max_tokens: opts.maxTokens ?? 8000,
      system: opts.system,
      messages: [
        { role: "user", content: buildUserContent(prompt, opts.images) },
      ],
    },
    ...(signal ? [{ signal }] : []),
  ).catch((error: unknown) => {
    throw normalizeAbort(error);
  });
  reportUsage(opts, start, res.stop_reason, res.usage?.input_tokens, res.usage?.output_tokens);
  return extractText(res.content, res.stop_reason, opts.allowTruncated);
}

/** ストリーミング補完。進捗を最大約 150ms ごとに通知し、最終メッセージの text を返す。 */
export async function streamComplete(
  prompt: string,
  opts: CompleteOpts & { adaptive?: boolean } = {},
  onProgress?: (info: { chars: number; tail: string }) => void,
): Promise<string> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const config = snapshot(opts);
  check(config);
  if (config.provider !== "anthropic")
    return request(config, opts, prompt, true, onProgress);
  const start = performance.now();
  const c = anthropic(config.apiKey);
  const stream = c.messages.stream(
    {
      model: config.model,
      max_tokens: opts.maxTokens ?? 64000,
      system: opts.system,
      messages: [
        { role: "user", content: buildUserContent(prompt, opts.images) },
      ],
      ...(opts.adaptive ? { thinking: { type: "adaptive" as const } } : {}),
    },
    ...(signal ? [{ signal }] : []),
  );
  const onAbort = () => stream.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  const output = progress(onProgress);
  stream.on("text", output.add);
  let final;
  try {
    final = await stream.finalMessage();
  } catch (error) {
    throw normalizeAbort(error);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  output.flush();
  reportUsage(opts, start, final.stop_reason, final.usage?.input_tokens, final.usage?.output_tokens);
  return extractText(final.content, final.stop_reason, opts.allowTruncated);
}
