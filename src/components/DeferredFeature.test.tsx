// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { lazy, type ComponentType } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DeferredFeature } from "./DeferredFeature.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderPendingFeature() {
  const onDismiss = vi.fn();
  const load = vi.fn(() => new Promise<{ default: ComponentType }>(() => {}));
  const Pending = lazy(load);
  const { unmount } = render(<DeferredFeature onDismiss={onDismiss}><Pending /></DeferredFeature>);
  expect(load).toHaveBeenCalledOnce();
  return { onDismiss, unmount };
}

it("shows a dismissible alert when the lazy import rejects", async () => {
  const onDismiss = vi.fn();
  const Failed = lazy(() => Promise.reject(new Error("Chunk load failed")));
  render(<DeferredFeature onDismiss={onDismiss}><Failed /></DeferredFeature>, {
    onCaughtError: () => {},
  });

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("読み込めませんでした");
  expect(onDismiss).not.toHaveBeenCalled();
  fireEvent.click(within(alert).getByRole("button", { name: "閉じる" }));
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("dismisses a pending lazy feature on Escape", () => {
  const { onDismiss } = renderPendingFeature();
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
  expect(onDismiss).toHaveBeenCalledOnce();
});

it.each([
  { isComposing: true },
  { keyCode: 229 },
])("ignores Escape during IME composition (%o)", (event) => {
  const { onDismiss } = renderPendingFeature();
  fireEvent.keyDown(document.body, { key: "Escape", ...event });
  expect(onDismiss).not.toHaveBeenCalled();
});

it("lets an open dialog handle Escape without dismissing the pending feature", () => {
  const { onDismiss } = renderPendingFeature();
  const onDialogKeyDown = vi.fn();
  render(<dialog open onKeyDown={onDialogKeyDown}><button>Close dialog</button></dialog>);

  fireEvent.keyDown(screen.getByRole("button", { name: "Close dialog" }), { key: "Escape" });
  expect(onDialogKeyDown).toHaveBeenCalledOnce();
  expect(onDismiss).not.toHaveBeenCalled();
});

it("removes its document capture listener on unmount", () => {
  const add = vi.spyOn(document, "addEventListener");
  const remove = vi.spyOn(document, "removeEventListener");
  const { onDismiss, unmount } = renderPendingFeature();
  const listener = add.mock.calls.find(([type, , capture]) => type === "keydown" && capture === true)?.[1];
  expect(listener).toEqual(expect.any(Function));

  unmount();
  expect(remove).toHaveBeenCalledWith("keydown", listener, true);
  expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
  expect(onDismiss).not.toHaveBeenCalled();
});
