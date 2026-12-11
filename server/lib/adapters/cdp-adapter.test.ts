import { describe, expect, it, vi } from "vitest";
import { CdpPreviewAdapter, type JsonRpcTransport } from "./cdp-adapter.ts";
import { assertLoopbackEndpoint, readPngDimensions } from "../preview-adapter.ts";

function makeMinimalPng(width: number, height: number): string {
  const buf = Buffer.alloc(24);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString("base64");
}

describe("preview-adapter helpers", () => {
  it("allows loopback http/ws endpoints and rejects remote hosts or other schemes", () => {
    expect(assertLoopbackEndpoint("http://127.0.0.1:9222").hostname).toBe("127.0.0.1");
    expect(assertLoopbackEndpoint("ws://localhost:9222/devtools/page/1").hostname).toBe("localhost");
    expect(() => assertLoopbackEndpoint("http://192.168.1.10:9222")).toThrow();
    expect(() => assertLoopbackEndpoint("file:///etc/passwd")).toThrow();
  });

  it("reads PNG width and height from IHDR", () => {
    const buf = Buffer.from(makeMinimalPng(1280, 720), "base64");
    expect(readPngDimensions(buf)).toEqual({ width: 1280, height: 720 });
  });
});

describe("CdpPreviewAdapter", () => {
  it("discovers target via /json, captures screenshot, and performs hitTest into UiDescriptor", async () => {
    const png = makeMinimalPng(800, 600);
    const send = vi.fn(async (method: string) => {
      if (method === "Page.captureScreenshot") return { data: png };
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 42 };
      if (method === "DOM.describeNode") {
        return {
          node: {
            localName: "button",
            attributes: ["id", "save-btn", "class", "btn primary", "data-testid", "electron-save"],
            children: [{ nodeType: 3, nodeValue: "保存する" }],
          },
        };
      }
      return {};
    });
    const close = vi.fn(async () => {});
    const mockTransport: JsonRpcTransport = { send, close };

    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => [
        { type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/ABC" },
      ],
    })) as unknown as typeof fetch;

    const adapter = new CdpPreviewAdapter({
      endpoint: "http://127.0.0.1:9222",
      fetchFn,
      createTransport: async (wsUrl) => {
        expect(wsUrl).toBe("ws://127.0.0.1:9222/devtools/page/ABC");
        return mockTransport;
      },
    });

    await adapter.connect();
    const frame = await adapter.captureFrame();
    expect(frame.width).toBe(800);
    expect(frame.height).toBe(600);
    expect(frame.mimeType).toBe("image/png");

    const desc = await adapter.hitTest(120.4, 240.6);
    expect(desc).toMatchObject({
      adapter: "cdp",
      tag: "button",
      id: "save-btn",
      classes: ["btn", "primary"],
      textSnippet: "保存する",
      accessibilityId: "electron-save",
    });

    await adapter.disconnect();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
