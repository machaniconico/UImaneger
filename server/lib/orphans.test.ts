import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
const SERVER_ID: ProcessIdentity = { startTime: "10", cmdline: "node server/index.ts" };
const BOOT_ID = "test-boot-1";
function fakeDeps(live: Record<number, ProcessIdentity | null>) {
  const killed: number[] = [];
  const warnings: string[] = [];
  return {
    killed,
    warnings,
    deps: {
      dir,
      selfPid: 1,
      readBootId: () => BOOT_ID,
      hasGroupDescendants: () => false,
      readIdentity: (pid: number) => live[pid] ?? null,
      kill: (pid: number) => void killed.push(pid),
      warn: (m: string) => void warnings.push(m),
    },
  };
}
const records = () => readdirSync(dir).filter((f) => f.startsWith("uim-child-"));

describe("Windows での no-op 挙動 (項目1)", () => {
  it("win32 では記録も掃除も行わない", () => {
    const killed: number[] = [];
    recordChild(500, {
      dir,
      selfPid: 400,
      platform: "win32",
      readIdentity: () => ID,
    });
    expect(records()).toEqual([]);
    const r = reapOrphanedChildren({
      dir,
      selfPid: 1,
      platform: "win32",
      readIdentity: () => ID,
      kill: (pid) => void killed.push(pid),
    });
    expect(r.killed).toEqual([]);
    expect(killed).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("孤児 dev server の掃除", () => {
  it("記録どおりのプロセスなら kill して記録を消す", () => {
    const f = fakeDeps({ 500: ID });
    recordChild(500, {
      ...f.deps,
      selfPid: 400,
      readIdentity: (p) => (p === 500 ? ID : p === 400 ? SERVER_ID : null),
    });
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

  it("exec で cmdline/exe が変わっても startTime と pgid が一致すれば回収する", () => {
    const f = fakeDeps({ 500: { startTime: ID.startTime, cmdline: "/usr/bin/node app.js", exe: "/usr/bin/node", pgid: 500 } });
    recordChild(500, {
      ...f.deps,
      selfPid: 400,
      readIdentity: (p) =>
        p === 500 ? { ...ID, exe: "/bin/sh", pgid: 500 } : p === 400 ? SERVER_ID : null,
    });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([500]);
    expect(f.warnings).toEqual([]);
  });

  it("記録時に識別情報が取れなかった PID は kill せず警告する", () => {
    const f = fakeDeps({ 500: ID });
    recordChild(500, {
      ...f.deps,
      selfPid: 400,
      readIdentity: (p) => (p === 400 ? SERVER_ID : null),
    });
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
    writeFileSync(join(dir, "uim-child-1-2.json"), "{not json", { mode: 0o600 });
    const f = fakeDeps({});
    reapOrphanedChildren(f.deps);
    expect(records()).toHaveLength(0);
  });

  it("記録先に既存 symlink があってもリンク先を書き換えない (項目1)", () => {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep-me", { mode: 0o600 });
    symlinkSync(victim, join(dir, "uim-child-400-500.json"));
    recordChild(500, { dir, selfPid: 400, readIdentity: () => ID });
    expect(readFileSync(victim, "utf8")).toBe("keep-me");
  });

  it("グループ/他者権限のあるディレクトリには記録しない (項目1)", () => {
    const looseDir = join(dir, "loose");
    mkdirSync(looseDir, { mode: 0o755 });
    chmodSync(looseDir, 0o755);
    recordChild(500, { dir: looseDir, selfPid: 400, readIdentity: () => ID });
    expect(readdirSync(looseDir)).toEqual([]);
  });

  it("他者書き込み可の記録ファイルは kill しない (項目2)", () => {
    const file = join(dir, "uim-child-400-500.json");
    writeFileSync(
      file,
      JSON.stringify({ pid: 500, pgid: 500, serverPid: 400, serverStart: "10", bootId: BOOT_ID, child: ID }),
      { mode: 0o600 }
    );
    chmodSync(file, 0o666);
    const f = fakeDeps({ 500: ID });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
  });

  it("pgid が pid と異なる記録は kill しない (項目2)", () => {
    const file = join(dir, "uim-child-400-500.json");
    writeFileSync(
      file,
      JSON.stringify({ pid: 500, pgid: 999, serverPid: 400, serverStart: "10", bootId: BOOT_ID, child: ID }),
      { mode: 0o600 }
    );
    const f = fakeDeps({ 500: ID });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
  });

  it("serverStart が null の記録は親終了を確認できないため kill せず保留する (項目3)", () => {
    const file = join(dir, "uim-child-400-500.json");
    writeFileSync(
      file,
      JSON.stringify({ pid: 500, pgid: 500, serverPid: 400, serverStart: null, bootId: BOOT_ID, child: ID }),
      { mode: 0o600 }
    );
    const f = fakeDeps({ 500: ID });
    reapOrphanedChildren(f.deps);
    expect(f.killed).toEqual([]);
    expect(records()).toHaveLength(1);
  });

  it("親の情報が一時的に取れない場合も kill せず保留する (項目3)", () => {
    const file = join(dir, "uim-child-400-500.json");
    writeFileSync(
      file,
      JSON.stringify({ pid: 500, pgid: 500, serverPid: 400, serverStart: "10", bootId: BOOT_ID, child: ID }),
      { mode: 0o600 }
    );
    const killed: number[] = [];
    reapOrphanedChildren({
      dir,
      selfPid: 1,
      readBootId: () => BOOT_ID,
      probeProcess: (p) =>
        p === 400 ? { status: "unknown" } : p === 500 ? { status: "alive", identity: ID } : { status: "dead" },
      kill: (pid) => void killed.push(pid),
      warn: () => {},
    });
    expect(killed).toEqual([]);
    expect(records()).toHaveLength(1);
  });

  it("グループ kill が失敗しても PID 単体への再試行をしない (項目4)", () => {
    const file = join(dir, "uim-child-400-500.json");
    writeFileSync(
      file,
      JSON.stringify({ pid: 500, pgid: 500, serverPid: 400, serverStart: "10", bootId: BOOT_ID, child: ID }),
      { mode: 0o600 }
    );
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    const warnings: string[] = [];
    try {
      const r = reapOrphanedChildren({
        dir,
        selfPid: 1,
        readBootId: () => BOOT_ID,
        readIdentity: (p) => (p === 500 ? ID : null),
        warn: (m) => void warnings.push(m),
      });
      expect(r.killed).toEqual([]);
      expect(killSpy).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(-500, "SIGKILL");
      expect(warnings.length).toBeGreaterThan(0);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("kill 直前の再確認で識別情報が変わっていれば kill しない (項目4)", () => {
    const file = join(dir, "uim-child-400-500.json");
    writeFileSync(
      file,
      JSON.stringify({ pid: 500, pgid: 500, serverPid: 400, serverStart: "10", bootId: BOOT_ID, child: ID }),
      { mode: 0o600 }
    );
    let childCalls = 0;
    const killed: number[] = [];
    const warnings: string[] = [];
    reapOrphanedChildren({
      dir,
      selfPid: 1,
      readBootId: () => BOOT_ID,
      readIdentity: (p) => {
        if (p !== 500) return null;
        childCalls += 1;
        return childCalls === 1 ? ID : { ...ID, startTime: "999" };
      },
      kill: (pid) => void killed.push(pid),
      warn: (m) => void warnings.push(m),
    });
    expect(killed).toEqual([]);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("bootId が異なるまたは欠落している記録は PID を調べず kill せず削除だけ行う (bootId検証)", () => {
    writeFileSync(
      join(dir, "uim-child-400-500.json"),
      JSON.stringify({
        pid: 500,
        pgid: 500,
        serverPid: 400,
        serverStart: "10",
        bootId: "old-boot",
        child: ID,
      }),
      { mode: 0o600 }
    );
    writeFileSync(
      join(dir, "uim-child-400-501.json"),
      JSON.stringify({
        pid: 501,
        pgid: 501,
        serverPid: 400,
        serverStart: "10",
        child: ID,
      }),
      { mode: 0o600 }
    );
    const probed: number[] = [];
    const killed: number[] = [];
    reapOrphanedChildren({
      dir,
      selfPid: 1,
      readBootId: () => "current-boot",
      readIdentity: (p) => {
        probed.push(p);
        return p === 500 || p === 501 ? ID : null;
      },
      kill: (pid) => void killed.push(pid),
      warn: () => {},
    });
    expect(killed).toEqual([]);
    expect(probed).toEqual([]);
    expect(records()).toEqual([]);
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
    const parent = spawnSleeper();
    const p = spawnSleeper();
    const parentPid = parent.pid as number;
    const pid = p.pid as number;
    try {
      // 親が生きている間に記録する
      const base = { dir, selfPid: parentPid };
      recordChild(pid, base);
      const file = join(dir, records()[0]);
      const rec = JSON.parse(readFileSync(file, "utf8"));
      expect(rec.serverStart).toBeTruthy();
      expect(rec.child.startTime).toBeTruthy();

      // 親が生存中なら第 2 サーバが掃除しても kill しない (項目3)
      reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
      expect(alive(pid)).toBe(true);

      // 親を SIGKILL で終了させる
      process.kill(-parentPid, "SIGKILL");
      await new Promise((r) => parent.on("exit", r));

      // 識別情報を改ざんした記録では kill しない
      writeFileSync(file, JSON.stringify({ ...rec, child: { ...rec.child, startTime: "1" } }), {
        mode: 0o600,
      });
      reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
      expect(alive(pid)).toBe(true);

      // 正しい記録では kill する
      writeFileSync(file, JSON.stringify(rec), { mode: 0o600 });
      reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
      await new Promise((r) => setTimeout(r, 300));
      expect(readProcessIdentity(pid)).toBeNull();
    } finally {
      for (const target of [parentPid, pid]) {
        try {
          process.kill(-target, "SIGKILL");
        } catch {
          // 既に終了
        }
      }
    }
    expect(existsSync(dir)).toBe(true);
  });

  it("2 つの server が同時に起動していても互いの子を kill しない (項目3)", async () => {
    const server1 = spawnSleeper();
    const server2 = spawnSleeper();
    const child1 = spawnSleeper();
    const child2 = spawnSleeper();
    const pids = [server1.pid!, server2.pid!, child1.pid!, child2.pid!];
    try {
      recordChild(child1.pid!, { dir, selfPid: server1.pid! });
      recordChild(child2.pid!, { dir, selfPid: server2.pid! });

      reapOrphanedChildren({ dir, selfPid: server2.pid!, warn: () => {} });
      reapOrphanedChildren({ dir, selfPid: server1.pid!, warn: () => {} });

      expect(alive(child1.pid!)).toBe(true);
      expect(alive(child2.pid!)).toBe(true);
      expect(records()).toHaveLength(2);
    } finally {
      for (const target of pids) {
        try {
          process.kill(-target, "SIGKILL");
        } catch {
          // 既に終了
        }
      }
    }
  });

  it("起動後に process.title を書き換える子プロセスでも孤児として回収できる (項目4)", async () => {
    const parent = spawnSleeper();
    // 起動後に process.title を書き換えて待機する子プロセス(npm 相当)
    const child = spawn(
      process.execPath,
      [
        "-e",
        'console.log("READY"); setTimeout(() => { process.title = "rewritten-npm-title"; console.log("RENAMED"); }, 50); setInterval(() => {}, 1000);',
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] }
    );
    child.unref();
    const parentPid = parent.pid!;
    const childPid = child.pid!;
    try {
      let stdout = "";
      await new Promise<void>((res) => {
        child.stdout!.on("data", (d) => {
          stdout += d.toString();
          if (stdout.includes("READY")) res();
        });
      });
      // title 書き換え前に記録
      recordChild(childPid, { dir, selfPid: parentPid });

      // title 書き換え完了を待つ
      if (!stdout.includes("RENAMED")) {
        await new Promise<void>((res) => {
          child.stdout!.on("data", (d) => {
            stdout += d.toString();
            if (stdout.includes("RENAMED")) res();
          });
        });
      }

      // 親を SIGKILL で終了させる
      process.kill(-parentPid, "SIGKILL");
      await new Promise((r) => parent.on("exit", r));

      const r = reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
      expect(r.killed).toEqual([childPid]);
      await new Promise((r) => setTimeout(r, 300));
      expect(readProcessIdentity(childPid)).toBeNull();
    } finally {
      for (const target of [parentPid, childPid]) {
        try {
          process.kill(-target, "SIGKILL");
        } catch {
          // 既に終了
        }
      }
    }
  });

  it("ランチャーが exec で別バイナリへ置換しても孤児として回収できる", async () => {
    const parent = spawnSleeper();
    // sh で READY を出した後、exec で node に置換する(pid/pgid/startTime 不変、exe/cmdline ともに変化)
    const child = spawn(
      "sh",
      [
        "-c",
        `echo READY; sleep 0.1; exec ${JSON.stringify(process.execPath)} -e 'console.log("EXECED"); setInterval(() => {}, 1000);'`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] }
    );
    child.unref();
    const parentPid = parent.pid!;
    const childPid = child.pid!;
    try {
      let stdout = "";
      await new Promise<void>((res) => {
        child.stdout!.on("data", (d) => {
          stdout += d.toString();
          if (stdout.includes("READY")) res();
        });
      });
      // sh 実行中(exec 前)に記録
      recordChild(childPid, { dir, selfPid: parentPid });

      // exec による node への置換完了を待つ
      if (!stdout.includes("EXECED")) {
        await new Promise<void>((res) => {
          child.stdout!.on("data", (d) => {
            stdout += d.toString();
            if (stdout.includes("EXECED")) res();
          });
        });
      }

      // 親を SIGKILL で終了させる
      process.kill(-parentPid, "SIGKILL");
      await new Promise((r) => parent.on("exit", r));

      const r = reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
      expect(r.killed).toEqual([childPid]);
      await new Promise((r) => setTimeout(r, 300));
      expect(readProcessIdentity(childPid)).toBeNull();
    } finally {
      for (const target of [parentPid, childPid]) {
        try {
          process.kill(-target, "SIGKILL");
        } catch {
          // 既に終了
        }
      }
    }
  });

  it.skipIf(process.platform !== "linux")(
    "ランチャー(グループ先頭)が先に終了しても同一グループに残った子孫を回収する",
    async () => {
      const parent = spawnSleeper();
      // detached な sh が sleep 60 を同一プロセスグループでバックグラウンド起動し、sh 自身は READY 後に終了する
      const launcher = spawn(
        "sh",
        ["-c", "sleep 60 </dev/null >/dev/null 2>&1 & echo GRANDCHILD:$!; sleep 0.2"],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] }
      );
      launcher.unref();
      const parentPid = parent.pid!;
      const launcherPid = launcher.pid!;
      let grandchildPid = 0;
      try {
        let stdout = "";
        await new Promise<void>((res) => {
          launcher.stdout!.on("data", (d) => {
            stdout += d.toString();
            const m = stdout.match(/GRANDCHILD:(\d+)/);
            if (m) {
              grandchildPid = Number(m[1]);
              res();
            }
          });
        });
        // ランチャー生存中に記録
        recordChild(launcherPid, { dir, selfPid: parentPid });

        // ランチャー(グループ先頭)の終了を待つ
        await new Promise((r) => launcher.on("exit", r));
        expect(readProcessIdentity(launcherPid)).toBeNull();
        expect(alive(grandchildPid)).toBe(true);

        // 親を SIGKILL で終了させる
        process.kill(-parentPid, "SIGKILL");
        await new Promise((r) => parent.on("exit", r));

        // 記録の child.startTime より前に起動したプロセス(無関係)とみなされる場合は kill しない
        const recFile = join(dir, records()[0]);
        const origRec = JSON.parse(readFileSync(recFile, "utf8"));
        writeFileSync(
          recFile,
          JSON.stringify({ ...origRec, child: { ...origRec.child, startTime: "999999999999999" } }),
          { mode: 0o600 }
        );
        const skipped = reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
        expect(skipped.killed).toEqual([]);
        expect(alive(grandchildPid)).toBe(true);

        // 正しい記録を戻せば、ランチャー不在でも同一グループの検証済み子孫を回収する
        writeFileSync(recFile, JSON.stringify(origRec), { mode: 0o600 });
        const r = reapOrphanedChildren({ dir, selfPid: process.pid, warn: () => {} });
        expect(r.killed).toEqual([launcherPid]);
        await new Promise((r) => setTimeout(r, 300));
        expect(readProcessIdentity(grandchildPid)).toBeNull();
      } finally {
        for (const target of [parentPid, launcherPid, grandchildPid]) {
          if (!target) continue;
          try {
            process.kill(-target, "SIGKILL");
          } catch {
            try {
              process.kill(target, "SIGKILL");
            } catch {
              // 既に終了
            }
          }
        }
      }
    }
  );
});
