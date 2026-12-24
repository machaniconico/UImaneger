import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectEditContext } from "./context-collector.ts";

let root: string;
const write = (file: string, body: string | Buffer) => writeFileSync(join(root, file), body);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ctx-"));
  mkdirSync(join(root, "src"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("limits rules to valid UTF-8 allowlisted files and filters links and controls", () => {
  write(".env.local", "SECRET");
  write(".uimrc", "a\u0000b");
  write(".uimrc.json", Buffer.from([255]));
  write("AGENTS.md", "use CSS");
  symlinkSync(".env.local", join(root, "CLAUDE.md"));
  symlinkSync("../.env.local", join(root, "src/index.css"));
  write("src/.hidden.css", "--key: SECRET;");
  const { promptAppendix, sentContext } = collectEditContext(root, ["src/a.ts"]);
  expect(sentContext.conventions).toEqual([".uimrc", "AGENTS.md"]);
  expect(promptAppendix).toContain("読み取り専用");
  expect(promptAppendix).toContain("ab");
  expect(promptAppendix).not.toMatch(/SECRET|�/);
});
it("enforces per-file and total byte limits", () => {
  write(".uimrc", "あ".repeat(3000));
  write(".uimrc.json", "a".repeat(8192));
  write("AGENTS.md", "b".repeat(8192));
  write("CLAUDE.md", "c");
  write("src/index.css", "--long: " + "あ".repeat(4096));
  const result = collectEditContext(root, []);
  expect(result.sentContext.conventions).toEqual([".uimrc.json", "AGENTS.md"]);
  const refs = JSON.parse(result.promptAppendix.split("\n").at(-1)!);
  expect(Buffer.byteLength(refs[2].content)).toBeLessThanOrEqual(6144);
});
it("extracts theme blocks and sibling tokens without target duplication", () => {
  write("src/index.css", "@theme { --blue: blue; }\nbody { color: red; }");
  write("tailwind.config.ts", "export default {theme: {extend: {colors: {}}}, plugins: []}");
  write("src/a.css", "--self: skip;");
  for (const name of ["b","c","d","e"]) write("src/"+name+".css", ":root { --gap: 1px; }");
  const result = collectEditContext(root, ["src/a.css"]);
  expect(result.sentContext.attachedTokens).toEqual(["src/index.css", "tailwind.config.ts", "src/b.css","src/c.css","src/d.css"]);
  expect(result.promptAppendix).toContain("@theme");
  expect(result.promptAppendix).toContain("--gap: 1px");
  expect(result.promptAppendix).toContain("extend");
  expect(result.promptAppendix).not.toMatch(/plugins|color: red|self/);
});
