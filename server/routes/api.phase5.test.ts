import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { api } from "./api.ts";
import { openProject, stopProject } from "../lib/state.ts";

const app = new Hono().route("/api", api);
const url = "/api/edit/recipes";
const input = { title: "カード", instruction: "横幅を揃える" };
const post = (body: unknown) => app.request(url, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
let dir: string, root: string;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "api-recipes-")));
  vi.stubEnv("UIM_RECIPES_PATH", join(dir, "recipes.json"));
  root = join(dir, "project");
  mkdirSync(join(root, ".uim"), { recursive: true });
  writeFileSync(join(root, ".uim", "recipes.json"), JSON.stringify([input]));
  await openProject(root, { command: "echo ready" });
});
afterEach(async () => {
  await stopProject();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("一覧は expectedRoot を確認し、追加・削除を反映する", async () => {
  expect((await app.request(url + "?expectedRoot=other")).status).toBe(409);
  const created = await post(input);
  expect(created.status).toBe(201);
  const data = await created.json();
  expect(data).toMatchObject({ ok: true, recipe: { ...input, source: "user" } });
  const res = await app.request(url + "?expectedRoot=" + encodeURIComponent(root));
  expect(res.status).toBe(200);
  const { recipes } = await res.json();
  expect(recipes).toHaveLength(6);
  expect(recipes[4]).toMatchObject({ ...input, source: "project" });
  expect(recipes[5]).toEqual(data.recipe);
  const remove = (id: string) => app.request(url + "/" + id, { method: "DELETE" });
  for (const item of [recipes[0], recipes[4]]) expect((await remove(item.id)).status).toBe(404);
  const deleted = await remove(data.recipe.id);
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ ok: true });
  expect((await remove(data.recipe.id)).status).toBe(404);
  expect((await (await app.request(url)).json()).recipes).toHaveLength(5);
});

it("不正な入力は400で拒否し、長さの上限は許可する", async () => {
  for (const patch of [{ title: " " }, { instruction: "" }, { title: 1 }, { instruction: null },
    { title: "あ".repeat(81) }, { instruction: "x".repeat(2001) }]) {
    expect((await post({ ...input, ...patch })).status).toBe(400);
  }
  expect((await post({ title: "あ".repeat(80), instruction: "x".repeat(2000) })).status).toBe(201);
});
