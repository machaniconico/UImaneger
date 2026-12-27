// @vitest-environment jsdom
import { api, type EmulatorList } from "../lib/api.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ViewportToolbar } from "./ViewportToolbar";
import { DEFAULT_VIEWPORT } from "../lib/viewport";
import { PREVIEW_PATH_ERROR } from "../lib/preview-path";

function setup(props: Partial<Parameters<typeof ViewportToolbar>[0]> = {}) {
  const onNavigate = vi.fn();
  const onSyncChange = vi.fn();
  const all = {
    value: DEFAULT_VIEWPORT,
    onChange: vi.fn(),
    onNavigate,
    onSyncChange,
    ...props,
  };
  const view = render(<ViewportToolbar {...all} />);
  return {
    onNavigate,
    onSyncChange,
    rerender: (next: typeof props) => view.rerender(<ViewportToolbar {...all} {...next} />),
  };
}

const input = () => screen.getByRole("textbox", { name: "ルートパス" }) as HTMLInputElement;

describe("ViewportToolbar のパスバー", () => {
  afterEach(cleanup);

  it("移動ボタンで先頭 / を付けたパスを渡す", async () => {
    const user = userEvent.setup();
    const { onNavigate } = setup();

    await user.clear(input());
    await user.type(input(), "settings");
    await user.click(screen.getByRole("button", { name: "移動" }));

    expect(onNavigate).toHaveBeenCalledWith("/settings");
    expect(input().value).toBe("/settings");
  });

  it("Enter キーでも移動できる", async () => {
    const user = userEvent.setup();
    const { onNavigate } = setup();

    await user.clear(input());
    await user.type(input(), "/a?b=1{Enter}");

    expect(onNavigate).toHaveBeenCalledWith("/a?b=1");
  });

  it.each(["https://evil.test/", "//evil.test", "javascript:alert(1)"])(
    "%s は移動せずエラーを表示する",
    async (value) => {
      const user = userEvent.setup();
      const { onNavigate } = setup();

      await user.clear(input());
      await user.type(input(), `${value}{Enter}`);

      expect(onNavigate).not.toHaveBeenCalled();
      expect(screen.getByRole("alert").textContent).toBe(PREVIEW_PATH_ERROR);
      expect(input().getAttribute("aria-invalid")).toBe("true");
      expect(input().getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    }
  );

  it("プレビュー内の移動を入力欄へ反映するが、入力中は上書きしない", async () => {
    const user = userEvent.setup();
    const { rerender } = setup({ path: "/" });

    rerender({ path: "/about" });
    expect(input().value).toBe("/about");

    await user.clear(input());
    await user.type(input(), "/typing");
    rerender({ path: "/other" });
    expect(input().value).toBe("/typing");
  });

  it("同期トグルは既定 ON で、キーボードで切り替えられる", async () => {
    const user = userEvent.setup();
    const { onSyncChange, rerender } = setup();
    const toggle = screen.getByRole("switch", { name: "Before↔After 同期" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    toggle.focus();
    await user.keyboard(" ");
    expect(onSyncChange).toHaveBeenCalledWith(false);

    rerender({ syncEnabled: false });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.textContent).toContain("OFF");
  });

  it("プレビューが無い間は入力と移動を無効化する", () => {
    setup({ navigationDisabled: true });

    expect(input().disabled).toBe(true);
    expect(screen.getByRole("button", { name: "移動" })).toHaveProperty("disabled", true);
  });
});

describe("比較表示", () => {
  it("コールバック指定時のみ接続状態を問わず差分を開ける", async () => {
    const { rerender } = setup();
    const onOpenPixelDiff = vi.fn();
    expect(screen.queryByText("差分ヒートマップ")).toBeNull();
    for (const connected of [false, true]) {
      rerender({ onOpenPixelDiff, streamStatus: { connected } });
      await userEvent.click(screen.getByRole("button", { name: "差分ヒートマップ" }));
    }
    expect(onOpenPixelDiff).toHaveBeenCalledTimes(2);
  });

  afterEach(cleanup);
  it("範囲、現在値、読込中の無効状態を伝え、接続中は比較を隠す", async () => {
    const comparison = {
      mode: "wipe" as const, value: 23, ready: false, reason: "",
      onMode: vi.fn(), onValue: vi.fn(),
    };
    const { rerender } = setup({ comparison });
    const slider = screen.getByRole("slider", { name: "比較の境界位置" }) as HTMLInputElement;
    expect(slider.disabled).toBe(true);
    expect([slider.min, slider.max, slider.step, slider.getAttribute("aria-valuetext")])
      .toEqual(["0", "100", "1", "23%"]);
    rerender({ comparison: { ...comparison, ready: true } });
    expect(slider.disabled).toBe(false);
    await userEvent.selectOptions(screen.getByLabelText("比較表示"), "opacity");
    expect(comparison.onMode).toHaveBeenCalledWith("opacity");
    rerender({ streamStatus: { connected: true } });
    expect(screen.queryByLabelText("比較表示")).toBeNull();
  });
});

describe("端末シミュレーター", () => {
  afterEach(cleanup);

  it.each(["wipe", "opacity"] as const)("%s では端末操作を隠し、左右並列に戻すと設定を表示する", mode => {
    const value = { ...DEFAULT_VIEWPORT, preset: "iphone-16", deviceFrame: true, showKeyboard: true, touchCursor: true, zoom: 75 } as const;
    const comparison = { mode, ready: true, reason: "", value: 50, onMode: vi.fn(), onValue: vi.fn() };
    const { rerender } = setup({ value, comparison });
    const toggles = ["端末枠", "キーボード", "タッチ"];

    for (const name of toggles) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByLabelText("プレビュー倍率")).toBeNull();
    expect(screen.getByTitle("縦横を回転")).toBeTruthy();

    rerender({ comparison: { ...comparison, mode: "side-by-side" } });
    for (const name of toggles) expect(screen.getByRole("button", { name, pressed: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "キーボード" }).id).toBe("uim-viewport-keyboard");
    expect(screen.getByLabelText("プレビュー倍率")).toHaveProperty("value", "75");
  });

  it("端末を分類し、キーボードで表示を切り替える", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const value = { ...DEFAULT_VIEWPORT, preset: "iphone-16" } as const;
    const { rerender } = setup({ onChange });
    const preset = screen.getByLabelText("ビューポートサイズ");
    expect([...preset.querySelectorAll("optgroup")].map(g => g.label))
      .toEqual(["自動", "スマホ端末", "タブレット・PC"]);
    expect(screen.queryByLabelText("プレビュー倍率")).toBeNull();
    await user.selectOptions(preset, value.preset);
    expect(onChange).toHaveBeenCalledWith(value);
    rerender({ value });
    expect(screen.getByText("393×852px")).toBeTruthy();
    for (const [name, key, pressed] of [
      ["端末枠", "deviceFrame", true], ["キーボード", "showKeyboard", false], ["タッチ", "touchCursor", false],
    ] as const) {
      const toggle = screen.getByRole("button", { name, pressed });
      toggle.focus();
      await user.keyboard(" ");
      expect(onChange).toHaveBeenLastCalledWith({ ...value, [key]: !pressed });
    }
    await user.selectOptions(screen.getByLabelText("プレビュー倍率"), "75");
    expect(onChange).toHaveBeenLastCalledWith({ ...value, zoom: 75 });
  });

  it("PCではモバイル操作を隠し、複数幅では倍率と端末枠も隠す", () => {
    const { rerender } = setup({ value: { ...DEFAULT_VIEWPORT, preset: "desktop" } });
    expect(screen.queryByText("キーボード")).toBeNull();
    expect(screen.queryByText("タッチ")).toBeNull();
    expect(screen.getByRole("button", { name: "端末枠", pressed: false })).toBeTruthy();
    rerender({ comparison: { mode: "multi", ready: true, reason: "", value: 50, onMode: vi.fn(), onValue: vi.fn() } });
    expect(screen.queryByText("端末枠")).toBeNull();
    expect(screen.queryByLabelText("プレビュー倍率")).toBeNull();
  });
});

