// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { resolveViewportDimensions, type ViewportState } from "../lib/viewport";
import { DeviceSimulatorFrame } from "./DeviceSimulatorFrame";

afterEach(cleanup);

function frame(options: Partial<ViewportState> = {}, stacked = false, onDismissKeyboard?: () => void) {
  const viewport: ViewportState = { preset: "iphone-16", orientation: "portrait", ...options };
  return <DeviceSimulatorFrame pane="after" dims={resolveViewportDimensions(viewport)}
    viewport={viewport} stacked={stacked} onDismissKeyboard={onDismissKeyboard}>
    <iframe title="プレビュー" />
  </DeviceSimulatorFrame>;
}

const inner = () => screen.getByTestId("after-device-frame");

it("画面寸法を保ち、安全領域とカメラを回転する", () => {
  const { rerender } = render(frame());
  expect(screen.getByTestId("device-bezel").contains(inner())).toBe(true);
  expect(inner().style.width).toBe("393px");
  expect(inner().style.height).toBe("852px");
  expect(inner().style.getPropertyValue("--uim-safe-area-top")).toBe("59px");
  expect(screen.getByTestId("mobile-status-bar").style.height).toBe("59px");
  expect(screen.getByText("9:41").querySelector("svg")).toBeTruthy();
  expect(screen.getByTestId("dynamic-island").style.width).toBe("120px");
  expect(screen.getByTestId("mobile-home-indicator")).toBeTruthy();
  rerender(frame({ orientation: "landscape" }));
  expect(inner().style.getPropertyValue("--uim-safe-area-top")).toBe("0px");
  expect(screen.queryByTestId("mobile-status-bar")).toBeNull();
  expect(inner().style.getPropertyValue("--uim-safe-area-left")).toBe("59px");
  expect(inner().style.getPropertyValue("--uim-safe-area-right")).toBe("34px");
  expect(screen.getByTestId("dynamic-island").style.height).toBe("120px");
  rerender(frame({ preset: "pixel-9" }));
  expect(screen.getByTestId("punch-hole")).toBeTruthy();
  rerender(frame({ preset: "iphone-se" }));
  expect(screen.queryByTestId("punch-hole")).toBeNull();
  expect(screen.queryByTestId("dynamic-island")).toBeNull();
  expect(screen.queryByTestId("mobile-home-indicator")).toBeNull();
});

it.each([75, 50] as const)("倍率 %i で外枠を含む領域のみ確保する", zoom => {
  render(frame({ zoom }));
  const bezel = screen.getByTestId("device-bezel");
  expect(bezel.style.transform).toBe(`scale(${zoom / 100})`);
  expect(bezel.parentElement!.style.width).toBe(`${Math.round(417 * zoom / 100)}px`);
  expect(bezel.parentElement!.style.height).toBe(`${Math.round(876 * zoom / 100)}px`);
  expect(inner().style.width).toBe("393px");
});

it("キーボードを重ねて閉じられる", () => {
  const dismiss = vi.fn();
  const { rerender } = render(frame({ showKeyboard: true }, false, dismiss));
  const keyboard = screen.getByTestId("mobile-soft-keyboard");
  expect(keyboard.style.height).toBe("260px");
  expect(keyboard.classList.contains("pointer-events-none")).toBe(true);
  expect(keyboard.textContent).toContain("QWERTY");
  fireEvent.click(screen.getByRole("button", { name: "キーボードを閉じる" }));
  expect(dismiss).toHaveBeenCalledOnce();
  rerender(frame({ orientation: "landscape", showKeyboard: true }));
  expect(keyboard.style.height).toBe("160px");
  expect(screen.queryByRole("button")).toBeNull();
});

it.each([
  { activation: "click", hasToggle: true },
  { activation: "Enter", hasToggle: true },
  { activation: "Enter", hasToggle: false },
])("閉じる操作後にフォーカスを復元する ($activation, toolbar=$hasToggle)", async ({ activation, hasToggle }) => {
  function Simulator() {
    const [showKeyboard, setShowKeyboard] = useState(true);
    return <>
      {hasToggle && <button id="uim-viewport-keyboard" type="button">キーボード</button>}
      {frame({ showKeyboard }, false, () => setShowKeyboard(false))}
    </>;
  }

  const user = userEvent.setup();
  render(<Simulator />);
  const close = screen.getByRole("button", { name: "キーボードを閉じる" });
  if (activation === "click") {
    await user.click(close);
  } else {
    close.focus();
    await user.keyboard("{Enter}");
  }

  expect(screen.queryByTestId("mobile-soft-keyboard")).toBeNull();
  const focusTarget = hasToggle ? screen.getByRole("button", { name: "キーボード" }) : inner();
  expect(document.activeElement).toBe(focusTarget);
});

it("タッチ位置は倍率を考慮し、枠外では非表示になる", () => {
  const { rerender } = render(frame({ touchCursor: true, zoom: 50 }));
  const cursor = screen.getByTestId("mobile-touch-cursor");
  expect(cursor.classList.contains("pointer-events-none")).toBe(true);
  fireEvent.pointerMove(inner(), { clientX: 40, clientY: 20 });
  expect(cursor.hidden).toBe(false);
  expect(cursor.style.transform).toBe("translate(66px, 26px)");
  fireEvent.pointerLeave(inner());
  expect(cursor.hidden).toBe(true);
  rerender(frame());
  expect(screen.queryByTestId("mobile-touch-cursor")).toBeNull();
});

it("従来サイズと重ね合わせでは装飾を外し、iframe を維持する", () => {
  const { rerender } = render(frame({ preset: "mobile-lg" }));
  const iframe = screen.getByTitle("プレビュー");
  expect(inner().style.width).toBe("390px");
  expect(inner().style.height).toBe("844px");
  expect(screen.queryByTestId("device-bezel")).toBeNull();
  const options = { zoom: 50, touchCursor: true, showKeyboard: true } as const;
  rerender(frame(options));
  rerender(frame(options, true));
  expect(screen.queryByTestId("device-bezel")).toBeNull();
  expect(screen.queryByTestId("mobile-touch-cursor")).toBeNull();
  expect(screen.queryByTestId("mobile-soft-keyboard")).toBeNull();
  expect(inner().parentElement!.style.transform).toBe("");
  expect(inner().style.width).toBe("393px");
  expect(screen.getByTitle("プレビュー")).toBe(iframe);
});
