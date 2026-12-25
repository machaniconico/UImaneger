import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { api, __limits, __stores, resetEditState } from "./api.ts";
import { openProject, stopProject } from "../lib/state.ts";
import * as state from "../lib/state.ts";

vi.mock(import("node:fs/promises"), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const app = new Hono().route("/api", api);
const url = "/api/edit/recipes";
const input = { title: "カード", instruction: "横幅を揃える" };
const post = (body: unknown) => app.request(url, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
let dir: string, root: string;
beforeEach(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "api-recipes-")));
  vi.stubEnv("UIM_RECIPES_PATH", join(dir, "recipes.json"));
  vi.stubEnv("UIM_HISTORY_PATH", join(dir, "history.json"));
  root = join(dir, "project");
  mkdirSync(join(root, ".uim"), { recursive: true });
  writeFileSync(join(root, ".uim", "recipes.json"), JSON.stringify([input]));
  await openProject(root, { command: "echo ready" });
});
afterEach(async () => {
  vi.mocked(rename).mockReset();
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

const checkpoints = "/api/edit/checkpoints";
const save = (label: unknown, expectedRoot = root) => app.request(checkpoints, {
  method: "POST", body: JSON.stringify({ label, expectedRoot }),
});
const restore = (id: string, expectedRoot = root) => app.request(checkpoints + "/" + id + "/restore", {
  method: "POST", body: JSON.stringify({ expectedRoot }),
});
function change(relFile: string, previousContent: string, appliedContent: string) {
  const file = join(root, relFile);
  writeFileSync(file, appliedContent);
  return { file, realFile: file, relFile, previousContent, appliedContent };
}

it("チェックポイントの作成・一覧・削除とプロジェクトの照合", async () => {
  expect((await save(" ", root)).status).toBe(400);
  expect((await save("開始", "other")).status).toBe(409);
  expect((await app.request(checkpoints + "?expectedRoot=other")).status).toBe(409);
  const res = await save(" 開始 ");
  expect(res.status).toBe(201);
  const { checkpoint } = await res.json();
  expect(checkpoint).toMatchObject({ label: "開始", undoDepth: 0, anchorId: null });
  expect(await (await app.request(checkpoints)).json()).toEqual({ checkpoints: [checkpoint] });
  expect((await restore(checkpoint.id, "other")).status).toBe(409);
  const remove = () => app.request(checkpoints + "/" + checkpoint.id, { method: "DELETE" });
  expect(await (await remove()).json()).toEqual({ ok: true });
  expect((await remove()).status).toBe(404);
  expect((await restore(checkpoint.id)).status).toBe(404);
  await save("再作成");
  resetEditState();
  expect(await (await app.request(checkpoints)).json()).toEqual({ checkpoints: [] });
});

it("同じファイルと複数ファイルを含む2手を復元し、順番にRedoできる", async () => {
  __stores.undoStack.push({ proposalId: "a", ...change("a.ts", "0", "1") });
  const { checkpoint } = await (await save("基準")).json();
  expect(checkpoint).toMatchObject({ anchorId: "a", undoDepth: 1 });
  const files = [change("a.ts", "1", "2"), change("b.ts", "B", "B2")];
  __stores.undoStack.push({ proposalId: "b", ...files[0], files },
    { proposalId: "c", ...change("a.ts", "2", "3") });
  const res = await restore(checkpoint.id);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, restoredSteps: 2, undoDepth: 1, redoDepth: 2 });
  const contents = () => files.map(f => readFileSync(f.file, "utf8"));
  expect(contents()).toEqual(["1", "B"]);
  expect(__stores.historyLog.map(e => e.kind)).toEqual(["undo", "undo"]);
  expect(await (await restore(checkpoint.id)).json()).toMatchObject({ restoredSteps: 0 });
  for (const expected of [["2", "B2"], ["3", "B2"]]) {
    expect((await app.request("/api/edit/redo", { method: "POST" })).status).toBe(200);
    expect(contents()).toEqual(expected);
  }
});

async function applyChange(proposed: string) {
  const file = join(root, "a.ts");
  const originalBytes = readFileSync(file);
  const proposalId = "edit-" + proposed;
  __stores.proposalStore.set(proposalId, {
    expectedRoot: root, file, realFile: file, relFile: "a.ts",
    originalBytes, original: originalBytes.toString(), proposed, hadBom: false,
    validation: { ok: true, blocking: false, issues: [] },
    confidence: "high", instruction: "変更", createdAt: Date.now(),
  });
  const res = await app.request("/api/edit/apply", {
    method: "POST", body: JSON.stringify({ proposalId, expectedRoot: root }),
  });
  expect(res.status).toBe(200);
}

