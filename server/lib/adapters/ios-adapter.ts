import { readPngDimensions, type StreamFrame, type StreamPreviewAdapter } from "../preview-adapter.ts";
import type { UiDescriptor } from "../types.ts";
import { defaultNativeExec, type NativeExecutor } from "./native-exec.ts";

const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const unsupported = "iOS Simulator は macOS + Xcode 環境でのみ利用できます。";

interface SimctlOptions {
  platform?: NodeJS.Platform;
  exec?: NativeExecutor;
}

export function validateIosUdid(udid?: string) {
  if (udid === undefined || udid === "booted") return udid;
  if (typeof udid !== "string" || !UUID.test(udid)) throw new Error("iOS Simulator の UDID が不正です。");
  return udid;
}

export function parseSimctlDevices(jsonText: string) {
  const { devices } = JSON.parse(jsonText);
  if (!devices || typeof devices !== "object" || Array.isArray(devices)) {
    throw new Error("simctl の端末一覧を読み取れません。");
  }
  return Object.entries(devices).flatMap(([runtime, entries]) => {
    if (!Array.isArray(entries)) return [];
    return entries.flatMap(device => {
      const { udid, name, state, isAvailable } = device ?? {};
      if (typeof udid !== "string" || !UUID.test(udid) ||
          typeof name !== "string" || typeof state !== "string") return [];
      return [{ runtime, udid, name, state, isAvailable: isAvailable !== false }];
    });
  });
}

async function simctl(options: SimctlOptions, ...args: string[]) {
  if ((options.platform ?? process.platform) !== "darwin") throw new Error(unsupported);
  const { stdout } = await (options.exec ?? defaultNativeExec)("xcrun", ["simctl", ...args]);
  return stdout;
}

export async function listIosSimulators(options: SimctlOptions = {}) {
  try {
    const output = await simctl(options, "list", "devices", "available", "-j");
    return { available: true, devices: parseSimctlDevices(output.toString()) };
  } catch (error) {
    const reason = (options.platform ?? process.platform) !== "darwin"
      ? unsupported : `Xcode の simctl を確認してください。 ${String(error)}`;
    return { available: false, devices: [], reason };
  }
}

async function changeState(command: "boot" | "shutdown", udid: string, options: SimctlOptions) {
  if (!validateIosUdid(udid) || udid === "booted") throw new Error("操作する端末の UDID (UUID) を指定してください。");
  try {
    await simctl(options, command, udid);
  } catch (error) {
    const state = command === "boot" ? "Booted" : "Shutdown";
    const stderr = error instanceof Error && "stderr" in error ? error.stderr : "";
    if (!`${error} ${stderr}`.includes(`Unable to ${command} device in current state: ${state}`)) throw error;
  }
  return { ok: true, udid };
}

export function bootIosSimulator(udid: string, options: SimctlOptions = {}) {
  return changeState("boot", udid, options);
}

export function shutdownIosSimulator(udid: string, options: SimctlOptions = {}) {
  return changeState("shutdown", udid, options);
}

export class IosSimulatorAdapter implements StreamPreviewAdapter {
  readonly kind = "ios" as const;
  readonly capabilities = { emulation: false, input: false };
  label = "iOS Simulator";
  private readonly options: SimctlOptions;
  private readonly requested?: string;
  private targetUdid?: string;

  constructor(options: SimctlOptions & { udid?: string } = {}) {
    this.options = options;
    this.requested = validateIosUdid(options.udid);
  }

  async connect() {
    const output = await simctl(this.options, "list", "devices", "booted", "-j");
    const device = parseSimctlDevices(output.toString()).find(d =>
      d.state === "Booted" && d.isAvailable &&
      (!this.requested || this.requested === "booted" || this.requested.toLowerCase() === d.udid.toLowerCase()));
    if (!device) throw new Error("接続対象の iOS Simulator が起動していません。端末を起動してください。");
    this.targetUdid = device.udid;
    this.label = `iOS Simulator (${device.name})`;
  }

  private target() {
    if (!this.targetUdid) throw new Error("iOS Simulator に接続してください。");
    return this.targetUdid;
  }

  async captureFrame(): Promise<StreamFrame> {
    const png = await simctl(this.options, "io", this.target(), "screenshot", "--type=png", "-");
    const { width, height } = readPngDimensions(png);
    if (!width || !height) throw new Error("iOS Simulator の画面が有効な PNG ではありません。");
    return { mimeType: "image/png", dataBase64: png.toString("base64"), width, height, capturedAt: Date.now() };
  }

  async hitTest(x: number, y: number): Promise<UiDescriptor> {
    const rect = { x: Math.round(x), y: Math.round(y), width: 1, height: 1 };
    return {
      adapter: "ios", tag: "IosScreenPoint", domPath: `IosScreenPoint(${rect.x},${rect.y})`,
      rect, classes: [], attrs: {}, hints: { udid: this.target(), note: "iOS Simulator 画面座標選択" },
    };
  }

  async disconnect() {}
}
