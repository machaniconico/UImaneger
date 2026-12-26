import { AndroidAdbAdapter } from "../lib/adapters/android-adapter.ts";
import { CdpPreviewAdapter } from "../lib/adapters/cdp-adapter.ts";
import { FlutterVmServiceAdapter } from "../lib/adapters/flutter-adapter.ts";
import {
  captureStreamFrame,
  connectStreamAdapter,
  disconnectStreamAdapter,
  getStreamStatus,
  hitTestStream,
} from "../lib/stream-session.ts";
import { readJsonBody, type ApiAppEnv } from "./api-shared.ts";
import type { Hono } from "hono";

export function registerPreviewStreamRoutes(api: Hono<ApiAppEnv>): void {
  // =========================================================================
  // ストリーム型プレビュー API (CDP / Flutter VM Service / Android ADB)
  // =========================================================================

  api.get("/preview/stream/status", (c) => {
    return c.json(getStreamStatus());
  });

  api.post("/preview/stream/connect", async (c) => {
    const body = await readJsonBody<{
      kind?: unknown;
      endpoint?: unknown;
      serial?: unknown;
    }>(c);
    if (body instanceof Response) return body;

    const kind = typeof body.kind === "string" ? body.kind : "";
    try {
      if (kind === "cdp") {
        const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
        if (!endpoint) {
          return c.json({ error: "CDP エンドポイント URL (例: http://127.0.0.1:9222) を指定してください。" }, 400);
        }
        const status = await connectStreamAdapter(new CdpPreviewAdapter({ endpoint }));
        return c.json({ ok: true, status });
      }
      if (kind === "flutter") {
        const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
        if (!endpoint) {
          return c.json({ error: "Flutter VM Service URL (例: http://127.0.0.1:54321/.../) を指定してください。" }, 400);
        }
        const status = await connectStreamAdapter(new FlutterVmServiceAdapter({ endpoint }));
        return c.json({ ok: true, status });
      }
      if (kind === "android") {
        const serial = typeof body.serial === "string" ? body.serial.trim() : undefined;
        const status = await connectStreamAdapter(new AndroidAdbAdapter({ serial }));
        return c.json({ ok: true, status });
      }
      return c.json(
        { error: "未対応のアダプタ種別です。cdp / flutter / android のいずれかを指定してください。" },
        400
      );
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : String(e) },
        400
      );
    }
  });

  api.post("/preview/stream/disconnect", async (c) => {
    await disconnectStreamAdapter();
    return c.json({ ok: true, status: getStreamStatus() });
  });

  api.get("/preview/stream/frame", async (c) => {
    try {
      const frame = await captureStreamFrame();
      return c.json({ ok: true, frame });
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : String(e) },
        400
      );
    }
  });

  api.post("/preview/stream/hit-test", async (c) => {
    const body = await readJsonBody<{ x?: unknown; y?: unknown }>(c);
    if (body instanceof Response) return body;
    if (
      typeof body.x !== "number" ||
      typeof body.y !== "number" ||
      !Number.isFinite(body.x) ||
      !Number.isFinite(body.y) ||
      body.x < 0 ||
      body.y < 0
    ) {
      return c.json({ error: "x, y は 0 以上の有限数値で指定してください。" }, 400);
    }
    try {
      const descriptor = await hitTestStream(body.x, body.y);
      return c.json({ ok: true, descriptor });
    } catch (e) {
      return c.json(
        { error: e instanceof Error ? e.message : String(e) },
        400
      );
    }
  });
}
