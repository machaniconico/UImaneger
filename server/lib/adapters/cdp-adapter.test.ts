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

describe("CDP emulation and input", () => {
  const metrics = { width: 400, height: 800, mobile: true, deviceScaleFactor: 3 };
  async function setup(width = 1200, height = 2400) {
    const send = vi.fn<JsonRpcTransport["send"]>(async method =>
      method === "Page.captureScreenshot" ? { data: makeMinimalPng(width, height) } : {});
    const adapter = new CdpPreviewAdapter({
      endpoint: "ws://localhost:9222",
      createTransport: async () => ({ send, close: async () => {} }),
    });
    await adapter.connect();
    send.mockClear();
    return { adapter, send };
  }

  it("applies overrides, protects stored settings, resets and clears on disconnect", async () => {
    const { adapter, send } = await setup();
    const options = { ...metrics, userAgent: "mobile", colorScheme: "dark" as const };
    expect(adapter.capabilities).toEqual({ input: true, emulation: true });
    await adapter.setEmulation(options);
    expect(send.mock.calls).toEqual([
      ["Emulation.setDeviceMetricsOverride", metrics],
      ["Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }],
      ["Emulation.setUserAgentOverride", { userAgent: "mobile" }],
      ["Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] }],
    ]);
    adapter.getEmulation()!.width = 222;
    expect(adapter.getEmulation()).toEqual(options);
    options.width = 350;
    expect(adapter.getEmulation()?.width).toBe(400);
    send.mockClear();
    await adapter.setEmulation(null);
    expect(adapter.getEmulation()).toBeNull();
    expect(send.mock.calls).toEqual([
      ["Emulation.clearDeviceMetricsOverride"],
      ["Emulation.setTouchEmulationEnabled", { enabled: false }],
      ["Emulation.setUserAgentOverride", { userAgent: "" }],
      ["Emulation.setEmulatedMedia", { features: [] }],
    ]);
    await adapter.setEmulation(metrics);
    await adapter.disconnect();
    expect(adapter.getEmulation()).toBeNull();
  });

  it.each([
    { width: 159 }, { height: 4097 }, { height: 160.5 }, { width: Infinity },
    { deviceScaleFactor: NaN }, { deviceScaleFactor: 0.49 }, { deviceScaleFactor: 6.01 },
    { userAgent: "a\rb" }, { userAgent: "a\nb" }, { userAgent: "a\0b" }, { userAgent: "x".repeat(513) },
  ])("rejects invalid overrides before sending RPCs %o", async overrides => {
    const { adapter, send } = await setup();
    await expect(adapter.setEmulation({ ...metrics, ...overrides })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it.each([[1200, 2400, 3], [800, 1600, 2], [400, 800, 1]])(
    "maps %i×%i screenshot pixels to CSS for selection and touch", async (width, height, scale) => {
      const { adapter, send } = await setup(width, height);
      await adapter.setEmulation(metrics);
      await adapter.captureFrame();
      send.mockClear();
      await adapter.hitTest(90, 180);
      await adapter.sendInput({ type: "tap", x: 90, y: 180 });
      const point = { x: 90 / scale, y: 180 / scale };
      expect(send.mock.calls).toEqual([
        ["DOM.getNodeForLocation", { ...point, includeUserAgentShadowDOM: false }],
        ["Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] }],
        ["Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }],
      ]);
    }
  );

  it("uses window.devicePixelRatio to map unemulated DPR 2 taps and hit tests", async () => {
    const { adapter, send } = await setup(800, 1600);
    const originalSend = send.getMockImplementation()!;
    send.mockImplementation(async (...args) => args[0] === "Runtime.evaluate"
      ? { result: { value: 2 } }
      : originalSend(...args));

    await adapter.captureFrame();
    expect(send).toHaveBeenCalledWith("Runtime.evaluate", { expression: "window.devicePixelRatio", returnByValue: true });
    await adapter.sendInput({ type: "tap", x: 600, y: 1200 });
    await adapter.hitTest(600, 1200);
    expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", expect.objectContaining({ type: "mousePressed", x: 300, y: 600 }));
    expect(send).toHaveBeenLastCalledWith("DOM.getNodeForLocation", { x: 300, y: 600, includeUserAgentShadowDOM: false });

    send.mockImplementation(async (...args) => {
      if (args[0] === "Runtime.evaluate") throw new Error("Unsupported");
      return originalSend(...args);
    });
    await adapter.captureFrame();
    await adapter.hitTest(600, 1200);
    expect(send).toHaveBeenLastCalledWith("DOM.getNodeForLocation", { x: 600, y: 1200, includeUserAgentShadowDOM: false });
  });

  it("preserves DPR 1 hit coordinates when a 15px scrollbar reduces the layout width", async () => {
    const { adapter, send } = await setup(1200, 800);
    const originalSend = send.getMockImplementation()!;
    send.mockImplementation(async (...args) => {
      if (args[0] === "Runtime.evaluate") return { result: { value: 1 } };
      if (args[0] === "Page.getLayoutMetrics") return { cssLayoutViewport: { clientWidth: 1185, clientHeight: 800 } };
      return originalSend(...args);
    });

    await adapter.captureFrame();
    await adapter.hitTest(1180, 400);
    expect(send).toHaveBeenLastCalledWith("DOM.getNodeForLocation", { x: 1180, y: 400, includeUserAgentShadowDOM: false });
  });

  it("clears overrides after a partial apply and preserves unemulated tap coordinates", async () => {
    const { adapter, send } = await setup();
    const failure = new Error("Media override failed");
    send.mockImplementation(async (method, params) => {
      if (method === "Emulation.setEmulatedMedia" && (params?.features as unknown[]).length > 0) throw failure;
      return {};
    });

    await expect(adapter.setEmulation({ ...metrics, userAgent: "mobile", colorScheme: "dark" })).rejects.toBe(failure);
    expect(send.mock.calls.slice(4)).toEqual([
      ["Emulation.clearDeviceMetricsOverride"],
      ["Emulation.setTouchEmulationEnabled", { enabled: false }],
      ["Emulation.setUserAgentOverride", { userAgent: "" }],
      ["Emulation.setEmulatedMedia", { features: [] }],
    ]);
    expect(adapter.getEmulation()).toBeNull();
    await adapter.sendInput({ type: "tap", x: 600, y: 1200 });
    expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", expect.objectContaining({ type: "mousePressed", x: 600, y: 1200 }));
  });

  it("attempts to restore every previous override after a partial reset even if one rollback command fails", async () => {
    const { adapter, send } = await setup();
    const previous = { ...metrics, userAgent: "mobile", colorScheme: "dark" as const };
    await adapter.setEmulation(previous);
    send.mockClear();
    const failure = new Error("Media reset failed");
    send.mockImplementation(async (method, params) => {
      if (method === "Emulation.setEmulatedMedia" && (params?.features as unknown[]).length === 0) throw failure;
      if (method === "Emulation.setTouchEmulationEnabled" && params?.enabled) throw new Error("Touch rollback failed");
      return {};
    });

    await expect(adapter.setEmulation(null)).rejects.toBe(failure);
    expect(send.mock.calls.slice(4)).toEqual([
      ["Emulation.setDeviceMetricsOverride", metrics],
      ["Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }],
      ["Emulation.setUserAgentOverride", { userAgent: "mobile" }],
      ["Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] }],
    ]);
    expect(adapter.getEmulation()).toEqual(previous);
  });

  it("uses DPR before capture, honors disabled touch and restores mouse coordinates on reset", async () => {
    const { adapter, send } = await setup();
    await adapter.setEmulation({ ...metrics, hasTouch: false });
    expect(send).toHaveBeenCalledWith("Emulation.setTouchEmulationEnabled", { enabled: false, maxTouchPoints: 1 });
    send.mockClear();
    await adapter.sendInput({ type: "tap", x: 90, y: 180 });
    expect(send.mock.calls.map(([, params]) => params)).toMatchObject([
      { type: "mouseMoved", x: 30, y: 60 },
      { type: "mousePressed", button: "left", clickCount: 1, x: 30, y: 60 },
      { type: "mouseReleased", button: "left", clickCount: 1, x: 30, y: 60 },
    ]);
    await adapter.setEmulation(null);
    await adapter.hitTest(90, 180);
    expect(send).toHaveBeenLastCalledWith("DOM.getNodeForLocation", expect.objectContaining({ x: 90, y: 180 }));
  });

  it.each([true, false])("interpolates three swipe moves with touch=%s", async hasTouch => {
    const { adapter, send } = await setup();
    await adapter.setEmulation({ ...metrics, hasTouch });
    send.mockClear();
    await adapter.sendInput({ type: "swipe", x1: 90, y1: 0, x2: 0, y2: 180, durationMs: 50 });
    const events = send.mock.calls.map(([, params]) => params!);
    expect(events.map(e => e.type)).toEqual(hasTouch
      ? ["touchStart", "touchMove", "touchMove", "touchMove", "touchEnd"]
      : ["mousePressed", "mouseMoved", "mouseMoved", "mouseMoved", "mouseReleased"]);
    const moves = events.slice(1, 4);
    expect(hasTouch ? moves.map(e => (e.touchPoints as unknown[])[0]) : moves).toMatchObject([
      { x: 20, y: 20 }, { x: 10, y: 40 }, { x: 0, y: 60 },
    ]);
  });

  it("inserts text, forwards Enter and back, rejects unsupported keys and long text", async () => {
    const { adapter, send } = await setup();
    await adapter.sendInput({ type: "text", text: "入力" });
    await adapter.sendInput({ type: "key", key: "enter" });
    await adapter.sendInput({ type: "key", key: "back" });
    await expect(adapter.sendInput({ type: "text", text: "a".repeat(501) })).rejects.toThrow(/500/);
    for (const key of ["home", "recents"] as const) {
      await expect(adapter.sendInput({ type: "key", key })).rejects.toThrow(/CDP/);
    }
    expect(send.mock.calls).toMatchObject([
      ["Input.insertText", { text: "入力" }],
      ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", text: "\r", unmodifiedText: "\r" }],
      ["Input.dispatchKeyEvent", { type: "keyUp", key: "Enter" }],
      ["Runtime.evaluate", { expression: "history.back()" }],
    ]);
    expect(send.mock.calls[2][1]).not.toHaveProperty("text");
  });
});
