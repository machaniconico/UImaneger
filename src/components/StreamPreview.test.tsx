// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api, type StreamStatus } from "../lib/api.ts";
import { VIEWPORT_PRESETS } from "../lib/viewport.ts";
import { StreamPreview } from "./StreamPreview.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const connected: StreamStatus = {
  connected: true, kind: "cdp", emulation: null, capabilities: { input: true, emulation: true },
};

function setup(streamStatus = connected) {
  const frame = vi.spyOn(api, "streamFrame").mockResolvedValue({
    ok: true,
    frame: { mimeType: "image/png", dataBase64: "AA==", width: 1179, height: 2556, capturedAt: 1 },
  });
  const emulate = vi.spyOn(api, "streamEmulate").mockImplementation(async options => ({
    ok: true, status: { ...connected, emulation: "reset" in options ? null : options },
  }));
  const input = vi.spyOn(api, "streamInput").mockResolvedValue({ ok: true });
  const hit = vi.spyOn(api, "streamHitTest").mockResolvedValue({ ok: true, descriptor: null });
  const props = {
    label: "test", selectMode: false, streamStatus, onStatusChange: vi.fn(),
    onSelect: vi.fn(), onDisconnect: vi.fn(),
  };
  const view = render(<StreamPreview {...props} />);
  return { ...props, frame, emulate, input, hit, user: userEvent.setup(),
    update: (next: Partial<typeof props>) => view.rerender(<StreamPreview {...props} {...next} />) };
}

