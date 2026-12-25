import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { api, __stores } from "./api.ts";
import { openProject, stopProject } from "../lib/state.ts";

const generate = vi.hoisted(() => vi.fn());
vi.mock("../lib/claude.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/claude.ts")>(),
  hasKey: () => true, streamComplete: generate, complete: generate,
}));

const app = new Hono().route("/api", api);
let dir: string, root: string;
const path = (name: string) => join(root, name);
const write = (name: string, source: string) => writeFileSync(path(name), source);
const descriptor = (name = "a.ts") => ({
  tag: "button", source: { fileName: path(name), lineNumber: 1 }, styles: { color: "red" },
});
async function post(body: object, status = 200, route = "edit") {
  const res = await app.request("/api/" + route, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRoot: root, instruction: "変更", ...body }),
  });
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data;
}
const multi = (n: number) => ["a","b"].map(name =>
  `<<<UIM_FILE path="${name}.ts">>>\nconst ${name} = ${n};\n<<<END_UIM_FILE>>>`).join("\n");
const targetFiles = ["a.ts", "b.ts"];

beforeEach(async () => {
  generate.mockReset();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "uim-4c-")));
  vi.stubEnv("UIM_HISTORY_PATH", join(dir, "history.json"));
  root = join(dir, "project");
  mkdirSync(root);
  write("a.ts", "const a = 1;\n");
  write("b.ts", "const b = 1;\n");
  await openProject(root, { command: "echo ready" });
});
afterEach(async () => {
  await stopProject();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("merges pins and selections, attaches sanitized references and reports context", async () => {
  write(".uimrc", "prefer rem");
  mkdirSync(path("src"));
  write("src/index.css", "@theme { --gap: 2rem; }\n:root { --余白-小: 4px; }");
  generate.mockResolvedValueOnce(multi(2));
  const result = await post({ descriptor: descriptor(), targetFiles });
  expect(result.ok).toBe(true);
  expect(result.files).toHaveLength(2);
  expect(result.sentContext).toEqual({ targetFiles, attachedTokens: ["src/index.css"], conventions: [".uimrc"], imageCount: 0 });
  const prompt = generate.mock.calls[0][0];
  for (const text of ['"color":"red"', "prefer rem", "--gap: 2rem", "--余白-小: 4px", "読み取り専用"])
    expect(prompt).toContain(text);
  const res = await app.request("/api/edit/context?expectedRoot="+encodeURIComponent(root));
  expect(await res.json()).toEqual({ conventions: [".uimrc"], attachedTokens: ["src/index.css"] });
  expect((await app.request("/api/edit/context?expectedRoot=another")).status).toBe(409);
  generate.mockResolvedValueOnce("const a = 3;");
  const single = await post({ descriptors: [descriptor(),descriptor()], targetFiles: ["a.ts"] });
  expect(single.sentContext.targetFiles).toEqual(["a.ts"]);
  expect(single.files).toBeUndefined();
});

it("rejects unsafe pins before resolution and limits the combined count", async () => {
  const pins = ["b.ts","c.ts","d.ts","e.ts","f.ts"];
  for (const name of pins) write(name, "const x = 1;");
  await post({ descriptor: descriptor(), targetFiles: pins }, 400);
  await post({ descriptor: descriptor("missing"), targetFiles: [".env"] }, 403);
  await post({ descriptor: descriptor(), targetFiles: ["no.ts"] }, 404);
  write(".hidden.ts", "secret");
  await post({ descriptor: descriptor(".hidden.ts"), targetFiles }, 403);
  const low = await post({ descriptor: { tag: "missing" }, targetFiles });
  expect(low.code).toBe("AMBIGUOUS_SOURCE");
  expect(generate).not.toHaveBeenCalled();
});

const big = "\uFEFF" + Array.from({ length: 200 }, (_, i) => `const a${i} = 1;\r\n`).join("");
const patch = (replacement: string) =>
  `<<<UIM_SEARCH>>>\nconst a1 = 1;\n<<<UIM_REPLACE>>>\n${replacement}\n<<<END_UIM_PATCH>>>`;

it("patches in memory then applies via the original byte guard", async () => {
  write("a.ts", big);
  generate.mockResolvedValueOnce(patch("const a1 = 3;"));
  const proposal = await post({ targetFiles: ["a.ts"] });
  expect(proposal.sentContext.patchMode).toBe(true);
  expect(proposal.diff).toContain("+const a1 = 3;");
  expect(generate).toHaveBeenCalledTimes(1);
  expect(readFileSync(path("a.ts"), "utf8")).toBe(big);
  await post({ proposalId: proposal.proposalId }, 200, "edit/apply");
  expect(readFileSync(path("a.ts"), "utf8")).toBe(big.replace("a1 = 1", "a1 = 3"));
});
it.each(["invalid", patch("const a1 = ;")])("falls back once after %s", async raw => {
  write("a.ts", big);
  generate.mockResolvedValueOnce(raw).mockResolvedValueOnce(big.replace("a1 = 1", "a1 = 4"));
  const proposal = await post({ targetFiles: ["a.ts"] });
  expect(proposal.diff).toContain("+const a1 = 4;");
  expect(generate).toHaveBeenCalledTimes(2);
  expect(generate.mock.calls[0][0]).toContain("<<<UIM_SEARCH>>>");
  expect(generate.mock.calls[1][0]).not.toContain("<<<UIM_SEARCH>>>");
});

it.each(["multi", "single"])("refines a %s proposal that only changed a.ts", async mode => {
  generate.mockResolvedValueOnce(mode === "multi" ? multi(2).split("\n<<<UIM_FILE")[0] : "const a = 2;")
    .mockResolvedValueOnce('<<<UIM_FILE path="b.ts">>>\nconst b = 3;\n<<<END_UIM_FILE>>>');
  const first = await post({ targetFiles: mode === "multi" ? targetFiles : ["a.ts"] });
  expect(first.ok).toBe(true);
  expect(first.diff).not.toContain("b.ts");
  const next = await post({ targetFiles, previousProposalId: first.proposalId });
  expect(next.ok).toBe(true);
  expect(generate.mock.calls[1][0]).toContain("const a = 2;");
  expect(generate.mock.calls[1][0]).toContain("const b = 1;");
  expect(next.diff).toContain("+const a = 2;");
  expect(next.diff).toContain("+const b = 3;");
});

it("refines reordered targets and rejects missing, mismatched and stale drafts", async () => {
  generate.mockResolvedValueOnce(multi(2)).mockResolvedValueOnce(multi(3).split('\n<<<UIM_FILE')[0]);
  const previousProposalId = (await post({ targetFiles })).proposalId;
  const next = await post({ targetFiles: [...targetFiles].reverse(), previousProposalId });
  expect(next.diff).toContain("+const b = 2;");
  expect(next.diff).toContain("+const a = 3;");
  expect(generate.mock.calls[1][0]).toContain("前回の作業版");
  expect(generate.mock.calls[1][0]).toContain("const b = 2;");
  write("c.ts", "const c = 1;");
  expect((await post({ targetFiles: ["b.ts","c.ts"], previousProposalId })).code).toBe("PROPOSAL_EXPIRED");
  expect((await post({ targetFiles, previousProposalId: "missing" })).code).toBe("PROPOSAL_EXPIRED");
  write("a.ts", "changed");
  expect((await post({ targetFiles, previousProposalId })).code).toBe("PROPOSAL_EXPIRED");
  expect(generate).toHaveBeenCalledTimes(2);
});

it("merges persistent snapshots without rebuilding undo state", async () => {
  generate.mockResolvedValueOnce(multi(2));
  const { proposalId } = await post({ targetFiles });
  await post({ proposalId }, 200, "edit/apply");
  await post({}, 200, "edit/undo");
  await post({}, 200, "edit/redo");
  __stores.historyLog.shift();
  __stores.undoStack.splice(0);
  const { history } = await (await app.request("/api/edit/history")).json();
  expect(history).toHaveLength(3);
  expect(history[0].persisted).toBeUndefined();
  expect(history[0].diff).toContain("+const b = 2;");
  expect(history[1].diff).toContain("-const a = 2;");
  expect(history[2]).toMatchObject({ persisted: true, kind: "apply", diff: expect.stringContaining("+const a = 2;") });
  expect(__stores.undoStack).toHaveLength(0);
});

const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: root })).stdout.trim();
const commit = (files: unknown, status: number) => post({ message: "selected", files }, status, "git/commit");
async function init() {
  await git("init", "-q");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await git("add", ".");
  await git("commit", "--no-gpg-sign", "-qm", "initial");
}
it("commits only literal selected paths and preserves unrelated staging", async () => {
  await init();
  write("b.ts", "staged");
  await git("add", "b.ts");
  write("a.ts", "changed");
  write("[ab].ts", "literal");
  await commit(["[ab].ts"], 200);
  expect(await git("show", "--pretty=", "--name-only", "HEAD")).toBe("[ab].ts");
  expect(await git("diff", "--cached", "--name-only")).toBe("b.ts");
  await commit(["[ab].ts"], 409);
  await commit(["a.ts"], 200);
  expect(await git("show", "HEAD:a.ts")).toBe("changed");
  expect(await git("show", "HEAD:b.ts")).toBe("const b = 1;");
});
if (process.platform !== "win32") {
  it("commits filenames starting with pathspec magic literally", async () => {
    await init();
    write("a.ts", "unselected");
    const files = [":!a.ts", ":a.ts"];
    for (const file of files) write(file, "literal");
    await commit(files, 200);
    expect((await git("diff", "--name-only", "HEAD^", "HEAD")).split("\n")).toEqual(files);
  });
}

