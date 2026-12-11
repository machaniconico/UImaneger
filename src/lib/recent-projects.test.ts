// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadRecentProjects,
  RECENT_PROJECTS_KEY,
  RECENT_PROJECTS_MAX,
  removeRecentProject,
  saveRecentProject,
} from "./recent-projects";

const project = (path: string, runCommand = "") => ({ path, framework: "Vite", runCommand });

describe("recent-projects", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it("保存した内容を読み込める", () => {
    saveRecentProject(project("/a", "npm run dev"), new Date("2026-12-01T00:00:00Z"));

    expect(loadRecentProjects()).toEqual([
      {
        path: "/a",
        framework: "Vite",
        runCommand: "npm run dev",
        lastOpenedAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
  });

  it("同じパスは重複させず、内容を更新して先頭へ移す", () => {
    saveRecentProject(project("/a"));
    saveRecentProject(project("/b"));
    const list = saveRecentProject(project("/a", "pnpm dev"));

    expect(list.map((p) => p.path)).toEqual(["/a", "/b"]);
    expect(loadRecentProjects()[0].runCommand).toBe("pnpm dev");
  });

  it(`最大 ${RECENT_PROJECTS_MAX} 件で古いものから捨てる`, () => {
    for (let i = 0; i < RECENT_PROJECTS_MAX + 3; i++) saveRecentProject(project(`/p${i}`));

    const list = loadRecentProjects();
    expect(list).toHaveLength(RECENT_PROJECTS_MAX);
    expect(list[0].path).toBe(`/p${RECENT_PROJECTS_MAX + 2}`);
    expect(list.at(-1)?.path).toBe("/p3");
  });

  it("指定した 1 件だけ削除する", () => {
    saveRecentProject(project("/a"));
    saveRecentProject(project("/b"));

    expect(removeRecentProject("/a").map((p) => p.path)).toEqual(["/b"]);
    expect(loadRecentProjects().map((p) => p.path)).toEqual(["/b"]);
  });

  it("空のパスは保存しない", () => {
    expect(saveRecentProject(project("  "))).toEqual([]);
  });

  it.each(["{壊れた", "null", "{}", '"text"', "42"])("壊れた保存値 %j は空扱い", (raw) => {
    localStorage.setItem(RECENT_PROJECTS_KEY, raw);
    expect(loadRecentProjects()).toEqual([]);
  });

  it("形式の違う項目と重複は読み飛ばす", () => {
    const valid = { ...project("/ok"), lastOpenedAt: "2026-12-01T00:00:00.000Z" };
    localStorage.setItem(
      RECENT_PROJECTS_KEY,
      JSON.stringify([null, 1, { path: 1 }, { path: "" }, valid, valid])
    );
    expect(loadRecentProjects()).toEqual([valid]);
  });

  it("localStorage が例外を投げても落ちない", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    expect(loadRecentProjects()).toEqual([]);
    expect(saveRecentProject(project("/a")).map((p) => p.path)).toEqual(["/a"]);
    expect(removeRecentProject("/a")).toEqual([]);
  });

  const repoUrls = [
    "https://example.test/demo.git",
    "http://example.test/demo.git",
    "ssh://git@example.test/demo.git",
    "git://example.test/demo.git",
    "git@example.test:owner/demo.git",
    "  https://example.test/demo.git",
    "HTTPS://example.test/demo.git",
  ];

  it.each(repoUrls)("リポジトリ URL の path %j は読み込まない", (url) => {
    const entry = (path: string) => ({ ...project(path), lastOpenedAt: "2026-12-01T00:00:00.000Z" });
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify([entry(url), entry("/ok")]));

    expect(loadRecentProjects().map((p) => p.path)).toEqual(["/ok"]);
  });

  it.each(repoUrls)("リポジトリ URL の path %j は保存しない", (url) => {
    saveRecentProject(project("/ok"));

    expect(saveRecentProject(project(url)).map((p) => p.path)).toEqual(["/ok"]);
    expect(localStorage.getItem(RECENT_PROJECTS_KEY)).not.toContain("example.test");
  });

  const schemed = ["file:///tmp/demo", "javascript:alert(1)", "mailto:a@b"];
  const entry = (path: string) => ({ ...project(path), lastOpenedAt: "2026-12-01T00:00:00.000Z" });

  it.each(schemed)("スキーム付きの path %j は読み込まない", (path) => {
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify([entry(path), entry("/ok")]));
    expect(loadRecentProjects().map((p) => p.path)).toEqual(["/ok"]);
  });

  it.each(schemed)("スキーム付きの path %j は保存しない", (path) => {
    saveRecentProject(project("/ok"));
    expect(saveRecentProject(project(path)).map((p) => p.path)).toEqual(["/ok"]);
    expect(localStorage.getItem(RECENT_PROJECTS_KEY)).not.toContain(path);
  });

  it.each(["C:\\work\\app", "C:/work/app", "/tmp/demo"])("ローカルパス %j は保存も読み込みもできる", (path) => {
    saveRecentProject(project(path));
    expect(loadRecentProjects().map((p) => p.path)).toEqual([path]);
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify([entry(path)]));
    expect(loadRecentProjects().map((p) => p.path)).toEqual([path]);
  });

  const nonAbsolute = [".", "./app", "relative/path", "//example.com/a"];

  it.each(nonAbsolute)("絶対パスでない path %j は読み込まない", (path) => {
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify([entry(path), entry("/ok")]));
    expect(loadRecentProjects().map((p) => p.path)).toEqual(["/ok"]);
  });

  it.each(nonAbsolute)("絶対パスでない path %j は保存しない", (path) => {
    saveRecentProject(project("/ok"));
    expect(saveRecentProject(project(path)).map((p) => p.path)).toEqual(["/ok"]);
    expect(JSON.parse(localStorage.getItem(RECENT_PROJECTS_KEY) ?? "[]")).toHaveLength(1);
  });

  it.each(["/home/x", "C:\\x", "C:/x", "\\\\server\\share"])("絶対パス %j は保存も読み込みもできる", (path) => {
    saveRecentProject(project(path));
    expect(loadRecentProjects().map((p) => p.path)).toEqual([path]);
    localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify([entry(path)]));
    expect(loadRecentProjects().map((p) => p.path)).toEqual([path]);
  });
});
