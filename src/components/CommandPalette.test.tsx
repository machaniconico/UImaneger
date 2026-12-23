// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CommandPalette } from "./CommandPalette";
import { shortcut } from "../lib/shortcuts";

afterEach(cleanup);

it("検索、IME、実行とフォーカス復帰", () => {
  const run = vi.fn();
  const close = vi.fn();
  const opener = document.body.appendChild(document.createElement("button"));
  opener.focus();
  const { unmount } = render(<CommandPalette commands={[{ label: "編集", run }, { label: "Git", run }]} onClose={close} />);
  const input = screen.getByRole("combobox");
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "xyz" } });
  expect(screen.getByRole("status")).toBeTruthy();
  fireEvent.change(input, { target: { value: "ｇｉｔ" } });
  expect(screen.getByRole("option", { name: "Git" })).toBeTruthy();
  fireEvent.change(input, { target: { value: "git" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(run).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(run).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  unmount();
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

it("単キーはフォーム・編集領域・IME で無効、Ctrl/⌘+K は入力欄からも使える", () => {
  const run = vi.fn(), toggle = vi.fn();
  const commands = ["s", "1", "2", "3"].map(key => ({ key, label: key, run }));
  render(<><textarea /><input /><select /><div contentEditable /></>);
  const handler = (event: KeyboardEvent) => shortcut(event, commands, toggle);
  document.addEventListener("keydown", handler);
  try {
    for (const { key } of commands) {
      for (const el of document.querySelectorAll("textarea,input,select,[contenteditable]")) fireEvent.keyDown(el, { key });
      fireEvent.keyDown(document, { key, isComposing: true });
      fireEvent.keyDown(document, { key, keyCode: 229 });
    }
    expect(run).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "s" });
    expect(run).toHaveBeenCalledOnce();
    fireEvent.keyDown(document.querySelector("input")!, { key: "k", ctrlKey: true });
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(toggle).toHaveBeenCalledTimes(2);
  } finally {
    document.removeEventListener("keydown", handler);
  }
});
