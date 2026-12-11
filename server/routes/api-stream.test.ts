import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { disconnectStreamAdapter } from "../lib/stream-session.ts";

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
