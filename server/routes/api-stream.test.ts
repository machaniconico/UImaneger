import { afterEach, describe, expect, it, vi } from "vitest";
import * as ios from "../lib/adapters/ios-adapter.ts";
import * as android from "../lib/adapters/android-adapter.ts";
import { createApp } from "../app.ts";
import { CdpPreviewAdapter } from "../lib/adapters/cdp-adapter.ts";
import { connectStreamAdapter, disconnectStreamAdapter } from "../lib/stream-session.ts";

const HEADERS = {
  host: "localhost:5174",
  origin: "http://localhost:5173",
  "content-type": "application/json",
};

afterEach(async () => {
  await disconnectStreamAdapter();
});

describe("/api/preview/stream/*", () => {
  it("reports disconnected status initially and rejects unknown adapter kinds", async () => {
    const app = createApp({ useLogger: false });

    const statusRes = await app.request("/api/preview/stream/status", {
      headers: { host: "localhost:5174" },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({ connected: false });

    const badKind = await app.request("/api/preview/stream/connect", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ kind: "unknown" }),
    });
    expect(badKind.status).toBe(400);
  });

  it("blocks non-loopback CDP and Flutter endpoints (SSRF guard)", async () => {
    const app = createApp({ useLogger: false });

    const cdpRemote = await app.request("/api/preview/stream/connect", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ kind: "cdp", endpoint: "http://192.168.1.5:9222" }),
    });
    expect(cdpRemote.status).toBe(400);

    const flutterRemote = await app.request("/api/preview/stream/connect", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ kind: "flutter", endpoint: "ws://example.com:54321/ws" }),
    });
    expect(flutterRemote.status).toBe(400);
  });

  it("validates hit-test coordinates and handles disconnect cleanly", async () => {
    const app = createApp({ useLogger: false });

    const badCoords = await app.request("/api/preview/stream/hit-test", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ x: -10, y: 50 }),
    });
    expect(badCoords.status).toBe(400);

    const disc = await app.request("/api/preview/stream/disconnect", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({}),
    });
    expect(disc.status).toBe(200);
    expect(await disc.json()).toEqual({ ok: true, status: { connected: false } });
  });
});

describe("stream emulation and input routes", () => {
  const app = createApp({ useLogger: false });
  const metrics = { width: 160, height: 4096, deviceScaleFactor: 0.5, mobile: true };
  const tap = { type: "tap", x: 0, y: 1.5 };
  const swipe = { type: "swipe", x1: 0, y1: 0, x2: 30, y2: 40 };
  function post(path: string, body: unknown) {
    return app.request(`/api/preview/stream/${path}`, {
      method: "POST", headers: HEADERS, body: JSON.stringify(body),
    });
  }

  it("returns updated status, forwards input, and resets", async () => {
    const methods: string[] = [];
    await connectStreamAdapter(new CdpPreviewAdapter({
      endpoint: "ws://localhost:9222",
      createTransport: async () => ({
        send: async method => { methods.push(method); return {}; },
        close: async () => {},
      }),
    }));
    const applied = await post("emulate", metrics);
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ ok: true, status: {
      emulation: metrics, capabilities: { input: true, emulation: true },
    } });
    for (const action of [tap, { ...swipe, durationMs: 50 }, { type: "text", text: "a".repeat(500) }, { type: "key", key: "enter" }]) {
      const res = await post("input", action);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
    expect(methods).toContain("Input.dispatchTouchEvent");
    const reset = await post("emulate", { reset: true });
    expect(await reset.json()).toMatchObject({ ok: true, status: { emulation: null } });
  });

  it.each([["emulate", metrics], ["input", tap]] as const)("rejects disconnected and unsupported %s", async (path, body) => {
    const disconnected = await post(path, body);
    expect(disconnected.status).toBe(400);
    expect(await disconnected.text()).toContain("接続されていません");
    await connectStreamAdapter({
      kind: "flutter", label: "test", connect: async () => {}, disconnect: async () => {},
      captureFrame: async () => { throw new Error(); }, hitTest: async () => null,
    });
    const unsupported = await post(path, body);
    expect(unsupported.status).toBe(400);
    expect(await unsupported.text()).toMatch(/CDP|対応していません/);
  });

  it.each([
    ["emulate", [{ reset: false }, { reset: true, ...metrics }, { ...metrics, mobile: 1 },
      { ...metrics, width: "160" }, { ...metrics, height: 4097 }, { ...metrics, deviceScaleFactor: 0 },
      { ...metrics, hasTouch: null }, { ...metrics, colorScheme: "auto" }, { ...metrics, userAgent: "abc\r" }]],
    ["input", [{}, { type: "click" }, { ...tap, x: -1 }, { ...tap, y: "1" }, { ...tap, key: "home" },
      { ...swipe, durationMs: 49 }, { ...swipe, durationMs: 5001 }, { ...swipe, durationMs: "50" },
      { ...swipe, x2: -1 }, { type: "key", key: "escape" }, { type: "text", text: "" },
      { type: "text", text: 1 }, { type: "text", text: "a".repeat(501) }]],
  ] as const)("validates %s before checking connection", async (path, bodies) => {
    for (const body of bodies) {
      const res = await post(path, body);
      expect(res.status).toBe(400);
      const error = (await res.json() as { error: string }).error;
      expect(error).toBeTruthy();
      expect(error).not.toContain("接続されていません");
    }
  });
});

describe("native preview routes", () => {
  const app = createApp({ useLogger: false });
  const post = (path: string, body: unknown) => app.request(`/api/preview/${path}`, {
    headers: HEADERS, method: "POST", body: JSON.stringify(body),
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("connects iOS with read-only capabilities and rejects malformed targets", async () => {
    const connect = vi.spyOn(ios.IosSimulatorAdapter.prototype, "connect").mockResolvedValue();
    for (const body of [{ kind: "ios", udid: "-j" }, { kind: "ios", udid: 1 }, { kind: "android", serial: "-d" }]) {
      expect((await post("stream/connect", body)).status).toBe(400);
    }
    expect(connect).not.toHaveBeenCalled();
    const res = await post("stream/connect", { kind: "ios", udid: "booted" });
    expect(await res.json()).toMatchObject({ ok: true, status: {
      kind: "ios", connected: true, capabilities: { input: false, emulation: false },
    } });
  });

  it("returns both inventories even if tools are unavailable", async () => {
    const inventory = {
      android: { adbAvailable: true, emulatorAvailable: false, devices: [], avds: [] },
      ios: { available: false, devices: [], reason: "macOS" },
    };
    vi.spyOn(android, "listAndroidEmulators").mockResolvedValue(inventory.android);
    vi.spyOn(ios, "listIosSimulators").mockResolvedValue(inventory.ios);
    const res = await app.request("/api/preview/emulators", { headers: HEADERS });
    expect(await res.json()).toEqual(inventory);
  });

  it.each([
    ["android/start", "avd", "-list-avds"], ["android/stop", "serial", "USB123"],
    ["ios/boot", "udid", "booted"], ["ios/shutdown", "udid", "-j"],
  ])("validates %s before invoking SDK tools", async (path, field, invalid) => {
    for (const body of [{}, { [field]: 123 }, { [field]: invalid }, { [field]: "ok", extra: true }]) {
      const res = await post(`emulators/${path}`, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: expect.any(String) });
    }
  });
});
