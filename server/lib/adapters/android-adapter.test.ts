import { describe, expect, it, vi } from "vitest";
import {
  AndroidAdbAdapter,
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
});
