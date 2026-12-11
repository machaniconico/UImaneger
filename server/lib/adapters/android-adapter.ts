import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildChildEnv } from "../child-env.ts";
import {
  readPngDimensions,
  type StreamFrame,
  type StreamPreviewAdapter,
} from "../preview-adapter.ts";
import type { UiDescriptor } from "../types.ts";

const pExecFile = promisify(execFile);

export interface AdbExecResult {
  stdout: Buffer;
}

export type AdbExecutor = (
  binary: string,
  args: string[]
) => Promise<AdbExecResult>;

export interface AndroidAdapterOptions {
  /** 対象デバイスシリアル (省略時は接続中の単一デバイス) */
  serial?: string;
  /** adb バイナリパス (省略時は adb → adb.exe を試行) */
  adbBinary?: string;
  /** テスト用 DI */
  exec?: AdbExecutor;
}

export interface UiAutomatorNode {
  resourceId: string;
  className: string;
  text: string;
  contentDesc: string;
  bounds: { x1: number; y1: number; x2: number; y2: number };
}

const SERIAL_RE = /^[A-Za-z0-9.:_-]{1,128}$/;

export function validateAdbSerial(serial?: string): string | undefined {
  if (!serial) return undefined;
  const trimmed = serial.trim();
  if (!trimmed) return undefined;
  if (!SERIAL_RE.test(trimmed)) {
    throw new Error(`無効な ADB デバイスシリアルです: ${serial}`);
  }
  return trimmed;
}

function unescapeXmlAttr(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * `uiautomator dump` が出力する XML から `<node ... />` 要素と座標 bounds を抽出する純粋関数。
 */
export function parseUiAutomatorNodes(xml: string): UiAutomatorNode[] {
  const nodes: UiAutomatorNode[] = [];
  const tagRe = /<node\s+([^>]+?)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const attrsText = match[1];
    const attrs: Record<string, string> = {};
    const attrRe = /([\w-]+)="([^"]*)"/g;
    let a: RegExpExecArray | null;
    while ((a = attrRe.exec(attrsText)) !== null) {
      attrs[a[1]] = unescapeXmlAttr(a[2]);
    }
    const boundsMatch = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(
      attrs.bounds ?? ""
    );
    if (!boundsMatch) continue;
    const x1 = Number(boundsMatch[1]);
    const y1 = Number(boundsMatch[2]);
    const x2 = Number(boundsMatch[3]);
    const y2 = Number(boundsMatch[4]);
    if (x2 <= x1 || y2 <= y1) continue;
    nodes.push({
      resourceId: attrs["resource-id"] ?? "",
      className: attrs.class ?? "",
      text: attrs.text ?? "",
      contentDesc: attrs["content-desc"] ?? "",
      bounds: { x1, y1, x2, y2 },
    });
  }
  return nodes;
}

/** 座標 (x, y) を含む最小面積の UIAutomator ノードを返す (最深ウィジェット選択)。 */
export function findDeepestNodeAt(
  nodes: readonly UiAutomatorNode[],
  x: number,
  y: number
): UiAutomatorNode | null {
  let best: UiAutomatorNode | null = null;
  let bestArea = Infinity;
  for (const n of nodes) {
    const { x1, y1, x2, y2 } = n.bounds;
    if (x >= x1 && x <= x2 && y >= y1 && y <= y2) {
      const area = (x2 - x1) * (y2 - y1);
      if (area <= bestArea) {
        bestArea = area;
        best = n;
      }
    }
  }
  return best;
}

export function uiAutomatorNodeToDescriptor(node: UiAutomatorNode): UiDescriptor {
  const shortClass = node.className.split(".").pop() || "View";
  // "com.example.app:id/submit_button" → "submit_button"
  const shortId = node.resourceId.includes(":id/")
    ? node.resourceId.split(":id/").pop()
    : node.resourceId || undefined;
  const textSnippet = (node.text || node.contentDesc).trim() || undefined;
  const { x1, y1, x2, y2 } = node.bounds;

  return {
    adapter: "android",
    tag: shortClass,
    widgetType: shortClass,
    id: shortId,
    accessibilityId: shortId || node.contentDesc || undefined,
    classes: node.className ? [node.className] : [],
    attrs: {
      ...(node.resourceId ? { "resource-id": node.resourceId } : {}),
      ...(node.className ? { class: node.className } : {}),
      ...(node.contentDesc ? { "content-desc": node.contentDesc } : {}),
    },
    textSnippet,
    domPath: shortId ? `${shortClass}#${shortId}` : shortClass,
    rect: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
  };
}