describe("StreamPreview", () => {
  it("renders captured frame and scales click coordinates into streamHitTest -> onSelect", async () => {
    vi.spyOn(api, "streamFrame").mockResolvedValue({
      ok: true,
      frame: {
        mimeType: "image/png",
        dataBase64: "AAAA",
        width: 1000,
        height: 2000,
        capturedAt: Date.now(),
      },
    });
    const fakeDescriptor = {
      adapter: "android" as const,
      tag: "Button",
      id: "submit_btn",
      classes: [],
      attrs: {},
      textSnippet: "送信",
      domPath: "Button#submit_btn",
    };
    vi.spyOn(api, "streamHitTest").mockResolvedValue({
      ok: true,
      descriptor: fakeDescriptor,
    });

    const onSelect = vi.fn();
    render(
      <StreamPreview
        label="Android (emulator-5554)"
        selectMode={true}
        onSelect={onSelect}
        onDisconnect={() => {}}
      />
    );

    const img = await screen.findByAltText("ネイティブ画面 (Android (emulator-5554))");
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
      width: 500,
      height: 1000,
      right: 600,
      bottom: 1050,
      x: 100,
      y: 50,
      toJSON: () => {},
    });

    fireEvent.click(img, { clientX: 250, clientY: 300 });

    await waitFor(() => {
      // (250 - 100) * (1000 / 500) = 300, (300 - 50) * (2000 / 1000) = 500
      expect(api.streamHitTest).toHaveBeenCalledWith(300, 500);
      expect(onSelect).toHaveBeenCalledWith(fakeDescriptor);
    });
  });

  it("shows controls only for advertised capabilities", async () => {
    const { update } = setup({ connected: true, kind: "flutter" });
    await screen.findByRole("img");
    expect(screen.queryByText("画面操作")).toBeNull();
    expect(screen.queryByText("CDP モバイルエミュレーション")).toBeNull();
    update({ streamStatus: connected });
    expect(screen.getByRole("group", { name: "CDP モバイルエミュレーション" })).toBeTruthy();
    const devices = screen.getByRole("combobox", { name: "端末" }) as HTMLSelectElement;
    expect(Array.from(devices.options, o => o.value)).toEqual([
      "iphone-se", "iphone-16", "iphone-16-pro-max", "pixel-9", "galaxy-s24", "ipad-mini",
    ]);
  });

  it("applies iPhone 16 and resets, publishing status and refreshing even with polling off", async () => {
    const { user, emulate, frame, onStatusChange, update } = setup();
    await user.click(screen.getByLabelText("自動更新"));
    await user.selectOptions(screen.getByLabelText("端末"), "iphone-16");
    await user.click(screen.getByRole("button", { name: "適用" }));
    const options = {
      width: 393, height: 852, deviceScaleFactor: 3, mobile: true, hasTouch: true,
      userAgent: VIEWPORT_PRESETS.find(p => p.id === "iphone-16")!.userAgent,
    };
    expect(emulate).toHaveBeenCalledWith(options);
    expect(frame).toHaveBeenCalledTimes(2);
    expect(onStatusChange).toHaveBeenCalledWith({ ...connected, emulation: options });
    update({ streamStatus: onStatusChange.mock.calls[0][0] });
    expect(screen.getByRole("status").textContent).toContain("393×852");
    await user.click(screen.getByRole("button", { name: "リセット" }));
    expect(emulate).toHaveBeenLastCalledWith({ reset: true });
    expect(onStatusChange).toHaveBeenLastCalledWith(connected);
    expect(frame).toHaveBeenCalledTimes(3);
  });

  it("rotates Pixel 9, disables touch and overrides the color scheme", async () => {
    const { user, emulate } = setup();
    await user.selectOptions(screen.getByLabelText("端末"), "pixel-9");
    await user.click(screen.getByText("縦向き"));
    await user.click(screen.getByLabelText("タッチ"));
    await user.selectOptions(screen.getByLabelText("配色"), "dark");
    await user.click(screen.getByText("適用"));
    expect(emulate).toHaveBeenCalledWith({
      width: 915, height: 412, deviceScaleFactor: 2.625, mobile: true, hasTouch: false,
      userAgent: expect.stringContaining("Pixel 9"), colorScheme: "dark",
    });
  });

  it("sends screenshot coordinates only in interaction mode and respects forced selection", async () => {
    const { user, input, hit, frame, update } = setup();
    const image = await screen.findByRole("img");
    vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 393, 852));
    const click = () => fireEvent.click(image, { clientX: 110, clientY: 220 });
    click();
    await screen.findByRole("alert");
    expect(hit).toHaveBeenCalledWith(300, 600);
    expect(input).not.toHaveBeenCalled();
    const toggle = screen.getByRole("button", { name: "画面操作" });
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    click();
    await waitFor(() => expect(frame).toHaveBeenCalledTimes(2));
    expect(input).toHaveBeenCalledWith({ type: "tap", x: 300, y: 600 });
    update({ selectMode: true });
    expect(screen.queryByText("画面操作")).toBeNull();
    click();
    await screen.findByRole("alert");
    expect(hit).toHaveBeenCalledTimes(2);
    expect(input).toHaveBeenCalledTimes(1);
  });

  it("positions and activates a tap from the keyboard", async () => {
    const { user, input } = setup();
    await user.click(screen.getByText("画面操作"));
    const target = screen.getByRole("button", { name: "画面をタップ" });
    target.focus();
    await user.keyboard("{Shift>}{ArrowRight}{/Shift}{Enter}");
    expect(input).toHaveBeenCalledWith({ type: "tap", x: 590, y: 1278 });
  });

  it("keeps failed settings editable and reports errors", async () => {
    const { user, emulate, onStatusChange } = setup();
    const status = vi.spyOn(api, "streamStatus").mockRejectedValueOnce(new Error("取得できません"));
    emulate.mockRejectedValueOnce(new Error("適用できません"));
    await user.click(screen.getByText("適用"));
    expect(screen.getByRole("alert").textContent).toContain("適用できません");
    expect(status).toHaveBeenCalledOnce();
    expect(onStatusChange).not.toHaveBeenCalled();
    await user.click(screen.getByText("適用"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onStatusChange).toHaveBeenCalledOnce();
  });

  it("publishes refreshed stream status when emulation fails", async () => {
    const { user, emulate, onStatusChange, update } = setup();
    const refreshed: StreamStatus = {
      ...connected, emulation: { width: 400, height: 800, deviceScaleFactor: 2, mobile: true },
    };
    vi.spyOn(api, "streamStatus").mockResolvedValueOnce(refreshed);
    emulate.mockRejectedValueOnce(new Error("適用できません"));

    await user.click(screen.getByText("適用"));

    expect(onStatusChange).toHaveBeenCalledExactlyOnceWith(refreshed);
    update({ streamStatus: onStatusChange.mock.calls[0][0] });
    expect(screen.getByRole("status").textContent).toContain("400×800");
    expect(screen.getByRole("alert").textContent).toContain("適用できません");
  });
});

it("sends Android hardware keys and text from the keyboard, refreshing on success and retaining failed input", async () => {
  const { user, input, frame, update } = setup({
    connected: true, kind: "android", capabilities: { input: true, keys: ["back", "home", "recents", "enter"] },
  });
  await user.click(screen.getByLabelText("自動更新"));
  for (const [name, key] of [["戻る", "back"], ["ホーム", "home"], ["アプリ切替", "recents"], ["決定", "enter"]]) {
    screen.getByRole("button", { name }).focus();
    await user.keyboard("{Enter}");
    expect(input).toHaveBeenLastCalledWith({ type: "key", key });
  }
  const text = screen.getByRole("textbox", { name: "テキスト" });
  input.mockRejectedValueOnce(new Error("送信できません"));
  await user.type(text, "Hello world{Enter}");
  expect(screen.getByRole("alert").textContent).toContain("送信できません");
  expect(text).toHaveProperty("value", "Hello world");
  await user.click(screen.getByRole("button", { name: "送信" }));
  expect(input).toHaveBeenLastCalledWith({ type: "text", text: "Hello world" });
  expect(text).toHaveProperty("value", "");
  expect(frame).toHaveBeenCalledTimes(6);
  update({ streamStatus: { connected: true, kind: "ios", capabilities: { input: false } } });
  expect(screen.queryByText("ホーム")).toBeNull();
});
