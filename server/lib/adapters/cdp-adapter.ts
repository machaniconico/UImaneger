import { setTimeout as delay } from "node:timers/promises";
import {
  assertLoopbackEndpoint,
  readPngDimensions,
  type CdpEmulationOptions,
  type StreamInputAction,
  type StreamFrame,
  type StreamPreviewAdapter,
} from "../preview-adapter.ts";
import type { UiDescriptor } from "../types.ts";

export interface JsonRpcTransport {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export interface CdpAdapterOptions {
  /** 例: "http://127.0.0.1:9222" または "ws://127.0.0.1:9222/devtools/page/..." */
  endpoint: string;
  /** テスト用 DI: 既定では Node 標準 WebSocket を使用 */
  createTransport?: (wsUrl: string) => Promise<JsonRpcTransport>;
  /** テスト用 DI: 既定では globalThis.fetch を使用 */
  fetchFn?: typeof fetch;
}

interface CdpTargetInfo {
  type?: string;
  webSocketDebuggerUrl?: string;
  title?: string;
}

/** Node 22+ 標準 WebSocket を使った軽量 JSON-RPC トランスポート (依存ゼロ)。 */
export async function createWebSocketRpcTransport(
  wsUrl: string,
  timeoutMs = 8000
): Promise<JsonRpcTransport> {
  assertLoopbackEndpoint(wsUrl);
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (v: Record<string, unknown>) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`WebSocket 接続がタイムアウトしました: ${wsUrl}`));
    }, timeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`WebSocket に接続できませんでした: ${wsUrl}`));
    });
  });

  ws.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id !== "number") return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve((msg.result ?? {}) as Record<string, unknown>);
      }
    } catch {
      // ignore malformed frames
    }
  });

  ws.addEventListener("close", () => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("WebSocket 接続が切断されました。"));
      pending.delete(id);
    }
  });

  return {
    send(method: string, params: Record<string, unknown> = {}) {
      return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error("WebSocket が開いていません。"));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC タイムアウト: ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };
}

/** CDP の flat attributes 配列 ["id","btn","class","a b"] を Record へ変換 */
export function parseCdpAttributes(attrs?: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(attrs)) return out;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    const k = String(attrs[i]);
    const v = String(attrs[i + 1]);
    out[k] = v;
  }
  return out;
}

export function validateCdpEmulationOptions(value: unknown): asserts value is CdpEmulationOptions {
  const fields = ["width", "height", "deviceScaleFactor", "mobile", "hasTouch", "userAgent", "colorScheme"];
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.includes(key))) {
    throw new Error("エミュレーション設定の形式が不正です。");
  }
  const { width, height, deviceScaleFactor, mobile, hasTouch, userAgent, colorScheme } = value as Record<string, unknown>;
  for (const size of [width, height]) {
    if (typeof size !== "number" || !Number.isInteger(size) || size < 160 || size > 4096) {
      throw new Error("幅と高さは 160〜4096 の整数で指定してください。");
    }
  }
  if (typeof deviceScaleFactor !== "number" || !Number.isFinite(deviceScaleFactor) ||
      deviceScaleFactor < 0.5 || deviceScaleFactor > 6) {
    throw new Error("deviceScaleFactor は 0.5〜6 の数値で指定してください。");
  }
  if (typeof mobile !== "boolean" || (hasTouch !== undefined && typeof hasTouch !== "boolean")) {
    throw new Error("mobile と hasTouch は真偽値で指定してください。");
  }
  if (userAgent !== undefined && (typeof userAgent !== "string" || userAgent.length > 512 || /[\r\n\0]/.test(userAgent))) {
    throw new Error("userAgent は改行や NUL を含まない 512 文字以内の文字列で指定してください。");
  }
  if (colorScheme !== undefined && colorScheme !== "light" && colorScheme !== "dark") {
    throw new Error("colorScheme は light または dark で指定してください。");
  }
}

/**
 * Electron / Tauri (WebView2) / Chromium 系の実ウィンドウに接続する CDP アダプタ。
 * --remote-debugging-port=9222 で起動した対象ウィンドウを画面キャプチャ＋座標ヒットテストする。
 */
export class CdpPreviewAdapter implements StreamPreviewAdapter {
  readonly kind = "cdp" as const;
  readonly capabilities = { emulation: true, input: true };
  private currentEmulation: CdpEmulationOptions | null = null;
  private frameScale: { x: number; y: number } | null = null;
  readonly label: string;
  private readonly endpoint: string;
  private readonly createTransport: (wsUrl: string) => Promise<JsonRpcTransport>;
  private readonly fetchFn: typeof fetch;
  private transport: JsonRpcTransport | null = null;

