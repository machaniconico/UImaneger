import { describe, expect, it, vi } from "vitest";
import {
  FlutterVmServiceAdapter,
  diagnosticsNodeToDescriptor,
  normalizeFlutterVmServiceUrl,
} from "./flutter-adapter.ts";
import type { JsonRpcTransport } from "./cdp-adapter.ts";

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

describe("FlutterVmServiceAdapter", () => {
  it("normalizes http VM Service URL to ws://.../ws and blocks remote hosts", () => {
    expect(normalizeFlutterVmServiceUrl("http://127.0.0.1:54321/abc=/")).toBe(
      "ws://127.0.0.1:54321/abc=/ws"
    );
    expect(() => normalizeFlutterVmServiceUrl("http://10.0.0.5:54321/abc=/")).toThrow();
  });

  it("maps DiagnosticsNode with creationLocation to high-precision UiDescriptor", () => {
    const desc = diagnosticsNodeToDescriptor({
      widgetRuntimeType: "ElevatedButton",
      textPreview: "今すぐ始める",
      valueId: "inspector-12",
      creationLocation: {
        file: "file:///project/lib/home_page.dart",
        line: 42,
        column: 12,
      },
      properties: [{ name: "key", description: "[<'cta_start_btn'>]" }],
    });

    expect(desc).toMatchObject({
      adapter: "flutter",
      tag: "ElevatedButton",
      widgetType: "ElevatedButton",
      id: "cta_start_btn",
      accessibilityId: "cta_start_btn",
      textSnippet: "今すぐ始める",
      source: {
        fileName: "file:///project/lib/home_page.dart",
        lineNumber: 42,
        columnNumber: 12,
      },
    });
  });

  it("connects, captures screenshot, and performs hitTest via VM Service JSON-RPC", async () => {
    const png = makeMinimalPng(390, 844);
    const send = vi.fn(async (method: string) => {
      if (method === "getVM") {
        return { isolates: [{ id: "isolates/100", name: "main" }] };
      }
      if (method === "_flutter.screenshot") {
        return { screenshot: png };
      }
      if (method === "ext.flutter.inspector.getSelectedSummaryWidget") {
        return {
          result: {
            widgetRuntimeType: "Text",
            textPreview: "Welcome",
            creationLocation: {
              file: "/app/lib/main.dart",
              line: 18,
              column: 7,
            },
          },
        };
      }
      return {};
    });
    const close = vi.fn(async () => {});
    const mockTransport: JsonRpcTransport = { send, close };

    const adapter = new FlutterVmServiceAdapter({
      endpoint: "http://127.0.0.1:54321/tok=/",
      createTransport: async () => mockTransport,
    });

    await adapter.connect();
    const frame = await adapter.captureFrame();
    expect(frame.width).toBe(390);
    expect(frame.height).toBe(844);

    const desc = await adapter.hitTest(100, 200);
    expect(desc?.source).toEqual({
      fileName: "/app/lib/main.dart",
      lineNumber: 18,
      columnNumber: 7,
    });
    expect(desc?.textSnippet).toBe("Welcome");

    await adapter.disconnect();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
