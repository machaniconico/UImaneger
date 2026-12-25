import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { EditRecipe } from "../../../src/lib/types.ts";
import { configPath, writePrivateJson } from "../llm-settings.ts";
import { isInsideRoot } from "../path-policy.ts";
import { getRoot } from "../state.ts";
import { privateLocation, readRegularText } from "./private-file.ts";
import { withBom } from "./text-format.ts";

export type { EditRecipe };
export class RecipeValidationError extends Error {}

const builtins: EditRecipe[] = [
  { id: "spacing", source: "builtin", title: "余白と整列",
    instruction: "既存の余白トークンを使い、関連する要素の間隔と見出し・本文の開始位置を揃えてください。" },
  { id: "contrast", source: "builtin", title: "WCAG AA コントラスト改善",
    instruction: "現在の配色の印象を保ち、文字と背景のコントラスト比を通常の文字で4.5:1以上、大きな文字で3:1以上に調整してください。" },
  { id: "responsive", source: "builtin", title: "狭幅レスポンシブ崩れ修正",
    instruction: "幅320pxでも文字や操作部品が重ならず、横にはみ出さないよう折り返しと幅を調整し、広い画面の配置は維持してください。" },
  { id: "interaction", source: "builtin", title: "ホバー・フォーカス状態追加",
    instruction: "操作できる要素にホバー時の変化と、キーボード操作時に見やすい :focus-visible の輪郭を追加してください。" },
];

const userLimit = 50;

function fields(value: unknown) {
  if (!value || typeof value !== "object") return;
  const { title, instruction } = value as Record<string, unknown>;
  if (typeof title !== "string" || !title.trim() || title.length > 80 ||
      typeof instruction !== "string" || !instruction.trim() || instruction.length > 2000) return;
  return { title: title.trim(), instruction: instruction.trim() };
}

function projectRecipes(root: string): EditRecipe[] {
  const dir = join(root, ".uim");
  const file = join(dir, "recipes.json");
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(file, { throwIfNoEntry: false })?.isFile() || !isInsideRoot(root, file)) return [];
  const raw = readRegularText(file, 64 * 1024) ?? "[]";
  const data = JSON.parse(withBom(raw, false));
  const items = Array.isArray(data) ? data : data?.recipes;
  if (!Array.isArray(items)) return [];
  const recipes: EditRecipe[] = [];
  for (const item of items) {
    const input = fields(item);
    if (input) recipes.push({ ...input, id: "project-" + recipes.length, source: "project" });
    if (recipes.length === 30) break;
  }
  return recipes;
}

function userStore(root: string | null) {
  const file = process.env.UIM_RECIPES_PATH?.trim() || configPath("recipes.json");
  if (!privateLocation(file, root)) throw new Error("レシピの保存先が無効です。");
  const raw = readRegularText(file, 1024 * 1024);
  const data = raw === undefined ? [] : JSON.parse(withBom(raw, false));
  if (!Array.isArray(data) || data.length > userLimit) throw new Error("レシピの形式が不正です。");
  const recipes = data.map((item): EditRecipe => {
    const input = fields(item);
    if (!input || typeof item.id !== "string") throw new Error("レシピの形式が不正です。");
    return { ...input, id: item.id, source: "user" };
  });
  return { file, recipes };
}

export function listRecipes(root: string | null = getRoot()): EditRecipe[] {
  const recipes = [...builtins];
  try {
    if (root) recipes.push(...projectRecipes(root));
  } catch { /* 読めないプロジェクト定義は無視する */ }
  try {
    recipes.push(...userStore(root).recipes);
  } catch { /* 保存先の異常があっても他のレシピは利用できる */ }
  return recipes;
}

export function addUserRecipe(input: unknown): EditRecipe {
  const values = fields(input);
  if (!values) throw new RecipeValidationError("タイトルは1〜80文字、指示は1〜2000文字で入力してください。");
  const { file, recipes } = userStore(getRoot());
  if (recipes.length >= userLimit) throw new RecipeValidationError("レシピは50件まで保存できます。");
  const recipe: EditRecipe = { ...values, id: randomUUID(), source: "user" };
  writePrivateJson(file, [...recipes, recipe]);
  return recipe;
}

export function deleteUserRecipe(id: string): boolean {
  const { file, recipes } = userStore(getRoot());
  const index = recipes.findIndex(recipe => recipe.id === id);
  if (index < 0) return false;
  recipes.splice(index, 1);
  writePrivateJson(file, recipes);
  return true;
}
