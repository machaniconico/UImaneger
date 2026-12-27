import { describe, expect, it, vi } from "vitest";
import {
  bootIosSimulator, shutdownIosSimulator, listIosSimulators, parseSimctlDevices,
  validateIosUdid, IosSimulatorAdapter,
} from "./ios-adapter.ts";

const udid = "ABCDEF12-1234-5678-abcd-123456789abc";
const other = "00000000-0000-0000-0000-000000000000";
const device = { udid, name: "iPhone", state: "Booted", isAvailable: true };
const json = JSON.stringify({ devices: { iOS: [device], watchOS: [{ ...device, udid: other, state: "Shutdown" }] } });
const stdout = Buffer.from(json);
const platform = "darwin";

describe("simctl", () => {
  it("allows UUIDs and booted, parsing devices by runtime", async () => {
    expect(validateIosUdid(udid)).toBe(udid);
    expect(validateIosUdid("booted")).toBe("booted");
    for (const invalid of ["", "-j", "booted;id", "anything", udid + " "]) {
      expect(() => validateIosUdid(invalid)).toThrow();
    }
    const devices = parseSimctlDevices(json);
    expect(devices).toEqual([{ ...device, runtime: "iOS" }, { ...device, runtime: "watchOS", udid: other, state: "Shutdown" }]);
    const exec = vi.fn().mockResolvedValueOnce({ stdout }).mockRejectedValue(new Error("missing"));
    expect(await listIosSimulators({ platform, exec })).toEqual({ available: true, devices });
    expect(exec).toHaveBeenCalledWith("xcrun", ["simctl", "list", "devices", "available", "-j"]);
    expect(await listIosSimulators({ platform, exec })).toMatchObject({ available: false, devices: [] });
  });

  it("never executes outside macOS", async () => {
    const options = { platform: "linux", exec: vi.fn() } as const;
    expect(await listIosSimulators(options)).toEqual({
      available: false, devices: [], reason: "iOS Simulator は macOS + Xcode 環境でのみ利用できます。",
    });
    await expect(new IosSimulatorAdapter(options).connect()).rejects.toThrow(/macOS/);
    for (const run of [bootIosSimulator, shutdownIosSimulator]) await expect(run(udid, options)).rejects.toThrow(/macOS/);
    expect(options.exec).not.toHaveBeenCalled();
  });

  it.each([
    [bootIosSimulator, "boot", "Booted"], [shutdownIosSimulator, "shutdown", "Shutdown"],
  ] as const)("handles repeated state changes for %s", async (run, command, state) => {
    const exec = vi.fn().mockResolvedValueOnce({ stdout })
      .mockRejectedValueOnce(new Error(`Unable to ${command} device in current state: ${state}`))
      .mockRejectedValue(new Error("missing"));
    await expect(run("booted", { platform, exec })).rejects.toThrow();
    expect(exec).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) expect(await run(udid, { platform, exec })).toEqual({ ok: true, udid });
    expect(exec).toHaveBeenCalledWith("xcrun", ["simctl", command, udid]);
    await expect(run(udid, { platform, exec })).rejects.toThrow("missing");
  });

  it("pins the booted UUID for PNG capture and coordinate selection", async () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x89504e47);
    png.writeUInt32BE(390, 16);
    png.writeUInt32BE(844, 20);
    const exec = vi.fn().mockResolvedValueOnce({ stdout }).mockResolvedValueOnce({ stdout: png }).mockResolvedValue({ stdout });
    const adapter = new IosSimulatorAdapter({ platform, exec });
    await adapter.connect();
    expect(await adapter.captureFrame()).toMatchObject({ mimeType: "image/png", width: 390, height: 844, dataBase64: png.toString("base64") });
    expect(exec.mock.calls).toEqual([
      ["xcrun", ["simctl", "list", "devices", "booted", "-j"]],
      ["xcrun", ["simctl", "io", udid, "screenshot", "--type=png", "-"]],
    ]);
    expect(await adapter.hitTest(1.8, 3.2)).toEqual({
      adapter: "ios", tag: "IosScreenPoint", domPath: "IosScreenPoint(2,3)", rect: { x: 2, y: 3, width: 1, height: 1 },
      classes: [], attrs: {}, hints: { udid, note: "iOS Simulator 画面座標選択" },
    });
    await expect(adapter.captureFrame()).rejects.toThrow(/PNG/);
    await adapter.disconnect();
    await expect(new IosSimulatorAdapter({ platform, exec, udid: other }).connect()).rejects.toThrow(/起動/);
    exec.mockResolvedValue({ stdout: Buffer.from('{"devices":{}}') });
    await expect(new IosSimulatorAdapter({ platform, exec }).connect()).rejects.toThrow(/起動/);
  });
});
