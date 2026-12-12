import Anthropic from "@anthropic-ai/sdk";
import { env } from "./env.ts";

let client: Anthropic | null = null;

export function getClient(): Anthropic {
  if (!env.anthropicKey) {
    throw new Error(
      "ANTHROPIC_API_KEY が未設定です。.env に設定してください (.env.example 参照)。"
    );
  }
  if (!client) client = new Anthropic({ apiKey: env.anthropicKey });
  return client;
}

export function hasKey(): boolean {
  return Boolean(env.anthropicKey);
}

/** Vision 入力として添付できる画像(base64 本文のみ。`data:` 接頭辞は含めない)。 */
export interface ImageAttachment {
  mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
}

export interface CompleteOpts {
  model?: string;
  system?: string;
  maxTokens?: number;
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
  images?: ImageAttachment[]
):
  | string
  | Array<
      | {
          type: "image";
          source: { type: "base64"; media_type: ImageAttachment["mediaType"]; data: string };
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
  allowTruncated: boolean | undefined
): string {
  const block = content.find((b) => b.type === "text");
  const text = block && block.type === "text" ? block.text || "" : "";
  if (stopReason === "max_tokens" && !allowTruncated) {
    throw new TruncatedError(TRUNCATED_MESSAGE);
  }
  return text;
}

/** 単純なテキスト補完。最初の text ブロックを返す。切り詰め時は TruncatedError を投げる。 */
export async function complete(
  prompt: string,
  opts: CompleteOpts = {}
): Promise<string> {
  const c = getClient();
  const { signal } = opts;
  signal?.throwIfAborted();
  const res = await c.messages.create(
    {
      model: opts.model || env.editModel,
      max_tokens: opts.maxTokens ?? 8000,
      system: opts.system,
      messages: [{ role: "user", content: buildUserContent(prompt, opts.images) }],
    },
    ...(signal ? [{ signal }] : [])
  );
  return extractText(res.content, res.stop_reason, opts.allowTruncated);
}

/** ストリーミング補完。進捗を最大約 150ms ごとに通知し、最終メッセージの text を返す。 */
export async function streamComplete(
  prompt: string,
  opts: CompleteOpts & { adaptive?: boolean } = {},
  onProgress?: (info: { chars: number; tail: string }) => void
): Promise<string> {
  const c = getClient();
  const { signal } = opts;
  signal?.throwIfAborted();
  const stream = c.messages.stream(
    {
      model: opts.model || env.editModel,
      max_tokens: opts.maxTokens ?? 64000,
      system: opts.system,
      messages: [{ role: "user", content: buildUserContent(prompt, opts.images) }],
      ...(opts.adaptive ? { thinking: { type: "adaptive" as const } } : {}),
    },
    ...(signal ? [{ signal }] : [])
  );
  const onAbort = () => stream.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  let accumulated = "";
  let lastProgressAt = 0;
  let lastReported: string | undefined;
  stream.on("text", (delta) => {
    accumulated += delta;
    const now = Date.now();
    if (onProgress && now - lastProgressAt >= 150) {
      lastProgressAt = now;
      lastReported = accumulated;
      onProgress({
        chars: accumulated.length,
        tail: accumulated.slice(-120),
      });
    }
  });

  let final;
  try {
    final = await stream.finalMessage();
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (onProgress && lastReported !== accumulated) {
    onProgress({
      chars: accumulated.length,
      tail: accumulated.slice(-120),
    });
  }
  return extractText(final.content, final.stop_reason, opts.allowTruncated);
}

/**
 * 3個以上のバッククォートフェンス (```lang ... ``` や ````md ... ```` など) で
 * 囲まれたコードブロックがあれば中身だけ取り出す。
 * 前置きテキストや開きフェンス前のインデントがあっても、最初の開きフェンスから
 * その長さ以上の最後の行頭閉じフェンスまでを抽出する。
 * フェンスが無ければ入力を trim して返す(既存挙動)。
 */
export function stripCodeFence(text: string): string {
  const open = text.match(/(?:^|\r?\n)[ \t]*(`{3,})[a-zA-Z0-9_-]*[ \t]*\r?\n/);
  if (!open || open.index === undefined) return text.trim();
  const minFenceLen = open[1].length;
  const bodyStart = open.index + open[0].length;
  const rest = text.slice(bodyStart);

  let lastCloseIndex = -1;
  let offset = 0;
  while (offset <= rest.length) {
    const nl = rest.indexOf("\n", offset);
    const lineEnd = nl === -1 ? rest.length : nl;
    const line = rest.slice(offset, lineEnd).replace(/\r$/, "");
    const m = /^(`+)[ \t]*$/.exec(line);
    if (m && m[1].length >= minFenceLen) {
      lastCloseIndex = offset;
    }
    if (nl === -1) break;
    offset = nl + 1;
  }

  if (lastCloseIndex === -1) return text.trim();
  return rest.slice(0, lastCloseIndex).replace(/\r?\n$/, "");
}
