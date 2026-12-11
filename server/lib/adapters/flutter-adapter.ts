import {
  assertLoopbackEndpoint,
  readPngDimensions,
  type StreamFrame,
  type StreamPreviewAdapter,
} from "../preview-adapter.ts";
import type { UiDescriptor } from "../types.ts";
import {
  createWebSocketRpcTransport,
  type JsonRpcTransport,
} from "./cdp-adapter.ts";

export interface FlutterAdapterOptions {
  /** 例: "ws://127.0.0.1:54321/abcdef=/ws" または "http://127.0.0.1:54321/abcdef=/" */
  endpoint: string;
  createTransport?: (wsUrl: string) => Promise<JsonRpcTransport>;
}

export interface FlutterCreationLocation {
  file?: string;
  line?: number;
  column?: number;
}

export interface FlutterDiagnosticsNode {
  description?: string;
  widgetRuntimeType?: string;
  textPreview?: string;
  valueId?: string;
  creationLocation?: FlutterCreationLocation;
  properties?: Array<{ name?: string; value?: unknown; description?: string }>;
}

/** http://127.0.0.1:PORT/TOKEN/ を ws://127.0.0.1:PORT/TOKEN/ws へ正規化 */
export function normalizeFlutterVmServiceUrl(rawUrl: string): string {
  const parsed = assertLoopbackEndpoint(rawUrl);
  if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  }
  if (!parsed.pathname.endsWith("/ws")) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") + "/ws";
  }
  return parsed.toString();
}

/** Flutter DiagnosticsNode から UiDescriptor へ変換する純粋関数 */
export function diagnosticsNodeToDescriptor(
  node: FlutterDiagnosticsNode
): UiDescriptor {
  const widgetType = node.widgetRuntimeType || node.description || "Widget";
  const keyProp = node.properties?.find(
    (p) => p.name === "key" || p.name === "semanticsLabel"
  );
  const rawKey =
    typeof keyProp?.description === "string"
      ? keyProp.description.replace(/^\[<'?|'?>\]$/g, "")
      : undefined;
  const loc = node.creationLocation;
  const source =
    loc?.file && typeof loc.line === "number"
      ? {
          fileName: loc.file,
          lineNumber: loc.line,
          ...(typeof loc.column === "number" ? { columnNumber: loc.column } : {}),
        }
      : undefined;

  return {
    adapter: "flutter",
    tag: widgetType,
    widgetType,
    id: rawKey,
    accessibilityId: rawKey,
    classes: [],
    attrs: {
      ...(node.valueId ? { "data-flutter-id": node.valueId } : {}),
    },
    textSnippet: node.textPreview?.trim() || undefined,
    domPath: widgetType,
    source,
  };
}

/**
 * Flutter VM Service / Widget Inspector プロトコルに接続するアダプタ。
 * Flutter Web (CanvasKit)・Desktop・Mobile のすべてで共通動作し、
 * creationLocation から正確な .dart の file:line:col を取得できる。
 */
export class FlutterVmServiceAdapter implements StreamPreviewAdapter {
  readonly kind = "flutter" as const;
  readonly label: string;
  private readonly wsUrl: string;
  private readonly createTransport: (wsUrl: string) => Promise<JsonRpcTransport>;
  private transport: JsonRpcTransport | null = null;
  private isolateId: string | null = null;

  constructor(options: FlutterAdapterOptions) {
    this.wsUrl = normalizeFlutterVmServiceUrl(options.endpoint);
    const parsed = new URL(this.wsUrl);
    this.label = `Flutter VM (${parsed.host})`;
    this.createTransport = options.createTransport ?? createWebSocketRpcTransport;
  }

  async connect(): Promise<void> {
    this.transport = await this.createTransport(this.wsUrl);
    const vm = await this.transport.send("getVM");
    const isolates = Array.isArray(vm.isolates)
      ? (vm.isolates as Array<{ id?: string; name?: string }>)
      : [];
    const mainIsolate =
      isolates.find((iso) => iso.name === "main") ?? isolates[0];
    if (!mainIsolate?.id) {
      throw new Error("Flutter VM に実行中の Isolate が見つかりませんでした。");
    }
    this.isolateId = mainIsolate.id;
  }

  async captureFrame(): Promise<StreamFrame> {
    if (!this.transport) throw new Error("Flutter VM Service に接続されていません。");
    const res = await this.transport.send("_flutter.screenshot");
    const dataBase64 = typeof res.screenshot === "string" ? res.screenshot : "";
    if (!dataBase64) {
      throw new Error("Flutter スクリーンショットを取得できませんでした。");
    }
    const buf = Buffer.from(dataBase64, "base64");
    const { width, height } = readPngDimensions(buf);
    return {
      mimeType: "image/png",
      dataBase64,
      width,
      height,
      capturedAt: Date.now(),
    };
  }

  async hitTest(x: number, y: number): Promise<UiDescriptor | null> {
    if (!this.transport || !this.isolateId) {
      throw new Error("Flutter VM Service に接続されていません。");
    }
    // 座標指定で Widget を選択状態にしてから、creationLocation 付きのサマリを取得する
    await this.transport
      .send("ext.flutter.inspector.setSelectionByPoint", {
        isolateId: this.isolateId,
        x: Math.round(x),
        y: Math.round(y),
      })
      .catch(() => {});

    const res = await this.transport.send(
      "ext.flutter.inspector.getSelectedSummaryWidget",
      {
        isolateId: this.isolateId,
        objectGroup: "uimaneger",
      }
    );
    const node = (res.result ?? res) as FlutterDiagnosticsNode | null;
    if (!node || (!node.widgetRuntimeType && !node.description)) return null;
    return diagnosticsNodeToDescriptor(node);
  }

  async disconnect(): Promise<void> {
    if (!this.transport) return;
    const t = this.transport;
    this.transport = null;
    this.isolateId = null;
    await t.close();
  }
}
