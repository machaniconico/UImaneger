import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { api, __stores } from "./api.ts";
import { openProject, stopProject } from "../lib/state.ts";
import { ChildProcess } from "node:child_process";
import { startTarget } from "../lib/runner.ts";

vi.mock(import("../lib/runner.ts"), async original => ({
  ...await original(),
  startTarget: vi.fn(async () => ({
    proc: new ChildProcess(), port: 5181, logs: [],
    plan: { framework: "custom", command: "custom", args: [], knownPort: true },
  })),
  killGroup: vi.fn(), findFreePort: async () => 5181,
}));
vi.mock("../lib/proxy.ts", () => ({
  startProxy: async () => ({ port: 5281, close: async () => {} }),
}));

const app = new Hono().route("/api", api);
const url = "/api/edit/proposal-preview";
const status = async () => (await app.request(url)).json();
let root: string;
const post = (path = url, proposalId = "p", expectedRoot = root) =>
  app.request(path, { method: "POST", body: JSON.stringify({ proposalId, expectedRoot }) });

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "b5-api-")));
  vi.stubEnv("UIM_HISTORY_PATH", join(root, "history.json"));
  await openProject(root, { command: "custom" });
  const file = join(root, "a.tsx");
  writeFileSync(file, "old");
  __stores.proposalStore.set("p", {
    expectedRoot: root, file, realFile: file, relFile: "a.tsx",
    originalBytes: Buffer.from("old"), original: "old", proposed: "new", hadBom: false,
    validation: { ok: true, blocking: false, issues: [] },
    confidence: "high", instruction: "変更", createdAt: Date.now(),
  });
});
afterEach(async () => {
  await stopProject();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("checks both roots, required input and proposal expiry", async () => {
  expect((await post(url, "p", "")).status).toBe(400);
  expect((await post(url, "p", "other")).status).toBe(409);
  expect((await post(url, "missing")).status).toBe(404);
  const proposal = __stores.proposalStore.get("p")!;
  proposal.expectedRoot = "other";
  expect((await post()).status).toBe(409);
  proposal.createdAt = 0;
  expect((await post()).status).toBe(404);
});

it.each(["delete", "apply", "reject", "stop"])("starts, reports and stops on %s", async action => {
  expect(await status()).toEqual({ active: false, proposalId: null, previewUrl: null });
  const response = await post();
  expect(await response.json()).toMatchObject({ ok: true, proposalId: "p", port: 5281 });
  expect(startTarget).toHaveBeenCalledWith(expect.any(String), 5181, expect.objectContaining({ command: "custom" }));
  expect(await status()).toMatchObject({ active: true, proposalId: "p" });
  if (action === "stop") await stopProject();
  else {
    const res = action === "delete" ? await app.request(url, { method: "DELETE" }) : await post("/api/edit/" + action);
    expect(res.status).toBe(200);
  }
  expect(await status()).toMatchObject({ active: false });
  expect(readFileSync(join(root, "a.tsx"), "utf8")).toBe(action === "apply" ? "new" : "old");
});

it.each(["vite.config.ts", "package.json"])("rejects %s before starting a preview server", async relFile => {
  const file = join(root, relFile);
  writeFileSync(file, "old");
  Object.assign(__stores.proposalStore.get("p")!, { relFile, file, realFile: file });
  vi.mocked(startTarget).mockClear();
  const response = await post();
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining("承認前ライブプレビュー") });
  expect(startTarget).not.toHaveBeenCalled();
});

it("only stops the requested proposal when DELETE is scoped", async () => {
  expect((await post()).status).toBe(200);
  const remove = async (id: string) =>
    (await app.request(url + "?proposalId=" + id, { method: "DELETE" })).json();
  expect(await remove("other")).toEqual({ ok: true, stopped: false });
  expect(await status()).toMatchObject({ active: true, proposalId: "p" });
  expect(await remove("p")).toEqual({ ok: true, stopped: true });
  expect(await status()).toMatchObject({ active: false });
});
