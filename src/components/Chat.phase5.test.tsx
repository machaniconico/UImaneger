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

const sourceTarget = { ...selected, textSnippet: "保存", source: { fileName: "Button.tsx", lineNumber: 3 } };

it("概算のソース行では即時編集を表示しない", () => {
  const selected = { ...sourceTarget, source: { ...sourceTarget.source, approximate: true } };
  render(<Chat root="/demo" selected={selected} hasKey />);
  expect(screen.queryByRole("button", { name: "即時編集 (LLM不要)" })).toBeNull();
});

function openQuickEdit(hasKey = false) {
  expect(screen.queryByRole("button", { name: "即時編集 (LLM不要)" })).toBeNull();
  cleanup();
  render(<Chat root="/demo" selected={sourceTarget} hasKey={hasKey} />);
  fireEvent.click(button("即時編集 (LLM不要)"));
}

it("ソースがあれば API キーなしで即時差分を作成して承認待ちにする", async () => {
  const quick = vi.spyOn(api, "quickEdit").mockResolvedValue({
    ok: true, proposalId: "quick", relFile: "Button.tsx", diff: "@@ -1 +1 @@\n-保存\n+登録\n",
  });
  const apply = vi.spyOn(api, "applyEdit").mockResolvedValue({ ok: true });
  openQuickEdit();
  fireEvent.click(button("文言置換"));
  fireEvent.change(screen.getByLabelText("置換後の文言"), { target: { value: "登録" } });
  fireEvent.click(button("即時差分を作成"));
  const approve = await screen.findByText("承認して適用");
  expect(quick).toHaveBeenCalledWith({ descriptor: sourceTarget, expectedRoot: "/demo",
    operation: { kind: "text", oldText: "保存", newText: "登録" } });
  expect(api.editStream).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  fireEvent.click(approve);
  await waitFor(() => expect(apply).toHaveBeenCalledWith("quick", "/demo"));
});

it("クラスの追加・削除を渡し、NEEDS_LLM の理由を表示する", async () => {
  const quick = vi.spyOn(api, "quickEdit").mockResolvedValue({
    ok: false, code: "NEEDS_LLM", error: "対象が複数あります。",
  });
  openQuickEdit();
  fireEvent.click(button("クラス追加/削除"));
  fireEvent.change(screen.getByLabelText("追加するクラス"), { target: { value: "a b" } });
  fireEvent.change(screen.getByLabelText("削除するクラス"), { target: { value: "c" } });
  fireEvent.click(button("即時差分を作成"));
  expect(await screen.findByText(/対象が複数あります/)).toBeTruthy();
  expect(quick).toHaveBeenCalledWith({ descriptor: sourceTarget, expectedRoot: "/demo",
    operation: { kind: "class", add: ["a", "b"], remove: ["c"] } });
  expect(api.editStream).not.toHaveBeenCalled();
  expect(screen.queryByText("承認して適用")).toBeNull();
});

it.each([
  ["STALE_PROPOSAL", "最新の内容から再提案"],
  ["PROPOSAL_EXPIRED", "指示を復元して再生成"],
  ["RATE_LIMITED", "再試行"],
] as const)("即時編集の適用が %s なら警告だけを出し、再送ボタンを表示しない", async (editCode, label) => {
  vi.spyOn(api, "quickEdit").mockResolvedValue({
    ok: true, proposalId: "quick", relFile: "Button.tsx", diff: "@@ -1 +1 @@\n-保存\n+登録\n",
  });
  vi.spyOn(api, "applyEdit").mockResolvedValue({ ok: false, editCode });
  openQuickEdit(true);
  fireEvent.click(button("文言置換"));
  fireEvent.change(screen.getByLabelText("置換後の文言"), { target: { value: "登録" } });
  fireEvent.click(button("即時差分を作成"));
  fireEvent.click(await screen.findByText("承認して適用"));
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: label })).toBeNull();
});