  constructor(options: CdpAdapterOptions) {
    const parsed = assertLoopbackEndpoint(options.endpoint);
    this.endpoint = parsed.toString();
    this.label = `CDP (${parsed.host})`;
    this.createTransport = options.createTransport ?? createWebSocketRpcTransport;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  private async resolveWsUrl(): Promise<string> {
    const parsed = new URL(this.endpoint);
    if (parsed.protocol === "ws:") return this.endpoint;

    const listUrl = new URL("/json", parsed).toString();
    const res = await this.fetchFn(listUrl);
    if (!res.ok) {
      throw new Error(`CDP ターゲット一覧を取得できませんでした (${res.status}): ${listUrl}`);
    }
    const targets = (await res.json()) as CdpTargetInfo[];
    const page =
      targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ??
      targets.find((t) => Boolean(t.webSocketDebuggerUrl));
    if (!page?.webSocketDebuggerUrl) {
      throw new Error("デバッグ可能な CDP ページが見つかりませんでした。");
    }
    assertLoopbackEndpoint(page.webSocketDebuggerUrl);
    return page.webSocketDebuggerUrl;
  }

  async connect(): Promise<void> {
    const wsUrl = await this.resolveWsUrl();
    this.transport = await this.createTransport(wsUrl);
    await this.transport.send("Page.enable").catch(() => {});
    await this.transport.send("DOM.enable").catch(() => {});
  }

  private async readDevicePixelRatio(rpc: JsonRpcTransport): Promise<number> {
    try {
      const response = await rpc.send("Runtime.evaluate", {
        expression: "window.devicePixelRatio",
        returnByValue: true,
      });
      const dpr = (response.result as { value?: unknown } | undefined)?.value;
      return typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0 && dpr <= 10 ? dpr : 1;
    } catch {
      return 1;
    }
  }

  async captureFrame(): Promise<StreamFrame> {
    const rpc = this.transport;
    if (!rpc) throw new Error("CDP に接続されていません。");
    const result = await rpc.send("Page.captureScreenshot", {
      format: "png",
    });
    const dataBase64 = typeof result.data === "string" ? result.data : "";
    if (!dataBase64) {
      throw new Error("CDP スクリーンショットの取得に失敗しました。");
    }
    const buf = Buffer.from(dataBase64, "base64");
    const { width, height } = readPngDimensions(buf);
    const emulation = this.currentEmulation;
    if (emulation) {
      // Actual PNG dimensions account for rounded fractional DPR and unscaled captures.
      this.frameScale = width && height ? { x: width / emulation.width, y: height / emulation.height } : null;
    } else {
      // Layout viewport dimensions exclude scrollbars that appear in the screenshot.
      const dpr = await this.readDevicePixelRatio(rpc);
      this.frameScale = { x: dpr, y: dpr };
    }
    return {
      mimeType: "image/png",
      dataBase64,
      width,
      height,
      capturedAt: Date.now(),
    };
  }

  getEmulation(): CdpEmulationOptions | null {
    return this.currentEmulation && { ...this.currentEmulation };
  }

  async setEmulation(options: CdpEmulationOptions | null): Promise<void> {
    const rpc = this.transport;
    if (!rpc) throw new Error("CDP に接続されていません。");
    if (options !== null) {
      validateCdpEmulationOptions(options);
      options = { ...options };
    }
    const previous = this.currentEmulation;
    try {
      await this.writeEmulationOverrides(rpc, options, Boolean(previous?.userAgent));
    } catch (error) {
      await this.writeEmulationOverrides(rpc, previous, true, true);
      throw error;
    }
    this.currentEmulation = options;
    this.frameScale = null;
  }

  private async writeEmulationOverrides(
    rpc: JsonRpcTransport,
    options: CdpEmulationOptions | null,
    resetUserAgent: boolean,
    bestEffort = false,
  ): Promise<void> {
    const send = async (...args: Parameters<JsonRpcTransport["send"]>) => {
      try {
        await rpc.send(...args);
      } catch (error) {
        // During rollback, attempt every override and preserve the original error.
        if (!bestEffort) throw error;
      }
    };
    if (options === null) {
      await send("Emulation.clearDeviceMetricsOverride");
      await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    } else {
      const { width, height, deviceScaleFactor, mobile, hasTouch } = options;
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile });
      const enabled = hasTouch ?? mobile;
      await send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: enabled ? 5 : 1 });
    }
    if (!options || options.userAgent !== undefined || resetUserAgent) {
      await send("Emulation.setUserAgentOverride", { userAgent: options?.userAgent ?? "" });
    }
    await send("Emulation.setEmulatedMedia", {
      features: options?.colorScheme ? [{ name: "prefers-color-scheme", value: options.colorScheme }] : [],
    });
  }

  private cssPoint(x: number, y: number) {
    const dpr = this.currentEmulation?.deviceScaleFactor ?? 1;
    const scaleX = this.frameScale?.x ?? dpr;
    const scaleY = this.frameScale?.y ?? dpr;
    return { x: Math.max(0, x / scaleX), y: Math.max(0, y / scaleY) };
  }

  async sendInput(action: StreamInputAction): Promise<void> {
    const rpc = this.transport;
    if (!rpc) throw new Error("CDP に接続されていません。");
    if (action.type === "text") {
      if (typeof action.text !== "string" || !action.text.length || action.text.length > 500) {
        throw new Error("入力テキストは 1〜500 文字で指定してください。");
      }
      await rpc.send("Input.insertText", { text: action.text });
      return;
    }
    if (action.type === "key") {
      if (action.key === "back") {
        await rpc.send("Runtime.evaluate", { expression: "history.back()" });
      } else if (action.key === "enter") {
        const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
        await rpc.send("Input.dispatchKeyEvent", { type: "keyDown", ...enter, text: "\r", unmodifiedText: "\r" });
        await rpc.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
      } else {
        throw new Error("CDP で利用できるキーは back と enter のみです。");
      }
      return;
    }

    const touch = this.currentEmulation?.hasTouch ?? this.currentEmulation?.mobile;
    const start = action.type === "tap" ? this.cssPoint(action.x, action.y) : this.cssPoint(action.x1, action.y1);
    const end = action.type === "tap" ? start : this.cssPoint(action.x2, action.y2);
    if (touch) {
      await rpc.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
    } else {
      if (action.type === "tap") await rpc.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
      await rpc.send("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", buttons: 1, clickCount: 1 });
    }
    try {
      if (action.type === "swipe") {
        for (let i = 1; i <= 3; i++) {
          await delay((action.durationMs ?? 300) / 3);
          const point = {
            x: start.x + (end.x - start.x) * (i / 3),
            y: start.y + (end.y - start.y) * (i / 3),
          };
          if (touch) {
            await rpc.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
          } else {
            await rpc.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: "left", buttons: 1 });
          }
        }
      }
    } finally {
      if (touch) {
        await rpc.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await rpc.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...end, button: "left", clickCount: 1 });
      }
    }
  }

  async hitTest(x: number, y: number): Promise<UiDescriptor | null> {
    if (!this.transport) throw new Error("CDP に接続されていません。");
    const point = this.cssPoint(x, y);
    const loc = await this.transport.send("DOM.getNodeForLocation", {
      x: Math.round(point.x),
      y: Math.round(point.y),
      includeUserAgentShadowDOM: false,
    });
    const backendNodeId = loc.backendNodeId as number | undefined;
    const nodeId = loc.nodeId as number | undefined;
    if (!backendNodeId && !nodeId) return null;

    const desc = await this.transport.send("DOM.describeNode", {
      ...(backendNodeId ? { backendNodeId } : { nodeId }),
      depth: 1,
    });
    const node = (desc.node ?? {}) as {
      localName?: string;
      nodeName?: string;
      attributes?: string[];
      children?: Array<{ nodeType?: number; nodeValue?: string }>;
    };
    const tag = (node.localName || node.nodeName || "div").toLowerCase();
    const attrs = parseCdpAttributes(node.attributes);
    const id = attrs.id || undefined;
    const classes = (attrs.class ?? "")
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const textSnippet =
      node.children
        ?.filter((c) => c.nodeType === 3 && typeof c.nodeValue === "string")
        .map((c) => c.nodeValue!.trim())
        .filter(Boolean)
        .join(" ")
        .slice(0, 120) || undefined;

    const hints: Record<string, string> = {};
    for (const key of ["data-testid", "aria-label", "name", "title"]) {
      if (attrs[key]) hints[key] = attrs[key];
    }

    return {
      adapter: "cdp",
      tag,
      id,
      classes,
      attrs,
      textSnippet,
      domPath: id ? `${tag}#${id}` : tag,
      accessibilityId: attrs["aria-label"] || attrs["data-testid"] || id,
      hints: Object.keys(hints).length > 0 ? hints : undefined,
    };
  }

  async disconnect(): Promise<void> {
    this.currentEmulation = null;
    this.frameScale = null;
    if (!this.transport) return;
    const t = this.transport;
    this.transport = null;
    await t.close();
  }
}
