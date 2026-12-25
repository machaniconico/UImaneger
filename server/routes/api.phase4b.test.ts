// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { api, __stores } from "./api.ts";
import { openProject, stopProject } from "../lib/state.ts";
import type { EditProposal } from "../lib/types.ts";

const generate = vi.hoisted(() => vi.fn());
vi.mock("../lib/claude.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/claude.ts")>(),
  hasKey: () => true, streamComplete: generate, complete: generate,
}));

const app = new Hono().route("/api", api);
const original = "\uFEFF" + Array.from({ length: 16 }, (_, i) => "const v" + i + " = 1;\r\n").join("");
const first = original.replace("v0 = 1", "v0 = 2");
const edited = first.replace("v15 = 1", "v15 = 3");
let root: string;
const path = (file = "a.ts") => join(root, file);
const descriptor = (file = "a.ts", lineNumber = 1) => ({
  tag: "button", source: { fileName: path(file), lineNumber },
});
const post = (route: string, body: object) => app.request("/api/edit" + route, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ expectedRoot: root, instruction: "変更", ...body }),
});
async function json(route: string, body: object, status = 200) {
  const res = await post(route, body);
  const data = await res.json() as EditProposal;
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data;
}
async function proposal() {
  generate.mockResolvedValueOnce(edited.slice(1).replaceAll("\r", ""));
  const result = await json("", { targetFiles: ["a.ts"] });
  expect(result.ok).toBe(true);
  return result.proposalId!;
}
beforeEach(async () => {
  generate.mockReset();
  root = realpathSync(mkdtempSync(join(tmpdir(), "uim-4b-")));
  writeFileSync(path(), original);
  writeFileSync(path("b.ts"), "const b = 1;\n");
  await openProject(root, { command: "echo ready" });
});
afterEach(async () => {
  await stopProject();
  __stores.proposalStore.clear();
  rmSync(root, { recursive: true, force: true });
});

describe("/edit/derive", () => {
  it("retains the snapshot and only writes selected hunks via apply, with undo", async () => {
    const id = await proposal();
    const result = await json("/derive", {proposalId:id, selections:[{file:"a.ts", hunkIndices:[0]}]});
    expect(result).toMatchObject({ok:true,partial:true,validation:{ok:true}});
    expect(result.proposalId).not.toBe(id);
    expect(__stores.proposalStore.get(result.proposalId!)?.expectedRoot).toBe(root);
    expect(result.diff).not.toContain("v15");
    expect(__stores.proposalStore.get(result.proposalId!)?.originalBytes)
      .toBe(__stores.proposalStore.get(id)?.originalBytes);
    expect(readFileSync(path(),"utf8")).toBe(original);
    expect((await json("/apply", {proposalId:result.proposalId})).ok).toBe(true);
    expect(readFileSync(path(),"utf8")).toBe(first);
    await json("/undo", {});
    expect(readFileSync(path(),"utf8")).toBe(original);
  });

  it("uses the parent bytes even when disk changes before derivation", async () => {
    const id = await proposal();
    writeFileSync(path(), "external");
    const {proposalId} = await json("/derive", {proposalId:id, selections:[{file:path(), hunkIndices:[1]}]});
    expect((await json("/apply", {proposalId}, 409)).code).toBe("STALE_PROPOSAL");
    expect(readFileSync(path(),"utf8")).toBe("external");
  });

  it("rejects invalid, empty, expired and cross-project requests", async () => {
    const proposalId = await proposal();
    const a = {file:"a.ts"};
    for (const selections of [[], [{...a,include:false}], [{...a,hunkIndices:[]}],
      [{file:"b.ts"}], [{file:"./a.ts"}], [{...a,hunkIndices:[2]}], [{...a,hunkIndices:[0,0]}],
      [{...a,hunkIndices:["1"]}], [{...a,include:1}]])
      await json("/derive", {proposalId, selections}, 400);
    const body = {proposalId, selections:[a]};
    await json("/derive", {...body,expectedRoot:undefined}, 400);
    expect((await json("/derive", {...body,expectedRoot:root+"x"}, 409)).code).toBe("PROJECT_CHANGED");
    expect((await json("/derive", {...body,proposalId:"expired"}, 404)).code).toBe("PROPOSAL_EXPIRED");
    expect(__stores.proposalStore.size).toBe(1);
  });

  it("rechecks syntax after selecting just one side of a paired change", async () => {
    generate.mockResolvedValueOnce("{\n" + original.slice(1) + "}\n");
    const {proposalId} = await json("", {targetFiles:["a.ts"]});
    const result = await json("/derive", {proposalId,selections:[{file:"a.ts",hunkIndices:[0]}]});
    expect(result.validation?.blocking).toBe(true);
    expect(readFileSync(path(),"utf8")).toBe(original);
  });
});

