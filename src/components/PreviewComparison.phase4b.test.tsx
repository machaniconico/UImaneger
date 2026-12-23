// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PreviewComparison } from "./PreviewComparison";
import { AfterPreview } from "./AfterPreview";
import { DEFAULT_VIEWPORT } from "../lib/viewport";
import type { ProjectInfo } from "../lib/types";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const info: ProjectInfo = {
  root: "/demo", name: "demo", framework: "Vite", runCommand: "", running: true,
  beforeProxyPort: 4111, afterProxyPort: 4222, targetPortBefore: null, targetPortAfter: null, gitMode: null,
};
function example(mode: "multi" | "opacity", opacity = 60) {
  return <PreviewComparison mode={mode} tab="after" viewport={DEFAULT_VIEWPORT} ready
    divider={50} dragging={false} opacity={opacity} onDrag={vi.fn()} onCommit={vi.fn()}>
    <div>Before</div>
    <AfterPreview info={info} navigation={{ path: "/demo", nonce: 1 }}
      reference={{ src: "data:image/png;base64,YQ==", opacity: 35 }} />
  </PreviewComparison>;
}

it("変更後の同じルートと参考画像を3幅で表示する", () => {
  render(example("multi"));
  const frames = screen.getAllByTitle(/^変更後プレビュー/) as HTMLIFrameElement[];
  expect(frames).toHaveLength(3);
  expect(frames.every(frame => frame.src === "http://localhost:4222/demo")).toBe(true);
  expect(frames.map(frame => frame.parentElement?.style.width)).toEqual(["390px", "768px", "1280px"]);
  for (const img of screen.getAllByAltText("参考画像")) {
    expect(img.style.opacity).toBe("0.35");
    expect(img.classList.contains("pointer-events-none")).toBe(true);
  }
});

it("Alt とホールドは一時的に反対側を表示し、解放とフォーカス喪失で元に戻る", () => {
  const { rerender } = render(example("opacity"));
  const style = screen.getByTitle("変更後プレビュー").closest("section")!.style;
  fireEvent.keyDown(window, { key: "Alt" });
  expect(style.opacity).toBe("0");
  fireEvent.keyUp(window, { key: "Alt" });
  expect(style.opacity).toBe("0.6");
  rerender(example("opacity", 0));
  fireEvent.pointerDown(screen.getByText(/切替ホールド/));
  expect(style.opacity).toBe("1");
  fireEvent.blur(window);
  expect(style.opacity).toBe("0");
});

it("選択時に応答がなければ再接続とファイル指定に誘導する", () => {
  vi.useFakeTimers();
  const onEditFiles = vi.fn();
  render(<AfterPreview info={info} selectMode onEditFiles={onEditFiles} />);
  const original = screen.getByTitle("変更後プレビュー");
  fireEvent.load(original);
  act(() => { vi.advanceTimersByTime(5100); });
  expect(screen.getByText(/CSP/)).toBeTruthy();
  fireEvent.click(screen.getByText("再接続"));
  const reloaded = screen.getByTitle("変更後プレビュー");
  expect(reloaded).not.toBe(original);
  act(() => { vi.advanceTimersByTime(6000); });
  expect(screen.queryByText(/Inspector 接続診断/)).toBeNull();
  fireEvent.load(reloaded);
  act(() => { vi.advanceTimersByTime(4999); });
  expect(screen.queryByText(/Inspector 接続診断/)).toBeNull();
  act(() => { vi.advanceTimersByTime(1); });
  expect(screen.getByText(/Inspector 接続診断/)).toBeTruthy();
  fireEvent.click(screen.getByText("ファイルから編集"));
  expect(onEditFiles).toHaveBeenCalledOnce();
});
