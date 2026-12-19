import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "./env.ts";
import {
  buildUserContent,
  complete,
  getClient,
  hasKey,
  streamComplete,
  stripCodeFence,
  TruncatedError,
} from "./claude.ts";

const anthropicMock = vi.hoisted(() => {
  const create = vi.fn();
  const stream = vi.fn();
  const Anthropic = vi.fn(function Anthropic() {
    return {
      messages: { create, stream },
    };
  });
  return { Anthropic, create, stream };
});

vi.mock("@anthropic-ai/sdk", () => ({
  default: anthropicMock.Anthropic,
}));

const originalAnthropicKey = env.anthropicKey;

type MockMessage = {
  content: Array<{ type: string; text?: string }>;
  stop_reason: string;
};

function message(
  content: MockMessage["content"],
  stop_reason: MockMessage["stop_reason"]
): MockMessage {
  return { content, stop_reason };
}

beforeEach(() => {
  env.anthropicKey = "test-key";
  anthropicMock.Anthropic.mockClear();
  anthropicMock.create.mockReset();
  anthropicMock.stream.mockReset();
});

afterAll(() => {
  env.anthropicKey = originalAnthropicKey;
});

it("normalizes named Anthropic aborts for both completion modes", async () => {
  const abort = Object.assign(new Error(), { name: "APIUserAbortError" });
  anthropicMock.create.mockRejectedValueOnce(abort);
  anthropicMock.stream.mockReturnValueOnce({
    on: vi.fn(),
    finalMessage: vi.fn().mockRejectedValueOnce(abort),
  });
  await expect(complete("prompt")).rejects.toMatchObject({ name: "AbortError" });
  await expect(streamComplete("prompt")).rejects.toMatchObject({ name: "AbortError" });
});

describe("stripCodeFence", () => {
  it("extracts code from a fenced tsx block", () => {
    expect(stripCodeFence("```tsx\nconst x = <Button />;\n```")).toBe(
      "const x = <Button />;"
    );
  });

  it("returns the whole trimmed text when no fence is present", () => {
    expect(stripCodeFence("  plain text\nwith details  ")).toBe(
      "plain text\nwith details"
    );
  });

  it("extracts the first fenced block after leading prose", () => {
    expect(
      stripCodeFence(
        "Here is the component:\n```tsx\nexport function App() {}\n```\nThanks"
      )
    ).toBe("export function App() {}");
  });

  it("extracts inner code (preserving nested fences) without leaking the outer fence markers", () => {
    const inner = [
      "const markdown = `",
      "```",
      "this fence is part of the generated code, not the answer terminator",
      "```",
      "`;",
      `const retained = "${"x".repeat(260)}";`,
    ].join("\n");
    const nested = ["```tsx", inner, "```"].join("\n");

    const out = stripCodeFence(nested);
    // 入れ子フェンスを内包した中身を返し、外側フェンス記号は決して残さない
    expect(out).toBe(inner);
    expect(out.startsWith("```")).toBe(false);
  });

  it("preserves tail content after a nested fence near the bottom of a large fenced response", () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`);
    lines.splice(
      949,
      0,
      "const script = `",
      "```bash",
      "npm run build",
      "```",
      "`;",
      "const finalSentinel = 'tail must remain';"
    );
    const inner = lines.join("\n");
    const nested = ["```tsx", inner, "```"].join("\n");

    const out = stripCodeFence(nested);

    expect(out).toBe(inner);
    expect(out).toContain("const finalSentinel = 'tail must remain';");
    expect(out).toContain("line 1000");
  });

  it("returns clean code (never fence markers) for a long preamble + short code block", () => {
    const input =
      "Sure! ".repeat(45) +
      "\n```tsx\nexport const A = () => <div>hi</div>;\n```";
    const out = stripCodeFence(input);
    expect(out).toBe("export const A = () => <div>hi</div>;");
    expect(out.startsWith("```")).toBe(false);
    expect(out.includes("Sure!")).toBe(false);
  });

  it("handles a closing fence without a trailing newline", () => {
    expect(stripCodeFence("```ts\nconst ok = true;\n```")).toBe(
      "const ok = true;"
    );
  });

  it("strips 4-backtick outer fence while preserving inner triple-backtick code blocks", () => {
    const inner = [
      "# Guide",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "Footer text",
    ].join("\n");
    const wrapped = ["````markdown", inner, "````"].join("\n");

    expect(stripCodeFence(wrapped)).toBe(inner);
  });

  it("strips outer fence when closing fence has more backticks than opening fence", () => {
    const inner = "```ts\nconst a = 1;\n```";
    const wrapped = `\`\`\`\`md\n${inner}\n\`\`\`\`\`\n`;

    expect(stripCodeFence(wrapped)).toBe(inner);
  });

  it("extracts code when the opening fence is indented", () => {
    const input =
      "Here is the component:\n  ```tsx\nexport const A = () => <div/>;\n```";
    expect(stripCodeFence(input)).toBe("export const A = () => <div/>;");
  });
});

