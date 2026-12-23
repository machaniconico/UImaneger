// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DiffView } from "./DiffView";

afterEach(cleanup);
const diff = "@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d";
const files = ["a.ts", "b.ts"].map(file => ({ file, diff }));
const derive = "選択部分で派生提案を作成";

it("ハンクの混在・ファイル除外・全解除からの復帰を扱う", () => {
  const onDerive = vi.fn();
  const onApply = vi.fn();
  render(<DiffView diff={diff} files={files} onApply={onApply} onReject={vi.fn()} onDerive={onDerive} />);
  const [a, b, first, second] = screen.getAllByRole("checkbox") as HTMLInputElement[];
  expect([a, b, first, second].every(box => box.checked)).toBe(true);
  fireEvent.click(first);
  expect(a.indeterminate).toBe(true);
  fireEvent.click(b);
  fireEvent.click(screen.getByText(derive));
  expect(onDerive).toHaveBeenCalledWith([{ file: "a.ts", hunkIndices: [1] }, { file: "b.ts", include: false }]);
  expect(onApply).not.toHaveBeenCalled();
  fireEvent.click(second);
  expect((screen.getByText(derive) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(a);
  fireEvent.click(b);
  fireEvent.click(screen.getByText("全 2 ファイルを承認して適用"));
  expect(onApply).toHaveBeenCalledOnce();
});

it("閲覧専用の差分に採否操作を表示しない", () => {
  render(<DiffView diff={diff} files={files} readOnly partial />);
  expect(screen.getByText("部分適用")).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText(derive)).toBeNull();
});
