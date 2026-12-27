import { startProxy, type ProxyHandle } from "./proxy.ts";
import type { LoopbackHost } from "./runner.ts";
import type { PreviewMode, UiDescriptor } from "./types.ts";

export interface PreviewStartOptions {
  targetPort: number;
  proxyPort: number;
  targetHost?: LoopbackHost;
  parentOrigins?: readonly string[];
}

export interface PreviewHandle {
  readonly mode: PreviewMode;
  readonly port: number;
  close(): Promise<void>;
}

export interface StreamFrame {
  mimeType: "image/png" | "image/jpeg";
  dataBase64: string;
  width: number;
  height: number;
  capturedAt: number;
}

export type StreamAdapterKind = "cdp" | "flutter" | "android" | "ios";

export interface CdpEmulationOptions {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  hasTouch?: boolean;
  userAgent?: string;
  colorScheme?: "light" | "dark";
}

export type StreamInputAction =
  | { type: "tap"; x: number; y: number }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; durationMs?: number }
  | { type: "key"; key: "back" | "home" | "recents" | "enter" }
  | { type: "text"; text: string };

export interface StreamCapabilities {
  emulation?: boolean;
  input?: boolean;
  keys?: readonly Extract<StreamInputAction, { type: "key" }>["key"][];
}

export interface StreamStatus {
  emulation?: CdpEmulationOptions | null;
  capabilities?: StreamCapabilities;
  connected: boolean;
  kind?: StreamAdapterKind;
  label?: string;
}

/**
 * プレビュー取得・要素選択の抽象アダプタ契約 (HTTP iframe 系)。
 */
export interface PreviewAdapter {
  readonly mode: PreviewMode;
  start(options: PreviewStartOptions): Promise<PreviewHandle>;
  hitTest?(x: number, y: number): Promise<UiDescriptor | null>;
}

/**
 * 非 iframe 系 (CDP / Flutter VM Service / Android ADB 等) のストリーム型アダプタ契約。
 */
export interface StreamPreviewAdapter {
  readonly kind: StreamAdapterKind;
  readonly label: string;
  readonly capabilities?: StreamStatus["capabilities"];
  setEmulation?(options: CdpEmulationOptions | null): Promise<void>;
  getEmulation?(): CdpEmulationOptions | null;
  sendInput?(action: StreamInputAction): Promise<void>;
  connect(): Promise<void>;
  captureFrame(): Promise<StreamFrame>;
  hitTest(x: number, y: number): Promise<UiDescriptor | null>;
  disconnect(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * SSRF 防止のため、CDP / Flutter VM Service の接続先をループバックホストのみに制限する。
 */
export function assertLoopbackEndpoint(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`無効なエンドポイント URL です: ${rawUrl}`);
  }
  const allowedProtocols = new Set(["http:", "ws:"]);
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(`許可されていないプロトコルです (${parsed.protocol})。http:// または ws:// のループバック先のみ許可されます。`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`ループバック以外のホスト (${parsed.hostname}) への接続は許可されていません。`);
  }
  return parsed;
}

/** PNG バッファの IHDR チャンクから幅・高さを読み取る (依存ゼロ)。 */
export function readPngDimensions(buf: Uint8Array): { width: number; height: number } {
  // PNG signature (8 bytes) + IHDR length (4) + "IHDR" (4) + width (4) + height (4) = 24 bytes
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    return {
      width: view.getUint32(16, false),
      height: view.getUint32(20, false),
    };
  }
  return { width: 0, height: 0 };
}

/** 現行 HTTP プロキシ + DOM Inspector 注入を PreviewAdapter 契約でラップした実装。 */
export class HttpIframeAdapter implements PreviewAdapter {
  readonly mode: PreviewMode = "iframe";

  async start(options: PreviewStartOptions): Promise<PreviewHandle> {
    const handle: ProxyHandle = await startProxy(
      options.targetPort,
      options.proxyPort,
      options.targetHost,
      { parentOrigins: options.parentOrigins }
    );
    return {
      mode: this.mode,
      port: handle.port,
      close: () => handle.close(),
    };
  }
}

export const defaultPreviewAdapter: PreviewAdapter = new HttpIframeAdapter();
