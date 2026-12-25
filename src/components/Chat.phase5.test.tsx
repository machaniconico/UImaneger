// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "../lib/api.ts";
import { Chat } from "./Chat.tsx";

const selected = { tag: "button", classes: [], attrs: {}, domPath: "main>button" };
const builtin = { id: "spacing", source: "builtin", title: "余白と整列", instruction: "余白を揃える" } as const;
const project = { ...builtin, id: "project-0", title: "プロジェクト共通", source: "project" } as const;
const button = (name: string) => screen.getByRole("button", { name });
const deselect = vi.fn();

beforeEach(() => {
  localStorage.clear();
  deselect.mockClear();
  vi.spyOn(api, "getModels").mockResolvedValue({ models: [], default: "" });
  vi.spyOn(api, "editContext").mockResolvedValue({ conventions: [], attachedTokens: [] });
  vi.spyOn(api, "editStream").mockRejectedValue(Error("unexpected send"));
  vi.spyOn(api, "editRecipes").mockResolvedValue({ recipes: [builtin, project] });
  render(<Chat root="/demo" selected={selected} hasKey onDeselect={deselect} />);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("レシピを選ぶと下書きに追記し、送信しない", async () => {
  const field = screen.getByLabelText("編集指示");
  fireEvent.change(field, { target: { value: "見出し" } });
  fireEvent.click(button("レシピ"));
  await screen.findByRole("button", { name: project.title });
  expect(api.editRecipes).toHaveBeenCalledWith("/demo");
  expect(screen.queryByText("削除")).toBeNull();
  fireEvent.click(button(builtin.title));
  expect(field).toHaveProperty("value", "見出し\n" + builtin.instruction);
  expect(document.activeElement).toBe(field);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.editStream).not.toHaveBeenCalled();
});

it("Esc は対象を解除せずに一覧だけ閉じる", async () => {
  fireEvent.click(button("レシピ"));
  fireEvent.keyDown(await screen.findByRole("button", { name: builtin.title }), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(deselect).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button("レシピ"));
});

it("現在の指示を保存し、自分のレシピだけを削除できる", async () => {
  const input = { title: "見出し", instruction: "文字を太く" };
  vi.spyOn(api, "createEditRecipe").mockResolvedValue({ ok: true, recipe: { ...input, id: "mine", source: "user" } });
  vi.spyOn(api, "deleteEditRecipe").mockResolvedValue({ ok: true });
  fireEvent.change(screen.getByLabelText("編集指示"), { target: { value: input.instruction } });
  fireEvent.click(button("レシピ"));
  await screen.findByRole("button", { name: builtin.title });
  fireEvent.change(screen.getByLabelText("レシピのタイトル"), { target: { value: input.title } });
  fireEvent.click(button("保存"));
  await screen.findByRole("button", { name: input.title });
  expect(api.createEditRecipe).toHaveBeenCalledWith(input);
  fireEvent.click(screen.getByRole("button", { name: /を削除/ }));
  await waitFor(() => expect(screen.queryByRole("button", { name: input.title })).toBeNull());
  expect(api.deleteEditRecipe).toHaveBeenCalledWith("mine");
  expect(api.editStream).not.toHaveBeenCalled();
});
