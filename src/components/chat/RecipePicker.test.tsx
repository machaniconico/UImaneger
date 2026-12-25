// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../lib/api.ts";
import { RecipePicker } from "./RecipePicker.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("Safari の IME 確定時の Escape はレシピを閉じない", async () => {
  vi.spyOn(api, "editRecipes").mockResolvedValue({
    recipes: [{ id: "spacing", title: "余白と整列", instruction: "余白を揃える", source: "builtin" }],
  });
  render(<RecipePicker root="/sample" instruction="" disabled={false} onPick={vi.fn()} />);
  const trigger = screen.getByRole("button", { name: "レシピ" });
  await userEvent.click(trigger);
  await screen.findByRole("button", { name: "余白と整列" });
  const title = screen.getByRole("textbox", { name: "レシピのタイトル" });
  title.focus();

  fireEvent.keyDown(title, { key: "Escape", keyCode: 229, isComposing: false });
  expect(screen.getByRole("dialog", { name: "編集レシピ" })).toBeTruthy();
  expect(document.activeElement).toBe(title);

  fireEvent.keyDown(title, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "編集レシピ" })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