describe("complete", () => {
  it("rejects with TruncatedError when max_tokens stops the response", async () => {
    anthropicMock.create.mockResolvedValue(
      message([{ type: "text", text: "partial" }], "max_tokens")
    );

    await expect(complete("prompt")).rejects.toBeInstanceOf(TruncatedError);
  });

  it("resolves text when the response ends normally", async () => {
    anthropicMock.create.mockResolvedValue(
      message([{ type: "text", text: "complete text" }], "end_turn")
    );

    await expect(complete("prompt")).resolves.toBe("complete text");
  });

  it("resolves partial text for max_tokens when truncation is allowed", async () => {
    anthropicMock.create.mockResolvedValue(
      message([{ type: "text", text: "partial text" }], "max_tokens")
    );

    await expect(
      complete("prompt", { allowTruncated: true })
    ).resolves.toBe("partial text");
  });

  it("falls back to an empty string when no text content block exists", async () => {
    anthropicMock.create.mockResolvedValue(
      message([{ type: "tool_use" }], "end_turn")
    );

    await expect(complete("prompt")).resolves.toBe("");
  });

  it("reports a missing Anthropic key and throws before creating a client", async () => {
    env.anthropicKey = "";

    expect(hasKey()).toBe(false);
    expect(() => getClient()).toThrow("ANTHROPIC_API_KEY");
    await expect(complete("prompt")).rejects.toThrow("ANTHROPIC_API_KEY");
    expect(anthropicMock.Anthropic).not.toHaveBeenCalled();
    expect(anthropicMock.create).not.toHaveBeenCalled();
  });
});

describe("streamComplete", () => {
  function mockStream(
    deltas: string[],
    final: MockMessage
  ): { on: ReturnType<typeof vi.fn>; finalMessage: ReturnType<typeof vi.fn> } {
    let textHandler: ((delta: string) => void) | undefined;
    const on = vi.fn((event: string, handler: (delta: string) => void) => {
      if (event === "text") textHandler = handler;
    });
    const finalMessage = vi.fn(async () => {
      for (const delta of deltas) textHandler?.(delta);
      return final;
    });
    anthropicMock.stream.mockReturnValue({ on, finalMessage });
    return { on, finalMessage };
  }

  it("streams with adaptive thinking and returns text from the final message", async () => {
    const mocked = mockStream(
      ["streamed partial"],
      message([{ type: "text", text: "final text" }], "end_turn")
    );

    await expect(
      streamComplete("prompt", {
        model: "claude-opus-4-8",
        system: "system prompt",
        adaptive: true,
      })
    ).resolves.toBe("final text");

    expect(anthropicMock.stream).toHaveBeenCalledWith({
      model: "claude-opus-4-8",
      max_tokens: 64000,
      system: "system prompt",
      messages: [{ role: "user", content: "prompt" }],
      thinking: { type: "adaptive" },
    });
    expect(mocked.on).toHaveBeenCalledWith("text", expect.any(Function));
    expect(mocked.finalMessage).toHaveBeenCalledOnce();
  });

  it("omits thinking unless adaptive is opted in", async () => {
    mockStream([], message([{ type: "text", text: "done" }], "end_turn"));

    await streamComplete("prompt", { maxTokens: 1234 });

    expect(anthropicMock.stream).toHaveBeenCalledWith({
      model: env.editModel,
      max_tokens: 1234,
      system: undefined,
      messages: [{ role: "user", content: "prompt" }],
    });
  });

  it("throttles progress updates and reports accumulated chars with a 120-character tail", async () => {
    const longDelta = "x".repeat(125);
    mockStream(
      [longDelta, "ignored", "reported"],
      message([{ type: "text", text: "done" }], "end_turn")
    );
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1100)
      .mockReturnValueOnce(1150);
    const onProgress = vi.fn();

    await streamComplete("prompt", {}, onProgress);

    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenNthCalledWith(1, {
      chars: 125,
      tail: "x".repeat(120),
    });
    expect(onProgress).toHaveBeenNthCalledWith(2, {
      chars: 140,
      tail: `${"x".repeat(105)}ignoredreported`,
    });
    now.mockRestore();
  });

  it("emits the final accumulated progress when the last delta was throttled", async () => {
    mockStream(
      ["first", " final"],
      message([{ type: "text", text: "first final" }], "end_turn")
    );
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1050);
    const onProgress = vi.fn();

    await streamComplete("prompt", {}, onProgress);

    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenLastCalledWith({
      chars: 11,
      tail: "first final",
    });
    now.mockRestore();
  });

  it("rejects truncated final messages unless explicitly allowed", async () => {
    mockStream(
      ["partial"],
      message([{ type: "text", text: "partial" }], "max_tokens")
    );

    await expect(streamComplete("prompt")).rejects.toBeInstanceOf(
      TruncatedError
    );

    mockStream(
      ["partial"],
      message([{ type: "text", text: "partial" }], "max_tokens")
    );
    await expect(
      streamComplete("prompt", { allowTruncated: true })
    ).resolves.toBe("partial");
  });
});

