// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ReviewDock } from "./ReviewDock";

afterEach(cleanup);

it("高さを調整し、拡大・最小化してもレビュー位置を維持する", () => {
  function Example() {
    const [min, setMin] = useState(false);
    return <ReviewDock minimized={min} onMinimize={setMin}><button>確認</button></ReviewDock>;
  }
  render(<Example />);
  const dock = screen.getByRole("region");
  const button = screen.getByRole("button", { name: "確認" });
  fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowUp" });
  expect(dock.style.height).toBe("350px");
  fireEvent.click(screen.getByText("拡大"));
  expect(dock.style.height).toBe("80dvh");
  fireEvent.click(screen.getByText("元の高さに戻す"));
  expect(dock.style.height).toBe("350px");
  fireEvent.click(screen.getByText("最小化"));
  expect(screen.queryByRole("button", { name: "確認" })).toBeNull();
  fireEvent.click(screen.getByText("展開"));
  expect(screen.getByRole("button", { name: "確認" })).toBe(button);
});

it("ドラッグで高さを変更し、キャンセル後の移動は無視する", () => {
  render(<ReviewDock minimized={false} onMinimize={() => {}}>差分</ReviewDock>);
  const handle = screen.getByRole("separator");
  fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientY: 520 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: 450 });
  expect(handle.getAttribute("aria-valuenow")).toBe("410");
  fireEvent.pointerCancel(handle, { pointerId: 1 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: 200 });
  expect(handle.getAttribute("aria-valuenow")).toBe("410");
});