it("50手目の保存位置は51手目で最古のUndoが脱落しても1手で復元できる", async () => {
  const file = join(root, "a.ts");
  writeFileSync(file, "0");
  for (let i = 1; i <= 50; i++) await applyChange(String(i));
  const { checkpoint } = await (await save("50手目")).json();
  expect(checkpoint.undoDepth).toBe(50);
  await applyChange("51");
  expect(__stores.undoStack).toHaveLength(50);
  const res = await restore(checkpoint.id);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ restoredSteps: 1, undoDepth: 49 });
  expect(readFileSync(file, "utf8")).toBe("50");
});

it("Undo後の別分岐でバイト上限に達しても元の分岐の保存位置は復活しない", async () => {
  const file = join(root, "a.ts");
  writeFileSync(file, "0");
  await applyChange("a");
  const old = (await (await save("元の分岐")).json()).checkpoint;
  expect((await app.request("/api/edit/undo", { method: "POST" })).status).toBe(200);
  await applyChange("b");
  const current = (await (await save("新しい分岐")).json()).checkpoint;
  const limit = __limits.storeMaxBytes;
  try {
    // 履歴枠は4バイト。各手の変更前後が合計2バイトなので2手だけ残る。
    __limits.storeMaxBytes = 6;
    await applyChange("c");
    await applyChange("d");
  } finally {
    __limits.storeMaxBytes = limit;
  }
  expect(__stores.undoStack.map(e => e.proposalId)).toEqual(["edit-c", "edit-d"]);
  const res = await restore(old.id);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "STALE_CHECKPOINT" });
  expect(readFileSync(file, "utf8")).toBe("d");
  expect(await (await restore(current.id)).json()).toMatchObject({ restoredSteps: 2 });
  expect(readFileSync(file, "utf8")).toBe("b");
});

it("外部変更を事前検出し、他のファイルも履歴も変更しない", async () => {
  const { checkpoint } = await (await save("開始")).json();
  const a = change("a.ts", "A", "A2");
  const b = change("b.ts", "B", "B2");
  __stores.undoStack.push({ proposalId: "a", ...a }, { proposalId: "b", ...b });
  writeFileSync(a.file, "外部");
  const res = await restore(checkpoint.id);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "STALE_CHECKPOINT" });
  expect(rename).not.toHaveBeenCalled();
  expect(readFileSync(a.file, "utf8")).toBe("外部");
  expect(readFileSync(b.file, "utf8")).toBe("B2");
  expect(__stores.undoStack).toHaveLength(2);
  expect(__stores.redoStack).toHaveLength(0);
  expect(__stores.historyLog).toHaveLength(0);
});

it("浅い履歴と別の分岐は復元できない", async () => {
  const file = change("a.ts", "0", "1");
  __stores.undoStack.push({ proposalId: "a", ...file });
  const { checkpoint } = await (await save("基準")).json();
  __stores.undoStack.pop();
  for (const id of ["b", "c"]) {
    const res = await restore(checkpoint.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "STALE_CHECKPOINT" });
    __stores.undoStack.push({ proposalId: id, ...file });
  }
});

it("途中失敗で先行ファイルも戻せなければ ROLLBACK_INCOMPLETE を返す", async () => {
  const { checkpoint } = await (await save("開始")).json();
  const a = change("a.ts", "A", "A2");
  const b = change("b.ts", "B", "B2");
  __stores.undoStack.push({ proposalId: "a", ...a }, { proposalId: "b", ...b });
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename).mockImplementationOnce(fs.rename)
    .mockRejectedValueOnce(new Error("write failed"))
    .mockRejectedValueOnce(new Error("revert failed"));
  const res = await restore(checkpoint.id);
  expect(res.status).toBe(500);
  expect(await res.json()).toMatchObject({
    ok: false, code: "ROLLBACK_INCOMPLETE", error: expect.stringContaining("b.ts"),
  });
  expect(__stores.undoStack).toHaveLength(2);
  expect(__stores.redoStack).toHaveLength(0);
  expect(__stores.historyLog).toHaveLength(0);
});

it("20件を超える保存を拒否し、プロジェクトを切り替えるとクリアする", async () => {
  for (let i = 0; i < 20; i++) expect((await save(String(i))).status).toBe(201);
  expect((await save("超過")).status).toBe(400);
  const other = join(dir, "other");
  mkdirSync(other);
  await openProject(other, { command: "echo ready" });
  expect(await (await app.request(checkpoints)).json()).toEqual({ checkpoints: [] });
});

const quickOperation = { kind: "text", oldText: "保存", newText: "登録" };
function quick(fileName: string, operation: unknown = quickOperation, expectedRoot = root) {
  return app.request("/api/edit/quick", {
    method: "POST", body: JSON.stringify({
      descriptor: { tag: "button", source: { fileName, lineNumber: 1 } }, operation, expectedRoot,
    }),
  });
}

