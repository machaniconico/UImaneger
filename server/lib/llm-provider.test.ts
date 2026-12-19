import Anthropic from "@anthropic-ai/sdk";
import { expect, it, vi } from "vitest";
import { env } from "./env.ts";
import { editError, LlmProviderError, streamComplete } from "./llm-provider.ts";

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
