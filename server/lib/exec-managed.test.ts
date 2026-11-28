// @vitest-environment node
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execManaged, killAllChildrenSync } from "./runner.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === "win32")("execManaged", () => {
  it("タイムアウトで孫プロセスまで kill する", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uim-em-"));
    const pidFile = join(dir, "pid");
    try {
      await expect(
        execManaged("sh", ["-c", `sleep 60 & echo $! > '${pidFile}'; wait`], { timeout: 300 })
      ).rejects.toThrow();
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await sleep(200);
      expect(alive(pid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("killAllChildrenSync の対象に載る", async () => {
    const dir = mkdtempSync(join(tmpdir(), "uim-em-"));
    const pidFile = join(dir, "pid");
    try {
      const p = execManaged("sh", ["-c", `sleep 60 & echo $! > '${pidFile}'; wait`], { timeout: 20_000 });
      p.catch(() => {});
      await sleep(400);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(alive(pid)).toBe(true);
      killAllChildrenSync();
      await sleep(300);
      expect(alive(pid)).toBe(false);
      await p.catch(() => {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("成功時は stdout を返し、失敗時は stderr を持つエラーを投げる", async () => {
    const ok = await execManaged("sh", ["-c", "echo hi"], { timeout: 5000 });
    expect(ok.stdout.trim()).toBe("hi");
    await expect(
      execManaged("sh", ["-c", "echo boom >&2; exit 3"], { timeout: 5000 })
    ).rejects.toMatchObject({ stderr: expect.stringContaining("boom") });
  });
});