describe("descriptor resolution", () => {
  it("resolves two files over SSE and derives only the second file", async () => {
    generate.mockResolvedValueOnce(['<<<UIM_FILE path="a.ts">>>','const a = 2;', '<<<END_UIM_FILE>>>',
      '<<<UIM_FILE path="b.ts">>>','const b = 3;', '<<<END_UIM_FILE>>>'].join("\n"));
    const res = await post("/stream", {descriptors:[descriptor(), descriptor("b.ts")]});
    const events = [...(await res.text()).matchAll(/^data: (.*)$/gm)].map(m => JSON.parse(m[1]));
    const result = events.at(-1);
    expect(result).toMatchObject({type:"result",ok:true,confidence:"high"});
    expect(result.files).toHaveLength(2);
    expect(generate.mock.calls[0][0]).toContain("選択された複数の要素");
    const derived = await json("/derive", {proposalId:result.proposalId,
      selections:[{file:"a.ts",include:false},{file:"b.ts"}]});
    expect(derived.files).toEqual([result.files[1]]);
    expect(readFileSync(path("b.ts"),"utf8")).toBe("const b = 1;\n");
    await json("/apply", {proposalId:derived.proposalId});
    expect(readFileSync(path("b.ts"),"utf8")).toBe("const b = 3;\n");
    expect(readFileSync(path(),"utf8")).toBe(original);
  });
  it("deduplicates resolved files and preserves each selection in the prompt", async () => {
    generate.mockResolvedValueOnce(first.slice(1));
    const result = await json("", {descriptors:[descriptor(),descriptor("a.ts",10)]});
    expect(result).toMatchObject({ok:true,confidence:"high",relFile:"a.ts"});
    expect(result.files).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toContain('"line":10');
  });
  it("returns ordered resolutions without generation on any low confidence", async () => {
    const result = await json("", {descriptors:[descriptor(),{tag:"missing",id:"unknown-identifier"}]});
    expect(result).toMatchObject({ok:false,code:"AMBIGUOUS_SOURCE",candidates:[],
      resolutions:[{confidence:"high"},{confidence:"low"}]});
    expect(generate).not.toHaveBeenCalled();
  });
  it("does not auto-generate from a protected source hint", async () => {
    // nosemgrep: ajinabraham.njsscan.generic.hardcoded_secrets.node_secret -- テスト用のダミー文字列
    writeFileSync(path(".secret.ts"), "const secret = 1;");
    const result = await json("", { descriptors: [descriptor(), descriptor(".secret.ts")] });
    expect(result.code).toBe("AMBIGUOUS_SOURCE");
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects invalid counts, combinations and malformed snapshots before streaming", async () => {
    const d = descriptor(), descriptors = [d,d];
    for (const body of [{descriptors:[d]}, {descriptors:Array(6).fill(d)}, {descriptors,descriptor:d},
      {descriptors,targetFiles:[]}, {descriptors,files:["a.ts"]},
      {descriptors:[d,{...d,styles:{contrastPassAA:1}}]}]) {
      for (const route of ["","/stream"]) await json(route,body,400);
    }
    const a = {tag:"div",classes:[],domPath:"div"};
    for (const styles of [null, [], {color:5},{width:"a".repeat(257)},{contrastRatio:22},{unknown:"x"}])
      await json("",{descriptor:{...d,styles}},400);
    for (const ancestors of [false,Array(7).fill(a),[{}],[{...a,classes:Array(6).fill("x")}],[{...a,componentName:2}]])
      await json("",{descriptor:{...d,ancestors}},400);
    expect(generate).not.toHaveBeenCalled();
  });
  it("includes sanitized style data separately from source hints", async () => {
    generate.mockResolvedValueOnce(first.slice(1));
    const d = {...descriptor(),styles:{color:"red\n\u0000green",contrastRatio:4.5,contrastPassAA:true},
      ancestors:[{tag:"main",classes:[],domPath:"main"}]};
    expect((await json("",{descriptor:d})).confidence).toBe("high");
    expect(generate.mock.calls[0][0]).toContain('"color":"redgreen","contrastRatio":4.5');
  });
});
