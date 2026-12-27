import { AndroidAdbAdapter } from "../lib/adapters/android-adapter.ts";
import type { StreamInputAction } from "../lib/preview-adapter.ts";
import { CdpPreviewAdapter, validateCdpEmulationOptions } from "../lib/adapters/cdp-adapter.ts";
import { FlutterVmServiceAdapter } from "../lib/adapters/flutter-adapter.ts";
import {
  captureStreamFrame,
  connectStreamAdapter,
  disconnectStreamAdapter,
  getStreamStatus,
  hitTestStream,
  sendStreamInput,
  setStreamEmulation,
} from "../lib/stream-session.ts";
import { readJsonBody, type ApiAppEnv } from "./api-shared.ts";
import type { Hono } from "hono";

function validateInput(body: Record<string, unknown>): asserts body is Record<string, unknown> & StreamInputAction {
  function checkFields(...fields: string[]) {
    if (Object.keys(body).some(key => key !== "type" && !fields.includes(key))) {
      throw new Error("画面操作に不要な項目が含まれています。");
    }
  }
  function checkCoordinates(...values: unknown[]) {
    if (values.some(v => typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
      throw new Error("座標は 0 以上の有限数値で指定してください。");
    }
  }
  switch (body.type) {
    case "tap":
      checkFields("x", "y");
      checkCoordinates(body.x, body.y);
      break;
    case "swipe": {
      checkFields("x1", "y1", "x2", "y2", "durationMs");
      checkCoordinates(body.x1, body.y1, body.x2, body.y2);
      const ms = body.durationMs;
      if (ms !== undefined && (typeof ms !== "number" || !Number.isFinite(ms) || ms < 50 || ms > 5000)) {
        throw new Error("スワイプ時間は 50〜5000 ミリ秒で指定してください。");
      }
      break;
    }
    case "key":
      checkFields("key");
      if (typeof body.key !== "string" || !["back", "home", "recents", "enter"].includes(body.key)) {
        throw new Error("キーは back、home、recents、enter のいずれかを指定してください。");
      }
      break;
    case "text":
      checkFields("text");
      if (typeof body.text !== "string" || !body.text.length || body.text.length > 500) {
        throw new Error("入力テキストは 1〜500 文字で指定してください。");
      }
      break;
    default:
      throw new Error("画面操作の種類が不正です。");
  }
}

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

  api.post("/preview/stream/emulate", async (c) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    try {
      const options = body.reset === true && Object.keys(body).length === 1 ? null : body;
      if (options) validateCdpEmulationOptions(options);
      const status = await setStreamEmulation(options);
      return c.json({ ok: true, status });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
  });

  api.post("/preview/stream/input", async (c) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    try {
      validateInput(body);
      await sendStreamInput(body);
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 400);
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
