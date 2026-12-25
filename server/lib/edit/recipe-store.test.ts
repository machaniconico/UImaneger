import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configPath } from "../llm-settings.ts";
import { addUserRecipe, deleteUserRecipe, listRecipes, RecipeValidationError } from "./recipe-store.ts";

let dir: string, root: string, projectFile: string, userFile: string;
vi.mock("../state.ts", () => ({ getRoot: () => root }));
const input = { title: "見出し", instruction: "見出しの高さを揃える" };
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "recipes-")));
  root = join(dir, "project");
  mkdirSync(join(root, ".uim"), { recursive: true });
  projectFile = join(root, ".uim", "recipes.json");
  userFile = join(dir, "config", "recipes.json");
  vi.stubEnv("UIM_RECIPES_PATH", userFile);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("標準4件と有効なプロジェクト定義30件を返す", () => {
  const defaults = listRecipes(root);
  expect(defaults.map(r => r.title)).toEqual(["余白と整列", "WCAG AA コントラスト改善", "狭幅レスポンシブ崩れ修正", "ホバー・フォーカス状態追加"]);
  expect(defaults.every(r => r.source === "builtin" && r.instruction)).toBe(true);
  writeFileSync(projectFile, JSON.stringify([null, {}, ...Array(31).fill({ ...input, source: "user", id: "fake" })]));
  const items = listRecipes(root);
  expect(items).toHaveLength(34);
  expect(new Set(items.map(r => r.id)).size).toBe(34);
  expect(items.slice(4).every(r => r.source === "project")).toBe(true);
  expect(items[4]).toMatchObject(input);
});

it("64 KiB を超える定義と破損 JSON を無視する", () => {
  const raw = JSON.stringify({ recipes: [input] });
  const limit = raw + " ".repeat(65536 - Buffer.byteLength(raw));
  writeFileSync(projectFile, limit);
  expect(listRecipes(root)).toHaveLength(5);
  for (const invalid of [limit + " ", "{", "null"]) {
    writeFileSync(projectFile, invalid);
    expect(listRecipes(root)).toHaveLength(4);
  }
});

it("プロジェクトとユーザーの UTF-8 BOM 付き JSON を読み込む", () => {
  writeFileSync(projectFile, "\uFEFF" + JSON.stringify([input]));
  mkdirSync(join(dir, "config"));
  writeFileSync(userFile, "\uFEFF" + JSON.stringify([{ ...input, id: "custom" }]));
  expect(listRecipes(root).slice(4)).toEqual([
    { ...input, id: "project-0", source: "project" },
    { ...input, id: "custom", source: "user" },
  ]);
});

it("UIM_RECIPES_PATH が空なら既定の設定先に保存する", () => {
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "XDG_CONFIG_HOME"]) vi.stubEnv(key, dir);
  vi.stubEnv("UIM_RECIPES_PATH", "");
  const recipe = addUserRecipe(input);
  expect(existsSync(configPath("recipes.json"))).toBe(true);
  expect(listRecipes(root)).toContainEqual(recipe);
  expect(existsSync(userFile)).toBe(false);
});

it("同一プロジェクト内へのリンクも .uim から外へのリンクも辿らない", () => {
  const target = join(root, "target");
  writeFileSync(target, JSON.stringify([input]));
  symlinkSync(target, projectFile);
  expect(listRecipes(root)).toHaveLength(4);
  rmSync(join(root, ".uim"), { recursive: true });
  writeFileSync(join(dir, "recipes.json"), JSON.stringify([input]));
  symlinkSync(dir, join(root, ".uim"), "dir");
  expect(listRecipes(root)).toHaveLength(4);
});

it("プロジェクト内やリンク経由の保存先を拒否する", () => {
  vi.stubEnv("UIM_RECIPES_PATH", projectFile);
  expect(() => addUserRecipe(input)).toThrow();
  expect(existsSync(projectFile)).toBe(false);
  vi.stubEnv("UIM_RECIPES_PATH", userFile);
  symlinkSync(dir, join(dir, "config"), "dir");
  expect(() => addUserRecipe(input)).toThrow();
  expect(existsSync(userFile)).toBe(false);
  const target = join(dir, "target");
  writeFileSync(target, JSON.stringify([{ ...input, id: "secret" }]));
  symlinkSync(target, join(dir, "link"));
  vi.stubEnv("UIM_RECIPES_PATH", join(dir, "link"));
  expect(listRecipes(root)).toHaveLength(4);
  expect(() => deleteUserRecipe("secret")).toThrow();
});

it("UUIDで保存し、50件を超える追加を拒否し、ユーザー定義だけを削除する", () => {
  const first = addUserRecipe({ ...input, id: "fake", source: "project" });
  expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(first).toMatchObject({ ...input, source: "user" });
  if (process.platform !== "win32") expect(statSync(userFile).mode & 0o777).toBe(0o600);
  for (let i = 1; i < 50; i++) addUserRecipe(input);
  expect(() => addUserRecipe(input)).toThrow(RecipeValidationError);
  expect(listRecipes()).toHaveLength(54);
  expect(listRecipes()).toContainEqual(first);
  expect(deleteUserRecipe("spacing")).toBe(false);
  expect(deleteUserRecipe(first.id)).toBe(true);
  expect(deleteUserRecipe(first.id)).toBe(false);
  expect(listRecipes()).toHaveLength(53);
});
