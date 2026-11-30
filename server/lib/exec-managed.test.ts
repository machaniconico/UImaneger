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
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen >= 0) {
        const state = stat.slice(closeParen + 2, closeParen + 3);
        if (state === "Z" || state === "X") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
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

  it("マルチバイト出力が maxBuffer(バイト) を超えたら即終了し蓄積を止める", async () => {
    // 「あ」1000文字 = 3000 バイト > maxBuffer: 1024（文字数判定だと通ってしまう）
    await expect(
      execManaged(
        process.execPath,
        ["-e", "process.stdout.write('あ'.repeat(1000))"],
        { timeout: 5000, maxBuffer: 1024 }
      )
    ).rejects.toThrow(/上限/);

    // 超過後も出力し続けるプロセスを即座に終了し、stdout を上限以上蓄積しない
    let caught: (Error & { stdout?: string }) | undefined;
    try {
      await execManaged(
        process.execPath,
        [
          "-e",
          "const chunk = 'あ'.repeat(500); setInterval(() => process.stdout.write(chunk), 5);",
        ],
        { timeout: 5000, maxBuffer: 1024 }
      );
    } catch (e) {
      caught = e as Error & { stdout?: string };
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toMatch(/上限/);
    expect(Buffer.byteLength(caught!.stdout ?? "", "utf8")).toBeLessThanOrEqual(
      1024
    );
  }, 15_000);

  it("別プロセスグループへ逃げた孫がパイプを継承していてもタイムアウトでハングせず短時間で reject する", async () => {
    const start = Date.now();
    // 親 node は別 PG(detached: true) で stdout/stderr を継承して 800ms 寝る孫を起動して即終了
    const script = `
      const { spawn } = require("node:child_process");
      const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 800)"], {
        detached: true,
        stdio: ["ignore", 1, 2],
      });
      c.unref();
    `;
    await expect(
      execManaged(process.execPath, ["-e", script], { timeout: 100 })
    ).rejects.toThrow(/タイムアウト/);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(650);
  }, 10_000);

  it("親シェルが先に exit しても同グループのバックグラウンド子を killAllChildrenSync で即終了できる", async () => {
    const start = Date.now();
    const p = execManaged("sh", ["-c", "sleep 0.8 &"], { timeout: 10_000 });
    p.catch(() => {});
    // sh 自体は即 exit するが、同グループの sleep 0.8 がパイプを保持して残っている
    await sleep(100);
    killAllChildrenSync();
    await p.catch(() => {});
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(600);
  }, 10_000);
});
