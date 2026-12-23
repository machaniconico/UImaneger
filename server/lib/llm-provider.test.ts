import Anthropic from "@anthropic-ai/sdk";
import { expect, it, vi } from "vitest";
import { env } from "./env.ts";
import { complete, editError, getClient, LlmProviderError, streamComplete } from "./llm-provider.ts";

it("編集 API の境界で Anthropic SDK のエラー本文を破棄する", () => {
  const sdkError = new Anthropic.APIError(401, { message: "secret-upstream-body" }, "secret-upstream-body", new Headers());
  const error = editError(sdkError);
  expect(error).toBeInstanceOf(LlmProviderError);
  expect(error).toMatchObject({ provider: "anthropic", code: "INVALID_KEY" });
  expect(String(error)).not.toContain("secret-upstream-body");
});

it("編集 API で Anthropic のユーザー中断を AbortError に変換する", () => {
  expect(editError(new Anthropic.APIUserAbortError())).toMatchObject({ name: "AbortError" });
});

it("Gemini は本文の前と終了後のメタデータを読み飛ばす", async () => {
  const metadata = { usageMetadata: { totalTokenCount: 12 } };
  const chunks = [
    metadata,
    { candidates: [{ content: { parts: [{ text: "本文" }] }, finishReason: "STOP" }] },
    metadata,
  ];
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  const originalKey = env.geminiKey;
  env.geminiKey = "test-key";
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
  try {
    await expect(streamComplete("prompt", { provider: "gemini" })).resolves.toBe("本文");
  } finally {
    vi.restoreAllMocks();
    env.geminiKey = originalKey;
  }
});

for (const stream of [false, true]) {
  const run = stream ? streamComplete : complete;
  it.each([
    ["openai", "gpt-4o", 64000],
    ["openai", "o3", 16],
    ["gemini", "gemini-3.6-flash", 16],
    ["gemini", "gemini-3.6-flash", 64000],
  ] as const)("%s %s uses model defaults despite maxTokens=%i (stream=" + stream + ")", async (provider, model, maxTokens) => {
    const openai = provider === "openai";
    const key = openai ? "openaiKey" : "geminiKey";
    const original = env[key];
    env[key] = "test-key";
    const content = openai
      ? { choices: [{ [stream ? "delta" : "message"]: { content: "ok" }, finish_reason: "stop" }] }
      : { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] };
    const metadata = openai
      ? { usage: { prompt_tokens: 12, completion_tokens: 2 } }
      : { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2 } };
    const body = stream
      ? [content, { choices: [], ...metadata }].map(c => "data: " + JSON.stringify(c) + "\n\n").join("")
      : JSON.stringify({ ...content, ...metadata });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
    const onUsage = vi.fn();
    try {
      await expect(run("prompt", { provider, model, maxTokens, allowTruncated: maxTokens === 16, onUsage })).resolves.toBe("ok");
      const request = JSON.parse(String(fetch.mock.calls[0][1]?.body));
      expect(request).not.toHaveProperty("max_completion_tokens");
      expect(request).not.toHaveProperty("max_tokens");
      expect(request).not.toHaveProperty("generationConfig.maxOutputTokens");
      if (openai && stream) expect(request.stream_options).toEqual({ include_usage: true });
      expect(onUsage).toHaveBeenCalledExactlyOnceWith({
        durationMs: expect.any(Number), inputTokens: 12, outputTokens: 2,
        finishReason: openai ? "stop" : "STOP",
      });
    } finally {
      vi.restoreAllMocks();
      env[key] = original;
    }
  });

  it("reports Anthropic final usage (stream=" + stream + ")", async () => {
    const original = env.anthropicKey;
    env.anthropicKey = "test-key";
    try {
      const messages = getClient().messages;
      const final = {
        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
        usage: { input_tokens: 4, output_tokens: 1 },
      };
      vi.spyOn(messages, "create").mockResolvedValue(final as any);
      vi.spyOn(messages, "stream").mockReturnValue({ on: vi.fn(), finalMessage: async () => final } as any);
      const onUsage = vi.fn();
      await expect(run("prompt", { provider: "anthropic", onUsage })).resolves.toBe("ok");
      expect(onUsage).toHaveBeenCalledExactlyOnceWith({
        durationMs: expect.any(Number), inputTokens: 4, outputTokens: 1, finishReason: "end_turn",
      });
    } finally {
      vi.restoreAllMocks();
      env.anthropicKey = original;
    }
  });
}
