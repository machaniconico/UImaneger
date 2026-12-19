import * as llm from "./llm-provider.ts";
export {
  getClient,
  hasKey,
  type ImageAttachment,
  type CompleteOpts,
  buildUserContent,
  TruncatedError,
} from "./llm-provider.ts";

type StreamOptions = NonNullable<Parameters<typeof llm.streamComplete>[1]>;
type Progress = Parameters<typeof llm.streamComplete>[2];

export function complete(
  input: string | (llm.CompleteOpts & { prompt: string }),
  options?: llm.CompleteOpts,
) {
  return typeof input === "string"
    ? llm.complete(input, options)
    : llm.complete(input.prompt, input);
}

export function streamComplete(
  input: string | (StreamOptions & { prompt: string; onProgress?: Progress }),
  options?: StreamOptions,
  onProgress?: Progress,
) {
  return typeof input === "string"
    ? llm.streamComplete(input, options, onProgress)
    : llm.streamComplete(input.prompt, input, input.onProgress);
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