it("commits the original deletion when a staged rename destination is deleted (RD)", async () => {
  rmSync(path("b.ts"));
  await init();
  await git("mv", "a.ts", "b.ts");
  rmSync(path("b.ts"));
  await commit(["b.ts", "a.ts"], 200);
  expect(await git("diff", "--name-status", "HEAD^", "HEAD")).toBe("D\ta.ts");
  expect(await git("status", "--porcelain")).toBe("");
});

it.each(["a.ts", "/a.ts"])("rejects a recreated ignored rename source before staging a partial commit (%s)", async rule => {
  await init();
  const head = await git("rev-parse", "HEAD");
  await git("mv", "a.ts", "c.ts");
  write(".gitignore", rule + "\n");
  write("a.ts", "ignored\n");
  write("c.ts", "unstaged edit\n");
  const index = await git("ls-files", "--stage");

  expect(await commit(["c.ts", "a.ts"], 409)).toMatchObject({ code: "IGNORED_FILE" });
  expect(await git("rev-parse", "HEAD")).toBe(head);
  expect(await git("ls-files", "--stage")).toBe(index);
  expect(await git("ls-files", "--", "a.ts")).toBe("");
});

it("returns 409 without committing unrelated staging for a deleted addition (AD)", async () => {
  await init();
  const head = await git("rev-parse", "HEAD");
  write("new.ts", "temporary");
  write("b.ts", "unrelated");
  await git("add", "new.ts", "b.ts");
  rmSync(path("new.ts"));
  expect(await commit(["new.ts"], 409)).toMatchObject({ error: "コミットする変更がありません" });
  expect(await git("rev-parse", "HEAD")).toBe(head);
  expect(await git("diff", "--cached", "--name-only")).toBe("b.ts");
});

