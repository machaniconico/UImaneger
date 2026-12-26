import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractReleaseNotes } from "./extract-release-notes.mjs";

const changelog = [
  "# 変更履歴",
  "",
  "## [Unreleased]",
  "",
  "- 未公開の変更。",
  "",
  "## [0.1.0] - 2026-12-26  ",
  "",
  "### 追加",
  "",
  "- 初回リリース。",
  "",
  "## [0.0.1]   ",
  "",
  "- 以前の変更。",
  "",
  "[Unreleased]: https://example.com/compare",
  "[0.1.0]: https://example.com/v0.1.0",
  "",
].join("\n");

describe("extractReleaseNotes", () => {
  it("matches the exact dated release and stops at the next level-two heading", () => {
    expect(extractReleaseNotes(changelog, "v0.1.0")).toBe("### 追加\n\n- 初回リリース。");
  });

  it("accepts a tag without v and an undated heading with trailing spaces, excluding the link footer", () => {
    expect(extractReleaseNotes(changelog, "0.0.1")).toBe("- 以前の変更。");
  });

  it("ignores the Unreleased section even when named directly", () => {
    expect(extractReleaseNotes(changelog, "Unreleased")).toBeNull();
  });

  it("returns null when the requested version is missing", () => {
    expect(extractReleaseNotes(changelog, "v2.0.0")).toBeNull();
  });

  it("returns null for an empty section followed only by link references", () => {
    expect(extractReleaseNotes("## [0.1.0]\n\n[0.1.0]: https://example.com/v0.1.0\n", "v0.1.0")).toBeNull();
  });

  it("handles Windows CRLF line endings", () => {
    expect(extractReleaseNotes(changelog.replaceAll("\n", "\r\n"), "v0.1.0")).toBe("### 追加\n\n- 初回リリース。");
  });

  it("does not match version prefixes or headings with a different level", () => {
    const otherHeadings = "## [0.1.0-beta.1]\n- Beta\n## [0.1.01]\n- Other\n### [0.1.0]\n- Nested";
    expect(extractReleaseNotes(otherHeadings, "v0.1.0")).toBeNull();
    expect(extractReleaseNotes(otherHeadings, "v0.1.0-beta.1")).toBe("- Beta");
  });
});

describe("extract-release-notes CLI", () => {
  const script = fileURLToPath(new URL("./extract-release-notes.mjs", import.meta.url));

  it("writes notes to stdout or --out and distinguishes missing notes from I/O errors", () => {
    const cwd = mkdtempSync(join(tmpdir(), "uim-release-notes-"));
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });

    try {
      writeFileSync(join(cwd, "CHANGELOG.md"), changelog, "utf8");
      const notes = "### 追加\n\n- 初回リリース。\n";
      expect(run("v0.1.0")).toMatchObject({ status: 0, stdout: notes, stderr: "" });
      expect(run("v0.1.0", "--out", "notes.md")).toMatchObject({ status: 0, stdout: "", stderr: "" });
      expect(readFileSync(join(cwd, "notes.md"), "utf8")).toBe(notes);
      expect(run("v2.0.0")).toMatchObject({ status: 2, stdout: "", stderr: "" });
      expect(run("v0.1.0", "--changelog", "missing.md")).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("ENOENT") });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
