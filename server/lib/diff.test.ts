import { describe, it, expect } from "vitest";
import { diffLines, createUnifiedDiff, applySelectedHunks } from "./diff.ts";

describe("diffLines", () => {
  it("returns all-context lines for identical content", () => {
    expect(diffLines("a\nb", "a\nb")).toEqual([
      { type: "context", text: "a" },
      { type: "context", text: "b" },
    ]);
  });

  it("returns empty array for two empty strings", () => {
    expect(diffLines("", "")).toEqual([]);
  });

  it("treats trailing newline-only difference as no change at line level", () => {
    // splitLines strips trailing empty line, so "a\nb" === "a\nb\n"
    expect(diffLines("a\nb", "a\nb\n")).toEqual([
      { type: "context", text: "a" },
      { type: "context", text: "b" },
    ]);
  });

  it("detects pure addition (append only)", () => {
    const out = diffLines("a\nb", "a\nb\nc");
    expect(out).toEqual([
      { type: "context", text: "a" },
      { type: "context", text: "b" },
      { type: "add", text: "c" },
    ]);
  });

  it("detects pure removal (delete only)", () => {
    const out = diffLines("a\nb\nc", "a\nb");
    expect(out).toEqual([
      { type: "context", text: "a" },
      { type: "context", text: "b" },
      { type: "remove", text: "c" },
    ]);
  });

  it("detects mixed change (modify a line)", () => {
    const out = diffLines("a\nb\nc", "a\nx\nc");
    expect(out).toEqual([
      { type: "context", text: "a" },
      { type: "remove", text: "b" },
      { type: "add", text: "x" },
      { type: "context", text: "c" },
    ]);
  });

  it("detects single-line change", () => {
    const out = diffLines("hello", "world");
    expect(out).toEqual([
      { type: "remove", text: "hello" },
      { type: "add", text: "world" },
    ]);
  });

  it("emits only add lines when original is empty", () => {
    const out = diffLines("", "a\nb");
    expect(out).toEqual([
      { type: "add", text: "a" },
      { type: "add", text: "b" },
    ]);
  });

  it("emits only remove lines when proposed is empty", () => {
    const out = diffLines("a\nb", "");
    expect(out).toEqual([
      { type: "remove", text: "a" },
      { type: "remove", text: "b" },
    ]);
  });

  it("normalizes CRLF to LF before comparing", () => {
    const out = diffLines("a\r\nb\r\n", "a\r\nb\r\nc");
    expect(out).toEqual([
      { type: "context", text: "a" },
      { type: "context", text: "b" },
      { type: "add", text: "c" },
    ]);
  });

  it("falls back to a bounded-memory full replacement for very large inputs", () => {
    const original = Array.from({ length: 1500 }, (_, i) => `old ${i}`).join("\n");
    const proposed = Array.from({ length: 1500 }, (_, i) => `new ${i}`).join("\n");
    const out = diffLines(original, proposed);
    expect(out).toHaveLength(3000);
    expect(out[0]).toEqual({ type: "remove", text: "old 0" });
    expect(out[1499]).toEqual({ type: "remove", text: "old 1499" });
    expect(out[1500]).toEqual({ type: "add", text: "new 0" });
  });

  it("falls back to a full replacement when one side has too many lines", () => {
    const original = [
      "old head",
      "shared anchor",
      ...Array.from({ length: 20_000 }, (_, i) => `old ${i}`),
    ].join("\n");
    const proposed = ["new head", "shared anchor", "new tail"].join("\n");
    const out = diffLines(original, proposed);

    expect(out).toHaveLength(20_005);
    expect(out[0]).toEqual({ type: "remove", text: "old head" });
    expect(out[1]).toEqual({ type: "remove", text: "shared anchor" });
    expect(out[20_002]).toEqual({ type: "add", text: "new head" });
    expect(out[20_003]).toEqual({ type: "add", text: "shared anchor" });
    expect(out[20_004]).toEqual({ type: "add", text: "new tail" });
  });

  it("returns all-context lines for identical 2,000-line content without falling back", () => {
    const text = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const out = diffLines(text, text);

    expect(out).toHaveLength(2000);
    expect(out.every((l) => l.type === "context")).toBe(true);
  });

  it("computes minimal diff when only the first line changes in a 2,000-line file", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const propLines = [...origLines];
    propLines[0] = "line 1 modified";

    const out = diffLines(origLines.join("\n") + "\n", propLines.join("\n") + "\n");

    expect(out).toHaveLength(2001);
    expect(out[0]).toEqual({ type: "remove", text: "line 1" });
    expect(out[1]).toEqual({ type: "add", text: "line 1 modified" });
    expect(out[2]).toEqual({ type: "context", text: "line 2" });
    expect(out[2000]).toEqual({ type: "context", text: "line 2000" });
  });

  it("computes minimal diff when only the last line changes in a 2,000-line file", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const propLines = [...origLines];
    propLines[1999] = "line 2000 modified";

    const out = diffLines(origLines.join("\n") + "\n", propLines.join("\n") + "\n");

    expect(out).toHaveLength(2001);
    expect(out[0]).toEqual({ type: "context", text: "line 1" });
    expect(out[1998]).toEqual({ type: "context", text: "line 1999" });
    expect(out[1999]).toEqual({ type: "remove", text: "line 2000" });
    expect(out[2000]).toEqual({ type: "add", text: "line 2000 modified" });
  });

  it("computes minimal diff for a single middle-line change in a 2,000-line file", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const propLines = [...origLines];
    propLines[999] = "line 1000 modified";

    const out = diffLines(origLines.join("\n") + "\n", propLines.join("\n") + "\n");

    expect(out).toHaveLength(2001);
    expect(out.filter((l) => l.type === "remove")).toEqual([
      { type: "remove", text: "line 1000" },
    ]);
    expect(out.filter((l) => l.type === "add")).toEqual([
      { type: "add", text: "line 1000 modified" },
    ]);
    expect(out[998]).toEqual({ type: "context", text: "line 999" });
    expect(out[999]).toEqual({ type: "remove", text: "line 1000" });
    expect(out[1000]).toEqual({ type: "add", text: "line 1000 modified" });
    expect(out[1001]).toEqual({ type: "context", text: "line 1001" });
  });

  it("handles blank line insertion and deletion in a 2,000-line file and overlapping repeated blank lines", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const insertedLines = [...origLines.slice(0, 1000), "", ...origLines.slice(1000)];

    const inserted = diffLines(origLines.join("\n") + "\n", insertedLines.join("\n") + "\n");
    expect(inserted).toHaveLength(2001);
    expect(inserted.filter((l) => l.type !== "context")).toEqual([{ type: "add", text: "" }]);
    expect(inserted[1000]).toEqual({ type: "add", text: "" });

    const deleted = diffLines(insertedLines.join("\n") + "\n", origLines.join("\n") + "\n");
    expect(deleted).toHaveLength(2001);
    expect(deleted.filter((l) => l.type !== "context")).toEqual([{ type: "remove", text: "" }]);
    expect(deleted[1000]).toEqual({ type: "remove", text: "" });

    // Prefix/suffix must not overlap on repeated identical lines
    expect(diffLines("\n\n", "\n")).toEqual([
      { type: "context", text: "" },
      { type: "remove", text: "" },
    ]);
    expect(diffLines("\n", "\n\n")).toEqual([
      { type: "context", text: "" },
      { type: "add", text: "" },
    ]);
  });

  it("preserves common prefix and suffix when the middle range exceeds MAX_LCS_CELLS", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const propLines = [...origLines];
    // 100-line shared prefix, 100-line shared suffix, 1,800-line middle (1800*1800 = 3,240,000 > 2,000,000)
    propLines[100] = "line 101 modified";
    propLines[1899] = "line 1900 modified";

    const out = diffLines(origLines.join("\n") + "\n", propLines.join("\n") + "\n");

    expect(out).toHaveLength(100 + 1800 + 1800 + 100);
    expect(out.slice(0, 100).every((l) => l.type === "context")).toBe(true);
    expect(out[99]).toEqual({ type: "context", text: "line 100" });
    expect(out[100]).toEqual({ type: "remove", text: "line 101" });
    expect(out[1899]).toEqual({ type: "remove", text: "line 1900" });
    expect(out[1900]).toEqual({ type: "add", text: "line 101 modified" });
    expect(out[3699]).toEqual({ type: "add", text: "line 1900 modified" });
    expect(out[3700]).toEqual({ type: "context", text: "line 1901" });
    expect(out.slice(3700).every((l) => l.type === "context")).toBe(true);
  });

  it("falls back to full replacement when both first and last lines change in a 2,000-line file", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const propLines = [...origLines];
    propLines[0] = "line 1 modified";
    propLines[1999] = "line 2000 modified";

    const out = diffLines(origLines.join("\n") + "\n", propLines.join("\n") + "\n");

    expect(out).toHaveLength(4000);
    expect(out[0]).toEqual({ type: "remove", text: "line 1" });
    expect(out[1999]).toEqual({ type: "remove", text: "line 2000" });
    expect(out[2000]).toEqual({ type: "add", text: "line 1 modified" });
    expect(out[3999]).toEqual({ type: "add", text: "line 2000 modified" });
  });
});