async function defaultAdbExec(
  binary: string,
  args: string[]
): Promise<AdbExecResult> {
  const { stdout } = await pExecFile(binary, args, {
    encoding: "buffer",
    maxBuffer: 25 * 1024 * 1024,
    timeout: 10_000,
    env: buildChildEnv(),
    windowsHide: true,
  });
  return { stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout) };
}

/**
 * Android エミュレータ / 実機に接続する ADB + UIAutomator アダプタ。
 * Jetpack Compose / Android XML / React Native / Flutter 問わず画面取得と要素特定ができる。
 */
export class AndroidAdbAdapter implements StreamPreviewAdapter {
  readonly kind = "android" as const;
  readonly label: string;
  private readonly serial?: string;
  private binary: string;
  private readonly exec: AdbExecutor;

  constructor(options: AndroidAdapterOptions = {}) {
    this.serial = validateAdbSerial(options.serial);
    this.binary = options.adbBinary ?? "adb";
    this.exec = options.exec ?? defaultAdbExec;
    this.label = this.serial ? `Android (${this.serial})` : "Android (ADB)";
  }

  private adbArgs(rest: string[]): string[] {
    return this.serial ? ["-s", this.serial, ...rest] : rest;
  }

  async connect(): Promise<void> {
    let out: Buffer;
    try {
      ({ stdout: out } = await this.exec(this.binary, ["devices"]));
    } catch (firstErr) {
      // WSL 環境向けに adb.exe をフォールバック試行
      if (this.binary === "adb") {
        try {
          ({ stdout: out } = await this.exec("adb.exe", ["devices"]));
          this.binary = "adb.exe";
        } catch {
          throw new Error(
            `adb コマンドが見つかりません (PATH に adb または adb.exe が必要です): ${String(
              (firstErr as Error)?.message ?? firstErr
            )}`
          );
        }
      } else {
        throw firstErr;
      }
    }

    const lines = out
      .toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("List of devices"));
    const online = lines
      .map((l) => l.split(/\s+/))
      .filter((parts) => parts[1] === "device")
      .map((parts) => parts[0]);

    if (online.length === 0) {
      throw new Error(
        "接続中の Android デバイス / エミュレータが見つかりませんでした (`adb devices` が空です)。"
      );
    }
    if (this.serial && !online.includes(this.serial)) {
      throw new Error(
        `指定された Android デバイス (${this.serial}) が見つかりません。接続中: ${online.join(", ")}`
      );
    }
  }

  async captureFrame(): Promise<StreamFrame> {
    const { stdout } = await this.exec(
      this.binary,
      this.adbArgs(["exec-out", "screencap", "-p"])
    );
    const { width, height } = readPngDimensions(stdout);
    if (width === 0 || height === 0) {
      throw new Error("Android 画面キャプチャ (screencap -p) が有効な PNG ではありませんでした。");
    }
    return {
      mimeType: "image/png",
      dataBase64: stdout.toString("base64"),
      width,
      height,
      capturedAt: Date.now(),
    };
  }

  async hitTest(x: number, y: number): Promise<UiDescriptor | null> {
    const { stdout } = await this.exec(
      this.binary,
      this.adbArgs(["exec-out", "uiautomator", "dump", "/dev/tty"])
    );
    const xml = stdout.toString("utf8");
    const nodes = parseUiAutomatorNodes(xml);
    const hit = findDeepestNodeAt(nodes, Math.round(x), Math.round(y));
    return hit ? uiAutomatorNodeToDescriptor(hit) : null;
  }

  async disconnect(): Promise<void> {
    // ADB はステートレスコマンド実行のため特段の切断処理は不要
  }
}
