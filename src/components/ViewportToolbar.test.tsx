// @vitest-environment jsdom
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