it("API キーなしで即時提案を作成し、承認時だけ atomic write して Undo で元のバイト列に戻す", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  const file = join(root, "Button.tsx");
  const original = Buffer.from("\uFEFFexport default <button>保存</button>\r\n");
  writeFileSync(file, original);
  const response = await quick(file);
  expect(response.status).toBe(200);
  const proposal = await response.json();
  expect(proposal).toMatchObject({
    ok: true, relFile: "Button.tsx", diff: expect.stringContaining("登録"),
    validation: { blocking: false }, proposalId: expect.any(String),
  });
  expect(__stores.proposalStore.get(proposal.proposalId)?.originalBytes).toEqual(original);
  expect(readFileSync(file)).toEqual(original);
  expect(rename).not.toHaveBeenCalled();
  const applied = await app.request("/api/edit/apply", {
    method: "POST", body: JSON.stringify({ proposalId: proposal.proposalId, expectedRoot: root }),
  });
  expect(applied.status).toBe(200);
  expect(rename).toHaveBeenCalledWith(expect.any(String), file);
  expect(readFileSync(file, "utf8")).toBe(original.toString().replace("保存", "登録"));
  expect((await app.request("/api/edit/undo", { method: "POST" })).status).toBe(200);
  expect(readFileSync(file)).toEqual(original);
});

it.each([false, true])("概算行での即時編集は提案も書き込みも行わず拒否する (snapshot=%s)", async (snapshot) => {
  const file = join(root, "Button.tsx");
  const original = [
    'export const Other = () => <button id="other">保存</button>;',
    'export const Target = () => <button id="target">保存</button>;',
  ].join("\n");
  writeFileSync(file, original);
  const beforeDir = join(dir, "snapshot");
  const getBefore = snapshot
    ? vi.spyOn(state, "getBefore").mockReturnValue({ dir: beforeDir, root, mode: "snapshot" })
    : undefined;
  try {
    const response = await app.request("/api/edit/quick", {
      method: "POST", body: JSON.stringify({
        descriptor: {
          tag: "button", id: "target",
          source: { fileName: snapshot ? join(beforeDir, "Button.tsx") : file, lineNumber: 1, approximate: true },
        },
        operation: quickOperation, expectedRoot: root,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("正確なソース行") });
    expect(__stores.proposalStore.size).toBe(0);
    expect(rename).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(original);
  } finally {
    getBefore?.mockRestore();
  }
});

it("即時編集は保護パス・ルート外・リンク・不正な入力と非UTF-8を拒否する", async () => {
  const file = join(root, "Button.tsx");
  writeFileSync(file, "<button>保存</button>");
  symlinkSync(file, join(root, "link.tsx"));
  for (const path of [".uim/recipes.json", "../outside.tsx", "link.tsx"])
    expect((await quick(path)).status).toBe(403);
  expect((await quick(file, quickOperation, "other")).status).toBe(409);
  expect((await quick(file, { kind: "class", add: [123] })).status).toBe(400);
  writeFileSync(file, Buffer.from([0xff]));
  expect((await quick(file)).status).toBe(400);
  expect(__stores.proposalStore.size).toBe(0);
});

it("静的な候補が一意でない場合は提案を登録せず NEEDS_LLM を返す", async () => {
  writeFileSync(join(root, "Button.tsx"), "<><button>保存</button><button>保存</button></>");
  const response = await quick("Button.tsx");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: false, code: "NEEDS_LLM", error: expect.any(String) });
  expect(__stores.proposalStore.size).toBe(0);
});

it("クラスが変わらなければ NO_CHANGE、変わる場合も承認まではディスクを変更しない", async () => {
  const file = join(root, "Button.tsx");
  const original = '<button className="old">保存</button>';
  writeFileSync(file, original);
  const unchanged = await quick("Button.tsx", { kind: "class", add: ["old"] });
  expect(unchanged.status).toBe(200);
  expect(await unchanged.json()).toMatchObject({ ok: false, code: "NO_CHANGE" });
  expect(__stores.proposalStore.size).toBe(0);
  const response = await quick("Button.tsx", { kind: "class", add: ["new"], remove: ["old"] });
  expect(await response.json()).toMatchObject({ ok: true, diff: expect.stringContaining('className="new"') });
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("HTML の script 内の文字列は NEEDS_LLM を返し、提案を登録しない", async () => {
  const file = join(root, "index.html");
  const original = `<script>const html = '<button>保存</button>';</script>`;
  writeFileSync(file, original);
  const response = await quick("index.html");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: false, code: "NEEDS_LLM", error: expect.any(String) });
  expect(__stores.proposalStore.size).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(original);
});