it("commits 400 long paths exceeding the Windows command line limit", async () => {
  await init();
  const files = Array.from({ length: 400 }, (_, i) => `${"x".repeat(85)} ${i}.ts`);
  expect(files.join(" ").length).toBeGreaterThan(32767);
  for (const file of files) write(file, "new file\n");
  write("b.ts", "unrelated");
  await git("add", "b.ts");
  await commit(files, 200);
  expect((await git("diff", "--name-only", "HEAD^", "HEAD")).split("\n").sort()).toEqual([...files].sort());
  // 先頭のチャンクに差分がなくても、最後のチャンクまで検査する。
  const last = files[files.length - 1];
  write(last, "changed\n");
  await commit(files, 200);
  expect(await git("diff", "--name-only", "HEAD^", "HEAD")).toBe(last);
  expect(await git("diff", "--cached", "--name-only")).toBe("b.ts");
}, 30_000);

it("commits all 400 paths for 200 renames", async () => {
  mkdirSync(path("old"));
  const names = Array.from({ length: 200 }, (_, i) => `${i}.ts`);
  for (const name of names) write(`old/${name}`, `// ${name}\n`);
  await init();
  await git("mv", "old", "new");
  const files = names.flatMap(name => [`old/${name}`, `new/${name}`]);
  await commit(files, 200);
  const changed = await git("diff", "--no-renames", "--name-only", "HEAD^", "HEAD");
  expect(changed.split("\n").sort()).toEqual(files.sort());
}, 30_000);

it("rejects 401 selected paths before staging", async () => {
  await init();
  const files = Array.from({ length: 401 }, (_, i) => `${i}.ts`);
  expect(await commit(files, 400)).toMatchObject({
    code: "INVALID_FILES", error: "files は 1〜400 件の配列で指定してください。",
  });
});

it("validates selected files and blocks partial commits during merge before staging", async () => {
  await init();
  write("a.ts", "changed");
  symlinkSync("../history.json", path("link"));
  for (const files of [null, [], [""], [42], ["x\0"], ["a\nb"], [path("a.ts")]])
    await commit(files, 400);
  for (const file of [".env","../x","node_modules/x","link"])
    await commit(["a.ts", file], 403);
  write(".git/MERGE_HEAD", await git("rev-parse", "HEAD")+"\n");
  await commit(["a.ts"], 409);
  expect(await git("diff", "--cached", "--name-only")).toBe("");
});

it("rejects deleted directories and allows individual deleted files", async () => {
  mkdirSync(path("nested"));
  write("nested/x", "one");
  write("nested/y", "two");
  await init();
  rmSync(path("nested"), { recursive: true });
  await commit(["nested"], 400);
  expect(await git("diff", "--cached", "--name-only")).toBe("");
  await commit(["nested/x"], 200);
  expect(await git("show", "--pretty=", "--name-only", "HEAD")).toBe("nested/x");
  await git("add", "--", "nested/y");
  await commit(["nested/y"], 200);
});

it("does not retry a failed provider request in patch mode", async () => {
  write("a.ts", big);
  generate.mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }));
  const res = await app.request("/api/edit", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ targetFiles: ["a.ts"], instruction: "変更" }),
  });
  expect((await res.json()).code).toBe("LLM_RATE_LIMITED");
  expect(generate).toHaveBeenCalledTimes(1);
});