describe("createUnifiedDiff", () => {
  it("returns empty string when there is no change", () => {
    expect(createUnifiedDiff("a\nb", "a\nb")).toBe("");
  });

  it("returns empty string for identical empty inputs", () => {
    expect(createUnifiedDiff("", "")).toBe("");
  });

  it("emits default header when relFile is omitted", () => {
    const out = createUnifiedDiff("a\nb", "a\nb\nc");
    expect(out.startsWith("--- original\n+++ proposed\n")).toBe(true);
  });

  it("emits a/ b/ header when relFile is provided", () => {
    const out = createUnifiedDiff("a\nb", "a\nb\nc", "file.txt");
    expect(out.startsWith("--- a/file.txt\n+++ b/file.txt\n")).toBe(true);
  });

  it("contains a hunk header with @@ markers and old/new ranges", () => {
    const out = createUnifiedDiff("a\nb", "a\nb\nc", "f.txt");
    // Hunk header line begins with @@ -<old> +<new> @@
    const hunkLine = out.split("\n").find((l) => l.startsWith("@@"));
    expect(hunkLine).toBeDefined();
    expect(hunkLine).toMatch(/^@@ -\S+ \+\S+ @@$/);
  });

  it("includes +/- body lines for an added line", () => {
    // 純粋な追加を検証するため両側とも末尾改行付き入力を使う
    // (末尾改行なし入力だと最終行 b の終端子が変化し GNU 準拠で -b/+b になる。
    //  そのケースは別テスト "emits an old-side no-newline marker ..." がカバー)
    const out = createUnifiedDiff("a\nb\n", "a\nb\nc\n", "f.txt");
    const lines = out.split("\n");
    expect(lines.some((l) => l === "+c")).toBe(true);
    expect(lines.some((l) => l === " a")).toBe(true);
    expect(lines.some((l) => l === " b")).toBe(true);
    // No remove lines in a pure addition
    expect(lines.some((l) => l === "-c")).toBe(false);
    expect(lines.some((l) => l === "-b")).toBe(false);
  });

  it("includes - lines for a removed line", () => {
    const out = diffLinesToUnified("a\nb\nc", "a\nb");
    const lines = out.split("\n");
    expect(lines.some((l) => l === "-c")).toBe(true);
    expect(lines.some((l) => l === "+c")).toBe(false);
  });

  it("includes both - and + for a modified line", () => {
    const out = diffLinesToUnified("a\nb\nc", "a\nx\nc");
    const lines = out.split("\n");
    expect(lines.some((l) => l === "-b")).toBe(true);
    expect(lines.some((l) => l === "+x")).toBe(true);
  });

  it("emits '\\ No newline at end of file' marker when proposed has no trailing newline on the last added line", () => {
    // original empty, proposed single line without trailing newline
    const out = createUnifiedDiff("", "solo");
    expect(out).toContain("\\ No newline at end of file");
    expect(out).toContain("+solo");
  });

  it("does not emit no-newline marker when both sides end with newline", () => {
    const out = createUnifiedDiff("a\n", "a\nb\n");
    expect(out).not.toContain("\\ No newline at end of file");
    expect(out).toContain("+b");
  });

  it("emits an old-side no-newline marker when the old final context line gets following new lines", () => {
    const out = createUnifiedDiff("a", "a\nb\n", "f.txt");
    expect(out).toBe(
      [
        "--- a/f.txt",
        "+++ b/f.txt",
        "@@ -1 +1,2 @@",
        "-a",
        "\\ No newline at end of file",
        "+a",
        "+b",
        "",
      ].join("\n")
    );
  });

  it("emits a diff when only the original is missing the final newline", () => {
    const out = createUnifiedDiff("a\nb", "a\nb\n", "f.txt");
    expect(out).toContain("@@ -1,2 +1,2 @@");
    expect(out).toContain("-b\n\\ No newline at end of file\n+b");
  });

  it("emits a diff when only the proposed file is missing the final newline", () => {
    const out = createUnifiedDiff("a\nb\n", "a\nb", "f.txt");
    expect(out).toContain("@@ -1,2 +1,2 @@");
    expect(out).toContain("-b\n+b\n\\ No newline at end of file");
  });

  it("emits a final-line remove/add pair when only its trailing newline status changes in a mixed diff", () => {
    const out = createUnifiedDiff("x\nlast\n", "y\nlast", "f.txt");
    const lines = out.split("\n");
    const removedLast = lines.indexOf("-last");
    const addedLast = lines.indexOf("+last");
    const marker = lines.indexOf("\\ No newline at end of file");

    expect(out).toContain("@@ -1,2 +1,2 @@");
    expect(removedLast).toBeGreaterThan(-1);
    expect(addedLast).toBe(removedLast + 1);
    expect(marker).toBe(addedLast + 1);
  });

  it("starts old range at 1 for a change in the first line", () => {
    const out = createUnifiedDiff("hello", "world", "f.txt");
    const hunkLine = out.split("\n").find((l) => l.startsWith("@@")) ?? "";
    // Old file had 1 line starting at line 1, new file has 1 line starting at line 1
    expect(hunkLine).toBe("@@ -1 +1 @@");
  });

  it("returns empty string for identical 2,000-line files", () => {
    const text = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    expect(createUnifiedDiff(text, text, "big.txt")).toBe("");
  });

  it("emits a single minimal hunk with accurate line numbers for a 1-line edit in a 2,000-line file", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);
    const propLines = [...origLines];
    propLines[999] = "line 1000 modified";

    const out = createUnifiedDiff(
      origLines.join("\n") + "\n",
      propLines.join("\n") + "\n",
      "big.txt"
    );

    expect(out).toBe(
      [
        "--- a/big.txt",
        "+++ b/big.txt",
        "@@ -997,7 +997,7 @@",
        " line 997",
        " line 998",
        " line 999",
        "-line 1000",
        "+line 1000 modified",
        " line 1001",
        " line 1002",
        " line 1003",
        "",
      ].join("\n")
    );
  });

  it("emits accurate hunk ranges for first-line and last-line edits in a 2,000-line file", () => {
    const origLines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`);

    const firstChanged = [...origLines];
    firstChanged[0] = "line 1 modified";
    const firstDiff = createUnifiedDiff(
      origLines.join("\n") + "\n",
      firstChanged.join("\n") + "\n",
      "big.txt"
    );
    expect(firstDiff).toBe(
      [
        "--- a/big.txt",
        "+++ b/big.txt",
        "@@ -1,4 +1,4 @@",
        "-line 1",
        "+line 1 modified",
        " line 2",
        " line 3",
        " line 4",
        "",
      ].join("\n")
    );

    const lastChanged = [...origLines];
    lastChanged[1999] = "line 2000 modified";
    const lastDiff = createUnifiedDiff(
      origLines.join("\n") + "\n",
      lastChanged.join("\n") + "\n",
      "big.txt"
    );
    expect(lastDiff).toBe(
      [
        "--- a/big.txt",
        "+++ b/big.txt",
        "@@ -1997,4 +1997,4 @@",
        " line 1997",
        " line 1998",
        " line 1999",
        "-line 2000",
        "+line 2000 modified",
        "",
      ].join("\n")
    );
  });

  it("does not prefix-match a no-trailing-newline final line against a newline-terminated repeated line", () => {
    const out = createUnifiedDiff("foo", "foo\nfoo", "test.txt");
    expect(out).toBe(
      [
        "--- a/test.txt",
        "+++ b/test.txt",
        "@@ -1 +1,2 @@",
        "+foo",
        " foo",
        "\\ No newline at end of file",
        "",
      ].join("\n")
    );
    expect(out).not.toContain("-foo");
  });
});

function diffLinesToUnified(original: string, proposed: string): string {
  return createUnifiedDiff(original, proposed, "f.txt");
}

describe("applySelectedHunks", () => {
  it.each([
    ["", "new"], ["old\n", ""], ["a\nb", "a\nb\n"], ["a\nb\n", "a\nb"],
    ["a", "a\nb\n"], ["a\nb\n", "a"], ["\uFEFFa\r\nb\r\n", "\uFEFFA\r\nb\r\n"],
    ["a\r\nb", "a\r\nB"], ["x\nlast\n", "y\nlast"],
  ])("round-trips %j to %j", (before, after) => {
    const diff = createUnifiedDiff(before, after);
    expect(applySelectedHunks(before, diff, [0])).toBe(after);
    expect(applySelectedHunks(before, diff, [])).toBe(before);
  });

  it("uses original offsets even when an earlier insertion is skipped", () => {
    const before = "\uFEFF" + Array.from({ length: 20 }, (_, i) => String(i)).join("\r\n");
    const after = before.replace("0", "a\r\n0").replace("19", "last");
    const diff = createUnifiedDiff(before, after);
    expect(applySelectedHunks(before, diff, [1])).toBe(before.replace("19", "last"));
    expect(applySelectedHunks(before, diff, [0, 1])).toBe(after);
  });

  it("rejects invalid indices, content, counts, markers and ranges", () => {
    const diff = createUnifiedDiff("a\nb\n", "z\nb\n");
    for (const indices of [[-1], [1], [0.1], [0, 0]])
      expect(() => applySelectedHunks("a\nb\n", diff, indices)).toThrow(/index/);
    expect(() => applySelectedHunks("a\nc\n", diff, [0])).toThrow(/context/);
    for (const bad of ["bad", diff.replace("+1,2", "+1,3"), diff.replace("-1,2", "-2,2"),
      diff.replace("+z", "+z\n\\ No newline at end of file")])
      expect(() => applySelectedHunks("a\nb\n", bad, [0])).toThrow();
  });
});
