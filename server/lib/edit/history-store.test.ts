import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { appendHistory, readHistory } from "./history-store.ts";

let dir: string, root: string, file: string;
const entry = { id: "one", relFile: "a.ts", appliedAt: new Date().toISOString(), kind: "apply" as const };
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "history-")));
  root = join(dir, "project");
  mkdirSync(root);
  file = join(dir, "config", "history.json");
  vi.stubEnv("UIM_HISTORY_PATH", file);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
it("stores private metadata only and caps diff at UTF-8 boundaries", () => {
  const item = { ...entry, images: ["SECRET"], diff: "あ".repeat(6000) };
  appendHistory(root, item);
  expect(readHistory(root + "/.")[0]).toEqual({ ...entry, diff: "あ".repeat(5461) });
  expect(readFileSync(file, "utf8")).not.toContain("SECRET");
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  writeFileSync(file, "{");
  expect(readHistory(root)).toEqual([]);
});
it.each(["{", "null", '{"version":1,"projects":[{"root":"x","entries":[null]}]}'])(
  "recovers on append after corrupt history: %s", raw => {
    mkdirSync(join(dir, "config"));
    writeFileSync(file, raw);
    appendHistory(root, entry);
    expect(readHistory(root)).toEqual([entry]);
    const next = { ...entry, id: "two" };
    appendHistory(root, next);
    expect(readHistory(root)).toEqual([next, entry]);
  }
);
it("rotates entries and projects by most recent write", () => {
  for (let i=0;i<=100;i++) appendHistory(root, { ...entry, id: String(i) });
  expect(readHistory(root)).toHaveLength(100);
  expect(readHistory(root).at(-1)?.id).toBe("1");
  for (let i=1;i<=20;i++) appendHistory(root+i, entry);
  expect(readHistory(root)).toEqual([]);
  expect(readHistory(root+1)).toEqual([entry]);
});
it("rejects symlink parents, symlink files and project-local storage", () => {
  const target = join(dir, "target");
  mkdirSync(target);
  symlinkSync(target, join(dir, "config"), "dir");
  appendHistory(root, entry);
  expect(existsSync(file)).toBe(false);
  const link = join(dir, "link");
  writeFileSync(file, "unchanged");
  symlinkSync(file, link);
  vi.stubEnv("UIM_HISTORY_PATH", link);
  appendHistory(root, entry);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(file,"utf8")).toBe("unchanged");
  vi.stubEnv("UIM_HISTORY_PATH", join(root,"history.json"));
  appendHistory(root, entry);
  expect(existsSync(join(root,"history.json"))).toBe(false);
});