describe("ネイティブ接続", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  const udid = "12345678-1234-1234-1234-123456789abc";
  const inventory: EmulatorList = {
    android: { adbAvailable: true, emulatorAvailable: true, avds: ["Pixel_9"], devices: [
      { serial: "emulator-5554", isEmulator: true, state: "device" },
      { serial: "USB123", isEmulator: false, state: "device" },
    ] },
    ios: { available: true, devices: [{ udid, name: "iPhone", state: "Shutdown", runtime: "iOS", isAvailable: true }] },
  };

  async function open(kind: string, data = inventory) {
    const user = userEvent.setup();
    const list = vi.spyOn(api, "listEmulators").mockResolvedValue(data);
    const onConnectStream = vi.fn();
    setup({ onConnectStream });
    await user.click(screen.getByText("ネイティブ接続"));
    expect(list).not.toHaveBeenCalled();
    await user.selectOptions(screen.getByLabelText("ネイティブアダプタ種別"), kind);
    return { user, list, onConnectStream };
  }

  it("AVD を起動し、実機を停止対象から除外して端末を選択する", async () => {
    const start = vi.spyOn(api, "startAndroidEmulator").mockResolvedValue({ ok: true });
    const stop = vi.spyOn(api, "stopAndroidEmulator").mockResolvedValue({ ok: true });
    const { user, list, onConnectStream } = await open("android");
    await user.click(await screen.findByText("起動"));
    expect(start).toHaveBeenCalledWith("Pixel_9");
    await user.click(screen.getByText("停止"));
    expect(stop).toHaveBeenCalledWith("emulator-5554");
    await user.click(screen.getByText("再検出"));
    expect(list).toHaveBeenCalledTimes(4);
    await user.click(screen.getByText(/USB123/));
    expect(screen.getByLabelText("デバイスシリアル")).toHaveProperty("value", "USB123");
    await user.click(screen.getByText("接続"));
    expect(onConnectStream).toHaveBeenCalledWith({ kind: "android", serial: "USB123" });
  });

  it("iOS Simulator の起動・停止・UDID 選択に対応する", async () => {
    const boot = vi.spyOn(api, "bootIosSimulator").mockResolvedValue({ ok: true });
    const shutdown = vi.spyOn(api, "shutdownIosSimulator").mockResolvedValue({ ok: true });
    const { user, list, onConnectStream } = await open("ios");
    list.mockResolvedValue({ ...inventory, ios: { available: true, devices: [{ ...inventory.ios.devices[0], state: "Booted" }] } });
    await user.click(await screen.findByText("起動"));
    expect(boot).toHaveBeenCalledWith(udid);
    await user.click(await screen.findByText("停止"));
    expect(shutdown).toHaveBeenCalledWith(udid);
    screen.getByRole("button", { name: /iPhone/, pressed: false }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByLabelText("UDID")).toHaveProperty("value", udid);
    await user.click(screen.getByText("接続"));
    expect(onConnectStream).toHaveBeenCalledWith({ kind: "ios", udid });
  });

  it("非対応環境の理由を表示する", async () => {
    await open("ios", { ...inventory, ios: { available: false, devices: [], reason: "macOS + Xcode が必要です。" } });
    expect(await screen.findByText(/Xcode/)).toBeTruthy();
    expect(screen.queryByText("起動")).toBeNull();
  });
});
