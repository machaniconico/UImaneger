import { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  AndroidAdbAdapter,
  validateAvdName, parseAdbDevicesLong, listAndroidEmulators, startAndroidEmulator, stopAndroidEmulator,
  findDeepestNodeAt,
  parseUiAutomatorNodes,
  uiAutomatorNodeToDescriptor,
  validateAdbSerial,
} from "./android-adapter.ts";

function makeMinimalPngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]">
    <node index="1" text="設定を保存" resource-id="com.example.app:id/save_settings_btn" class="android.widget.Button" content-desc="保存ボタン" bounds="[100,500][500,640]" />
  </node>
</hierarchy>`;

describe("AndroidAdbAdapter helpers", () => {
  it("validates adb serial format safely", () => {
    expect(validateAdbSerial("emulator-5554")).toBe("emulator-5554");
    expect(validateAdbSerial("127.0.0.1:5555")).toBe("127.0.0.1:5555");
    expect(() => validateAdbSerial("emulator; rm -rf /")).toThrow();
  });

  it("parses UIAutomator XML and selects the deepest node at coordinates", () => {
    const nodes = parseUiAutomatorNodes(SAMPLE_XML);
    expect(nodes).toHaveLength(2);
    const hit = findDeepestNodeAt(nodes, 250, 560);
    expect(hit?.resourceId).toBe("com.example.app:id/save_settings_btn");

    const desc = uiAutomatorNodeToDescriptor(hit!);
    expect(desc).toMatchObject({
      adapter: "android",
      tag: "Button",
      widgetType: "Button",
      id: "save_settings_btn",
      accessibilityId: "save_settings_btn",
      textSnippet: "設定を保存",
      rect: { x: 100, y: 500, width: 400, height: 140 },
    });
  });
});

describe("AndroidAdbAdapter", () => {
  it("connects, captures screencap PNG, and performs hitTest via UIAutomator", async () => {
    const exec = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === "devices") {
        return {
          stdout: Buffer.from("List of devices attached\nemulator-5554\tdevice\n"),
        };
      }
      if (args.includes("screencap")) {
        return { stdout: makeMinimalPngBuffer(1080, 2400) };
      }
      if (args.includes("uiautomator")) {
        return { stdout: Buffer.from(SAMPLE_XML) };
      }
      return { stdout: Buffer.alloc(0) };
    });

    const adapter = new AndroidAdbAdapter({ serial: "emulator-5554", exec });
    await adapter.connect();

    const frame = await adapter.captureFrame();
    expect(frame.width).toBe(1080);
    expect(frame.height).toBe(2400);

    const desc = await adapter.hitTest(250, 560);
    expect(desc?.id).toBe("save_settings_btn");
    expect(desc?.textSnippet).toBe("設定を保存");
  });

  it("keeps using adb.exe after connecting through the fallback", async () => {
    const exec = vi.fn()
      .mockRejectedValueOnce(new Error("ENOENT"))
      .mockResolvedValue({ stdout: Buffer.from("emulator-5554\tdevice\n") });
    const adapter = new AndroidAdbAdapter({ exec });

    await adapter.connect();
    await adapter.sendInput({ type: "key", key: "back" });

    expect(exec.mock.calls).toEqual([
      ["adb", ["devices"]],
      ["adb.exe", ["devices"]],
      ["adb.exe", ["shell", "input", "keyevent", "4"]],
    ]);
  });
});

describe("ADB input", () => {
  it("targets the serial, rounds gestures and encodes keys and spaces", async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: Buffer.alloc(0) });
    const adapter = new AndroidAdbAdapter({ serial: "emulator-5554", exec });
    await adapter.sendInput({ type: "tap", x: 0, y: 1.7 });
    const swipe = { type: "swipe", x1: 1.1, y1: 2, x2: 3, y2: 3.6 } as const;
    await adapter.sendInput(swipe);
    await adapter.sendInput({ ...swipe, durationMs: 50.6 });
    for (const key of adapter.capabilities.keys) await adapter.sendInput({ type: "key", key });
    await adapter.sendInput({ type: "text", text: "a  B-1" });
    expect(exec.mock.calls).toEqual([
      ["tap", "0", "2"], ["swipe", "1", "2", "3", "4", "300"], ["swipe", "1", "2", "3", "4", "51"],
      ["keyevent", "4"], ["keyevent", "3"], ["keyevent", "187"], ["keyevent", "66"], ["text", "a%s%sB-1"],
    ].map(args => ["adb", ["-s", "emulator-5554", "shell", "input", ...args]]));
  });

  it("rejects invalid input before executing", async () => {
    const exec = vi.fn();
    const adapter = new AndroidAdbAdapter({ exec });
    for (const text of ["", "a".repeat(201), "日本語", ..."&;|<>()$`\\\"'*?~#!\n\r\t\0\x7f"]) {
      await expect(adapter.sendInput({ type: "text", text })).rejects.toThrow(/半角/);
    }
    for (const n of [-1, NaN, Infinity]) {
      await expect(adapter.sendInput({ type: "tap", x: n, y: 0 })).rejects.toThrow();
      await expect(adapter.sendInput({ type: "swipe", x1: 0, y1: 0, x2: 0, y2: n })).rejects.toThrow();
    }
    for (const durationMs of [NaN, 49, 5001]) {
      await expect(adapter.sendInput({ type: "swipe", x1: 0, y1: 0, x2: 0, y2: 1, durationMs })).rejects.toThrow();
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it.each(["/[s]dcard", "{a,b}", "100%s"])("rejects text %j before executing", async text => {
    const exec = vi.fn();
    const adapter = new AndroidAdbAdapter({ exec });

    await expect(adapter.sendInput({ type: "text", text })).rejects.toThrow(/半角/);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("Android emulator management", () => {
  const output = "List of devices attached\r\nemulator-5554 device model:Pixel_9 transport_id:1\r\nUSB123 offline\n";
  it("parses devices and safely lists partial and missing SDKs", async () => {
    const devices = [
      { serial: "emulator-5554", state: "device", model: "Pixel_9", isEmulator: true },
      { serial: "USB123", state: "offline", isEmulator: false },
    ];
    expect(parseAdbDevicesLong(output)).toEqual(devices);
    const exec = vi.fn().mockRejectedValue(new Error("ENOENT"))
      .mockResolvedValueOnce({ stdout: Buffer.from(output) })
      .mockResolvedValueOnce({ stdout: Buffer.from("Pixel_9\r\n-bad\n") });
    expect(await listAndroidEmulators({ exec })).toMatchObject({ devices, avds: ["Pixel_9"] });
    expect(exec.mock.calls).toEqual([["adb", ["devices", "-l"]], ["emulator", ["-list-avds"]]]);
    exec.mockResolvedValueOnce({ stdout: Buffer.from(output) });
    expect(await listAndroidEmulators({ exec })).toMatchObject({ devices, emulatorAvailable: false });
    expect(await listAndroidEmulators({ exec })).toMatchObject({ adbAvailable: false, avds: [], reason: expect.any(String) });
  });

  it("lists devices and AVDs through the .exe fallbacks", async () => {
    const exec = vi.fn(async (binary: string) => {
      if (binary === "adb.exe") return { stdout: Buffer.from(output) };
      if (binary === "emulator.exe") return { stdout: Buffer.from("Pixel_9\r\n-bad\n") };
      throw Object.assign(new Error(`spawn ${binary} ENOENT`), { code: "ENOENT" });
    });

    expect(await listAndroidEmulators({ exec })).toEqual({
      adbAvailable: true,
      emulatorAvailable: true,
      devices: parseAdbDevicesLong(output),
      avds: ["Pixel_9"],
    });
    expect(exec.mock.calls).toEqual([
      ["adb", ["devices", "-l"]],
      ["emulator", ["-list-avds"]],
      ["adb.exe", ["devices", "-l"]],
      ["emulator.exe", ["-list-avds"]],
    ]);
  });

  it("allows safe names only and launches detached with filtered environment", async () => {
    const child = new ChildProcess();
    const unref = vi.spyOn(child, "unref").mockImplementation(() => {});
    const spawn = vi.fn(() => child);
    for (const name of ["", "-help", "../x", "a/b", "a b", "a;id", "a".repeat(129)]) {
      expect(() => validateAvdName(name)).toThrow();
      await expect(startAndroidEmulator(name, { spawn })).rejects.toThrow();
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(await startAndroidEmulator("Pixel_9-1.0", { spawn })).toEqual({ ok: true, avd: "Pixel_9-1.0" });
    expect(spawn).toHaveBeenCalledWith("emulator", ["-avd", "Pixel_9-1.0"], {
      detached: true, windowsHide: true, stdio: "ignore", env: expect.any(Object),
    });
    expect(unref).toHaveBeenCalledOnce();
  });

  it("starts emulator.exe when emulator is missing", async () => {
    const missing = new ChildProcess();
    const child = new ChildProcess();
    const unrefMissing = vi.spyOn(missing, "unref").mockImplementation(() => {});
    const unref = vi.spyOn(child, "unref").mockImplementation(() => {});
    const spawn = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce(child);

    const result = startAndroidEmulator("Pixel_9", { spawn });
    missing.emit("error", Object.assign(new Error("spawn emulator ENOENT"), { code: "ENOENT" }));

    await expect(result).resolves.toEqual({ ok: true, avd: "Pixel_9" });
    expect(spawn.mock.calls).toEqual([
      ["emulator", ["-avd", "Pixel_9"], expect.any(Object)],
      ["emulator.exe", ["-avd", "Pixel_9"], expect.any(Object)],
    ]);
    expect(unrefMissing).not.toHaveBeenCalled();
    expect(unref).toHaveBeenCalledOnce();
  });

  it("reports launch errors without retrying when emulator exists", async () => {
    const child = new ChildProcess();
    const spawn = vi.fn(() => child);
    const result = startAndroidEmulator("Pixel", { spawn });
    child.emit("error", Object.assign(new Error("spawn emulator EACCES"), { code: "EACCES" }));

    await expect(result).rejects.toThrow("EACCES");
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("never stops physical devices or accepts flags", async () => {
    const exec = vi.fn().mockResolvedValue({ stdout: Buffer.alloc(0) });
    expect(() => validateAdbSerial("-d")).toThrow();
    for (const serial of ["", "-s", "USB123", "emulator-1x", "127.0.0.1:5555"]) {
      await expect(stopAndroidEmulator(serial, { exec })).rejects.toThrow();
    }
    expect(exec).not.toHaveBeenCalled();
    await stopAndroidEmulator("emulator-5554", { exec });
    expect(exec).toHaveBeenCalledWith("adb", ["-s", "emulator-5554", "emu", "kill"]);
  });

  it("stops an emulator through adb.exe when adb is missing", async () => {
    const exec = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("spawn adb ENOENT"), { code: "ENOENT" }))
      .mockResolvedValueOnce({ stdout: Buffer.alloc(0) });

    await expect(stopAndroidEmulator("emulator-5554", { exec })).resolves.toEqual({ ok: true, serial: "emulator-5554" });
    const args = ["-s", "emulator-5554", "emu", "kill"];
    expect(exec.mock.calls).toEqual([["adb", args], ["adb.exe", args]]);
  });
});