describe("streamComplete abort", () => {
  it("passes the signal to the SDK stream and aborts the stream when it fires", async () => {
    const abort = vi.fn();
    let rejectFinal: (e: Error) => void = () => {};
    anthropicMock.stream.mockReturnValue({
      on: vi.fn(),
      abort,
      finalMessage: () => new Promise((_r, reject) => (rejectFinal = reject)),
    });
    const controller = new AbortController();
    const pending = streamComplete("p", { signal: controller.signal });
    expect(anthropicMock.stream).toHaveBeenCalledWith(
      expect.objectContaining({ messages: expect.any(Array) }),
      { signal: controller.signal }
    );
    controller.abort();
    expect(abort).toHaveBeenCalled();
    rejectFinal(new Error("aborted"));
    await expect(pending).rejects.toThrow("aborted");
  });

  it("does not call the SDK when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(streamComplete("p", { signal: controller.signal })).rejects.toThrow();
    expect(anthropicMock.stream).not.toHaveBeenCalled();
  });
});

describe("complete abort", () => {
  it("passes the signal to messages.create", async () => {
    anthropicMock.create.mockResolvedValueOnce({
      content: [{ type: "text", text: "0" }],
      stop_reason: "end_turn",
    });
    const controller = new AbortController();
    const res = await complete("p", { signal: controller.signal });
    expect(res).toBe("0");
    expect(anthropicMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ messages: expect.any(Array) }),
      { signal: controller.signal }
    );
  });

  it("does not call messages.create when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(complete("p", { signal: controller.signal })).rejects.toThrow();
    expect(anthropicMock.create).not.toHaveBeenCalled();
  });
});

describe("Vision(画像添付)", () => {
  const png = { mediaType: "image/png" as const, data: "iVBORw0KGgo=" };
  const jpeg = { mediaType: "image/jpeg" as const, data: "/9j/4AAQ" };

  function mockStream(): void {
    const on = vi.fn();
    const finalMessage = vi.fn(async () =>
      message([{ type: "text", text: "ok" }], "end_turn")
    );
    anthropicMock.stream.mockReturnValue({ on, finalMessage });
  }

  it("buildUserContent は画像なしなら文字列のまま返す", () => {
    expect(buildUserContent("prompt")).toBe("prompt");
    expect(buildUserContent("prompt", [])).toBe("prompt");
  });

  it("buildUserContent は image ブロック(添付順)の後ろに text ブロックを置く", () => {
    expect(buildUserContent("prompt", [png, jpeg])).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: png.data },
      },
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: jpeg.data },
      },
      { type: "text", text: "prompt" },
    ]);
  });

  it("complete は画像を image + text ブロックとして messages.create へ送る", async () => {
    anthropicMock.create.mockResolvedValue(
      message([{ type: "text", text: "ok" }], "end_turn")
    );

    await complete("prompt", { images: [png] });

    expect(anthropicMock.create).toHaveBeenCalledWith({
      model: env.editModel,
      max_tokens: 8000,
      system: undefined,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: png.data },
            },
            { type: "text", text: "prompt" },
          ],
        },
      ],
    });
  });

  it("streamComplete も画像を image + text ブロックとして送る", async () => {
    mockStream();

    await streamComplete("prompt", { images: [jpeg, png] });

    const request = anthropicMock.stream.mock.calls[0][0];
    expect(request.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/jpeg", data: jpeg.data },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: png.data },
          },
          { type: "text", text: "prompt" },
        ],
      },
    ]);
  });

  it("images が空配列でも従来どおり文字列 content で送る", async () => {
    mockStream();

    await streamComplete("prompt", { images: [] });

    expect(anthropicMock.stream.mock.calls[0][0].messages).toEqual([
      { role: "user", content: "prompt" },
    ]);
  });
});
