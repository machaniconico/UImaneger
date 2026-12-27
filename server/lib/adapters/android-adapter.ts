import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { defaultNativeExec, type NativeExecutor } from "./native-exec.ts";
export type { NativeExecResult as AdbExecResult, NativeExecutor as AdbExecutor } from "./native-exec.ts";
import { buildChildEnv } from "../child-env.ts";
import {
  readPngDimensions,
  type StreamInputAction,
  type StreamFrame,
  type StreamPreviewAdapter,
} from "../preview-adapter.ts";
import type { UiDescriptor } from "../types.ts";

export interface AndroidAdapterOptions {
  /** 対象デバイスシリアル (省略時は接続中の単一デバイス) */
  serial?: string;
  /** adb バイナリパス (省略時は adb → adb.exe を試行) */
  adbBinary?: string;
  /** テスト用 DI */
  exec?: NativeExecutor;
}

function isMissingExecutable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" ||
    (code === undefined && /\b(?:ENOENT|ENOTDIR)\b/.test(error.message));
}

async function execWithExeFallback(exec: NativeExecutor, binary: string, args: string[]) {
  try {
    return { stdout: (await exec(binary, args)).stdout, binary };
  } catch (error) {
    if ((binary !== "adb" && binary !== "emulator") || !isMissingExecutable(error)) {
      throw error;
    }
    const exe = `${binary}.exe`;
    return { stdout: (await exec(exe, args)).stdout, binary: exe };
  }
}

export interface UiAutomatorNode {
  resourceId: string;
  className: string;
  text: string;
  contentDesc: string;
  bounds: { x1: number; y1: number; x2: number; y2: number };
}

const SERIAL_RE = /^(?!-)[A-Za-z0-9.:_-]{1,128}$/;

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

/**
 * Android エミュレータ / 実機に接続する ADB + UIAutomator アダプタ。
 * Jetpack Compose / Android XML / React Native / Flutter 問わず画面取得と要素特定ができる。
 */
export class AndroidAdbAdapter implements StreamPreviewAdapter {
  readonly kind = "android" as const;
  readonly capabilities = { input: true, keys: ["back", "home", "recents", "enter"] as const };
  readonly label: string;
  private readonly serial?: string;
  private binary: string;
  private readonly exec: NativeExecutor;

  constructor(options: AndroidAdapterOptions = {}) {
    this.serial = validateAdbSerial(options.serial);
    this.binary = options.adbBinary ?? "adb";
    this.exec = options.exec ?? defaultNativeExec;
    this.label = this.serial ? `Android (${this.serial})` : "Android (ADB)";
  }

  private adbArgs(rest: string[]): string[] {
    return this.serial ? ["-s", this.serial, ...rest] : rest;
  }

