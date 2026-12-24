import { expect, it } from "vitest";
import { applySearchReplacePatches as apply, canPatch } from "./patch-engine.ts";

const block = (a: string, b: string) =>
  ["<<<UIM_SEARCH>>>", a, "<<<UIM_REPLACE>>>", b, "<<<END_UIM_PATCH>>>"].join("\n");

it("matches the original even for reversed hunks and inserted search terms", () => {
  const raw = ["Here", "```text", block("bb", "aa"), block("aa", "xx"), "```"].join("\n");
  expect(apply("aa\nbb", raw)).toBe("xx\naa");
});
it("preserves BOM, dominant CRLF and final newline state", () => {
  expect(apply("\uFEFFa\r\nb\r\nc\n", block("a\nb", "x\ny"))).toBe("\uFEFFx\r\ny\r\nc\r\n");
  expect(apply("abc", block("bc", "d\n"))).toBe("ad");
  expect(apply("abc\n", block("b", ""))).toBe("ac\n");
});
it("uses the line threshold and skips delimiter collisions", () => {
  expect(canPatch("a\n".repeat(199))).toBe(false);
  expect(canPatch("a\n".repeat(200))).toBe(true);
  expect(canPatch("a\n".repeat(200) + "<<<UIM_REPLACE>>>")).toBe(false);
});
it.each([
  ["absent", block("missing", "x")],
  ["repeated", block("a", "x")],
  ["overlapping occurrences", block("aa", "x")],
  ["overlapping hunks", block("ab", "x") + "\n" + block("bc", "z")],
  ["nested", block("ab", block("b", "x"))],
  ["empty", block("", "x")],
  ["truncated", block("b", "x").slice(0, -1)],
  ["no markers", "abc"],
])("rejects %s", (_, raw) => expect(() => apply("aaabc", raw)).toThrow());
