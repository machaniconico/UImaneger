import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recordChild,
  removeChildRecord,
  reapOrphanedChildren,
  readProcessIdentity,
  type ProcessIdentity,
} from "./orphans.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "uim-orphans-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ID: ProcessIdentity = { startTime: "100", cmdline: "node vite --port 3000" };
function fakeDeps(live: Record<number, ProcessIdentity | null>) {
  const killed: number[] = [];
  const warnings: string[] = [];
  return {
    killed,
    warnings,
    deps: {
      dir,
      selfPid: 1,
      readIdentity: (pid: number) => live[pid] ?? null,
      kill: (pid: number) => void killed.push(pid),
      warn: (m: string) => void warnings.push(m),
    },
  };
}
const records = () => readdirSync(dir).filter((f) => f.startsWith("uim-child-"));

describe("孤児 dev server の掃除", () => {
  it("記録どおりのプロセスなら kill して記録を消す", () => {
    const f = fakeDeps({ 500: ID });
    recordChild(500, { ...f.deps, selfPid: 400, readIdentity: (p) => (p === 500 ? ID : null) });
    expect(records()).toHaveLength(1);
    const r = reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([500]);
    expect(r.killed).toEqual([500]);
    expect(records()).toHaveLength(0);
  });

  it("識別情報(開始時刻)が一致しない PID は kill せず警告する", () => {
    const f = fakeDeps({ 500: { ...ID, startTime: "999" } });
    recordChild(500, { ...f.deps, selfPid: 400, readIdentity: () => ID });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
    expect(f.warnings.join("\n")).toMatch(/500/);
    expect(records()).toHaveLength(0);
  });

  it("コマンドラインが一致しない PID は kill しない", () => {
    const f = fakeDeps({ 500: { ...ID, cmdline: "/usr/bin/other" } });
    recordChild(500, { ...f.deps, selfPid: 400, readIdentity: () => ID });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
    expect(f.warnings).toHaveLength(1);
  });

  it("記録時に識別情報が取れなかった PID は kill せず警告する", () => {
    const f = fakeDeps({ 500: ID });
    recordChild(500, { ...f.deps, selfPid: 400, readIdentity: () => null });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
    expect(f.warnings).toHaveLength(1);
  });

  it("既に終了していれば何もせず記録だけ消す", () => {
    const f = fakeDeps({});
    recordChild(500, { ...f.deps, selfPid: 400, readIdentity: () => ID });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
    expect(f.warnings).toEqual([]);
    expect(records()).toHaveLength(0);
  });

  it("記録した server がまだ生きていれば(別インスタンス)触らない", () => {
    const f = fakeDeps({ 500: ID, 400: { startTime: "1", cmdline: "node server" } });
    recordChild(500, {
      ...f.deps,
      selfPid: 400,
      readIdentity: (p) => (p === 500 ? ID : { startTime: "1", cmdline: "node server" }),
    });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
    expect(records()).toHaveLength(1);
  });

  it("正常終了時の removeChildRecord で記録が消える", () => {
    recordChild(500, { dir, selfPid: 400, readIdentity: () => ID });
    expect(records()).toHaveLength(1);
    removeChildRecord(500, { dir, selfPid: 400 });
    expect(records()).toHaveLength(0);
  });

  it("壊れた記録ファイルは無視して消す", () => {
    writeFileSync(join(dir, "uim-child-1-2.json"), "{not json");
    const f = fakeDeps({});
    reapOrphanedChildren(f.deps);
    expect(records()).toHaveLength(0);
  });
});

describe.skipIf(process.platform === "win32")("実プロセスでの確認", () => {
  const spawnSleeper = () => {
    const p = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    p.unref();
    return p;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("識別情報を改ざんした記録では実プロセスを kill しない / 正しい記録では kill する", async () => {
    const p = spawnSleeper();
    const pid = p.pid as number;
    try {
      const dead = spawn("true");
      await new Promise((r) => dead.on("exit", r));
      const base = { dir, selfPid: dead.pid as number };
      recordChild(pid, base);
      const file = join(dir, records()[0]);
      const rec = JSON.parse(readFileSync(file, "utf8"));
      expect(rec.child.startTime).toBeTruthy();
      writeFileSync(file, JSON.stringify({ ...rec, child: { ...rec.child, startTime: "1" } }));
      reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
      expect(alive(pid)).toBe(true);

      recordChild(pid, base);
      reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
      await new Promise((r) => setTimeout(r, 300));
      expect(readProcessIdentity(pid)).toBeNull();
    } finally {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // 既に終了
      }
    }
    expect(existsSync(dir)).toBe(true);
  });
});