  async connect(): Promise<void> {
    let out: Buffer;
    try {
      ({ stdout: out, binary: this.binary } = await execWithExeFallback(this.exec, this.binary, ["devices"]));
    } catch (error) {
      if (this.binary === "adb" && isMissingExecutable(error)) {
        throw new Error("adb コマンドが見つかりません (PATH に adb または adb.exe が必要です)。", { cause: error });
      }
      throw error;
    }

    const online = parseAdbDevicesLong(out.toString())
      .filter(device => device.state === "device")
      .map(device => device.serial);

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

  async sendInput(action: StreamInputAction): Promise<void> {
    const args = androidInputArgs(action);
    await this.exec(this.binary, this.adbArgs(["shell", "input", ...args]));
  }

  async disconnect(): Promise<void> {
    // ADB はステートレスコマンド実行のため特段の切断処理は不要
  }
}

const keyCodes = { back: "4", home: "3", recents: "187", enter: "66" };

function coordinate(value: number): string {
  if (!Number.isFinite(value) || value < 0) throw new Error("座標は 0 以上の有限数値で指定してください。");
  return String(Math.round(value));
}

export function androidInputArgs(action: StreamInputAction): string[] {
  switch (action.type) {
    case "tap":
      return ["tap", coordinate(action.x), coordinate(action.y)];
    case "swipe": {
      const { x1, y1, x2, y2, durationMs = 300 } = action;
      if (!Number.isFinite(durationMs) || durationMs < 50 || durationMs > 5000) {
        throw new Error("スワイプ時間は 50〜5000 ミリ秒で指定してください。");
      }
      return ["swipe", ...[x1, y1, x2, y2, durationMs].map(coordinate)];
    }
    case "key":
      if (typeof action.key !== "string" || !Object.hasOwn(keyCodes, action.key)) {
        throw new Error("未対応の Android キーです。");
      }
      return ["keyevent", keyCodes[action.key]];
    case "text":
      // adb shell は端末側で引数を再解釈するため、安全な ASCII 文字だけを通す。
      if (typeof action.text !== "string" || !/^[A-Za-z0-9 %+,./:=@^_-]{1,200}$/.test(action.text) || /%s/.test(action.text)) {
        throw new Error("Android への入力は半角英数字・空白・一部の記号で 1〜200 文字にしてください。シェル特殊文字、改行、%s は使えません。");
      }
      return ["text", action.text.replaceAll(" ", "%s")];
    default:
      throw new Error("未対応の Android 操作です。");
  }
}

const AVD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EMULATOR_SERIAL = /^emulator-\d+$/;

export function validateAvdName(name: string): string {
  if (typeof name !== "string" || !AVD_NAME.test(name)) {
    throw new Error("AVD 名は半角英数字で始まる英数字・ピリオド・ハイフン・下線で 128 文字以内にしてください。");
  }
  return name;
}

export function parseAdbDevicesLong(output: string) {
  const devices = [];
  for (const line of output.split(/\r?\n/)) {
    const [serial, state, ...fields] = line.trim().split(/\s+/);
    if (!state || line.trim().startsWith("List of devices") || !SERIAL_RE.test(serial)) continue;
    const model = fields.find(field => field.startsWith("model:"))?.slice(6);
    devices.push({ serial, state, ...(model && { model }), isEmulator: EMULATOR_SERIAL.test(serial) });
  }
  return devices;
}

export async function listAndroidEmulators({ exec = defaultNativeExec }: { exec?: NativeExecutor } = {}) {
  const [adb, emulator] = await Promise.allSettled([
    execWithExeFallback(exec, "adb", ["devices", "-l"]),
    execWithExeFallback(exec, "emulator", ["-list-avds"]),
  ]);
  const adbAvailable = adb.status === "fulfilled";
  const emulatorAvailable = emulator.status === "fulfilled";
  const missing = [!adbAvailable && "adb", !emulatorAvailable && "emulator"].filter(Boolean);
  return {
    adbAvailable, emulatorAvailable,
    devices: adbAvailable ? parseAdbDevicesLong(adb.value.stdout.toString()) : [],
    avds: emulatorAvailable ? emulator.value.stdout.toString().split(/\r?\n/).filter(name => AVD_NAME.test(name)) : [],
    ...(missing.length > 0 && { reason: `${missing.join(" / ")} を実行できません。Android SDK のインストールと PATH を確認してください。` }),
  };
}

type EmulatorSpawn = (file: string, args: string[], options: SpawnOptions) => Pick<ChildProcess, "once" | "unref">;

export async function startAndroidEmulator(avd: string, options: { spawn?: EmulatorSpawn } = {}) {
  validateAvdName(avd);
  const spawnEmulator: EmulatorSpawn = options.spawn ?? spawn;
  const spawnOptions: SpawnOptions = {
    detached: true, stdio: "ignore", env: buildChildEnv(), windowsHide: true,
  };
  const launch = async (binary: string) => {
    const child = spawnEmulator(binary, ["-avd", avd], spawnOptions);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 150);
      child.once("error", error => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", code => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`Android エミュレータが起動直後に終了しました (コード ${code})。`));
      });
    });
    return child;
  };
  try {
    const child = await launch("emulator").catch(error => {
      if (!isMissingExecutable(error)) throw error;
      return launch("emulator.exe");
    });
    child.unref();
  } catch (error) {
    throw new Error(`Android エミュレータを起動できません: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return { ok: true, avd };
}

export async function stopAndroidEmulator(serial: string, { exec = defaultNativeExec }: { exec?: NativeExecutor } = {}) {
  if (!validateAdbSerial(serial) || !EMULATOR_SERIAL.test(serial)) {
    throw new Error("停止できるのは emulator-数字 形式の Android エミュレータのみです。");
  }
  await execWithExeFallback(exec, "adb", ["-s", serial, "emu", "kill"]);
  return { ok: true, serial };
}
