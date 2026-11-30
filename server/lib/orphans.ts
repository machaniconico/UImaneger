// SIGKILL / OOM で server が落ちると detached な dev server が孤児として残りポートを握る。
// 子を起動したら識別情報(開始時刻・コマンドライン)を所有者専用ディレクトリに記録し、
// 次回起動時に「親の終了と記録どおりのプロセスグループ先頭だと確認できた場合だけ」kill する。
// PID は再利用されるため、疑わしい・確認できない場合は絶対に kill しない。
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ProcessIdentity {
  startTime: string;
  cmdline: string;
  pgid?: number;
  exe?: string;
}

export type ProcessProbe =
  | { status: "alive"; identity: ProcessIdentity }
  | { status: "dead" }
  | { status: "unknown" };

interface OrphanRecord {
  pid: number;
  pgid: number;
  serverPid: number;
  serverStart: string | null;
  bootId?: string | null;
  child: ProcessIdentity | null;
}

export interface OrphanDeps {
  dir?: string;
  selfPid?: number;
  platform?: NodeJS.Platform;
  readBootId?: () => string | null;
  readIdentity?: (pid: number) => ProcessIdentity | null;
  probeProcess?: (pid: number) => ProcessProbe;
  hasGroupDescendants?: (pgid: number, minStartTime: string) => boolean;
  kill?: (pid: number, pgid: number) => void;
  warn?: (message: string) => void;
}

const PREFIX = "uim-child-";
const supported = (platform: NodeJS.Platform = process.platform) => platform !== "win32";

/** 現在の OS ブート識別子を返す。取得不能なら null。 */
export function readBootId(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === "linux") {
    try {
      const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return id || null;
    } catch {
      return null;
    }
  }
  if (platform !== "win32") {
    try {
      const r = spawnSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8" });
      const id = r.status === 0 ? r.stdout.trim() : "";
      return id || null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Linux でグループ先頭が終了済みのとき、自 UID 所有・同一 pgid・startTime >= minStartTime の
 * 検証済み生存子孫プロセスが存在するかを /proc 走査で判定する。
 */
function defaultHasGroupDescendants(pgid: number, minStartTime: string): boolean {
  if (process.platform !== "linux") return false;
  if (!/^\d+$/.test(minStartTime)) return false;
  const minStart = BigInt(minStartTime);
  const myUid = typeof process.getuid === "function" ? process.getuid() : null;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (myUid !== null) {
        const st = statSync(`/proc/${entry}`);
        if (st.uid !== myUid) continue;
      }
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const paren = stat.lastIndexOf(")");
      if (paren === -1) continue;
      const rest = stat.slice(paren + 2).split(" ");
      if (rest[0] === "Z" || rest[0] === "X") continue;
      const pgrp = Number(rest[2]);
      const startTime = rest[19];
      if (pgrp !== pgid || !startTime || !/^\d+$/.test(startTime)) continue;
      if (BigInt(startTime) >= minStart) return true;
    } catch {
      // 競合で消えたプロセスや読めないプロセスは無視
    }
  }
  return false;
}

function defaultOrphanDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `uim-${uid}`);
}

/**
 * 記録ディレクトリが「通常ディレクトリ・自 UID 所有・グループ/他者の権限なし (0700)」であることを検証する。
 * 満たさない場合は false を返し、読み書きともに行わない。
 */
function ensureSecureDir(dir: string, createIfMissing: boolean): boolean {
  if (createIfMissing) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
  }
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o077) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/** プロセスの状態を判定する。確実に終了しているときだけ "dead" を返す。 */
export function probeProcess(pid: number): ProcessProbe {
  if (!Number.isInteger(pid) || pid <= 0) return { status: "dead" };
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // comm は括弧内に空白や ')' を含みうるので最後の ')' 以降で分割する。
      const paren = stat.lastIndexOf(")");
      if (paren === -1) return { status: "unknown" };
      const rest = stat.slice(paren + 2).split(" ");
      if (rest[0] === "Z" || rest[0] === "X") return { status: "dead" };
      const pgidNum = Number(rest[2]);
      const startTime = rest[19]; // 全体の 22 番目のフィールド(starttime)
      if (!startTime || !Number.isInteger(pgidNum) || pgidNum <= 0) {
        return { status: "unknown" };
      }
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      let exe: string | undefined;
      try {
        exe = readlinkSync(`/proc/${pid}/exe`);
      } catch {
        // 読めない場合は cmdline 照合にフォールバック
      }
      return { status: "alive", identity: { startTime, cmdline, pgid: pgidNum, exe } };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return { status: "dead" };
      return { status: "unknown" };
    }
  }
  try {
    process.kill(pid, 0);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return { status: "dead" };
    if (code !== "EPERM") return { status: "unknown" };
  }
  const ps = (field: string) => {
    const r = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const startTime = ps("lstart");
  const cmdline = ps("command");
  const comm = ps("comm");
  const pgidNum = Number(ps("pgid"));
  if (startTime && (cmdline || comm) && Number.isInteger(pgidNum) && pgidNum > 0) {
    return {
      status: "alive",
      identity: { startTime, cmdline, pgid: pgidNum, exe: comm || undefined },
    };
  }
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return { status: "dead" };
  }
  return { status: "unknown" };
}

/** PID の識別情報。存在しない・ゾンビ・取得不能なら null。 */
export function readProcessIdentity(pid: number): ProcessIdentity | null {
  const res = probeProcess(pid);
  return res.status === "alive" ? res.identity : null;
}

function buildProbe(deps: OrphanDeps): (pid: number) => ProcessProbe {
  if (deps.probeProcess) return deps.probeProcess;
  if (deps.readIdentity) {
    const read = deps.readIdentity;
    return (pid: number) => {
      const id = read(pid);
      return id ? { status: "alive", identity: id } : { status: "dead" };
    };
  }
  return probeProcess;
}

function defaultKill(_pid: number, pgid: number): void {
  // グループ kill のみ行い、失敗時の PID 単体への再試行はしない(別プロセス誤爆防止)。
  process.kill(-pgid, "SIGKILL");
}

function recordPath(dir: string, serverPid: number, pid: number): string {
  return join(dir, `${PREFIX}${serverPid}-${pid}.json`);
}

function identityMatches(live: ProcessIdentity, expected: ProcessIdentity, pid: number): boolean {
  // Unix では execve / process.title 書き換えで exe・cmdline とも変わり得る一方、
  // startTime (カーネル起動からの tick / lstart) と pgid は同一プロセスである限り不変、
  // PID 再利用時は別値になるため、startTime 厳密一致 + pgid === pid で同一性を判定する。
  if (live.startTime !== expected.startTime) return false;
  if (live.pgid !== undefined && live.pgid !== pid) return false;
  return true;
}

/** detached で起動した子(プロセスグループ先頭)を記録する。 */
export function recordChild(pid: number, deps: OrphanDeps = {}): void {
  if (!supported(deps.platform) || !Number.isInteger(pid) || pid <= 0) return;
  const dir = deps.dir ?? defaultOrphanDir();
  if (!ensureSecureDir(dir, true)) return;
  const serverPid = deps.selfPid ?? process.pid;
  const probe = buildProbe(deps);
  const getBootId = deps.readBootId ?? (() => readBootId(deps.platform));
  const serverRes = probe(serverPid);
  const childRes = probe(pid);
  const rec: OrphanRecord = {
    pid,
    pgid: pid,
    serverPid,
    serverStart: serverRes.status === "alive" ? serverRes.identity.startTime : null,
    bootId: getBootId(),
    child: childRes.status === "alive" ? childRes.identity : null,
  };
  const tmpPath = join(dir, `.tmp-${serverPid}-${pid}-${randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  try {
    const flags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, flags, 0o600);
    writeFileSync(fd, JSON.stringify(rec), "utf8");
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, recordPath(dir, serverPid, pid));
  } catch {
    // ベストエフォート(記録できなくても起動は止めない)
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
  }
}

export function removeChildRecord(pid: number, deps: OrphanDeps = {}): void {
  if (!supported(deps.platform)) return;
  const dir = deps.dir ?? defaultOrphanDir();
  if (!ensureSecureDir(dir, false)) return;
  try {
    rmSync(recordPath(dir, deps.selfPid ?? process.pid, pid), { force: true });
  } catch {
    // ベストエフォート
  }
}

/** 前回起動の孤児を、親の終了と識別情報の一致が確認できたものに限って kill する。 */
export function reapOrphanedChildren(deps: OrphanDeps = {}): { killed: number[] } {
  const killed: number[] = [];
  if (!supported(deps.platform)) return { killed };
  const dir = deps.dir ?? defaultOrphanDir();
  if (!ensureSecureDir(dir, false)) return { killed };
  const selfPid = deps.selfPid ?? process.pid;
  const probe = buildProbe(deps);
  const getBootId = deps.readBootId ?? (() => readBootId(deps.platform));
  const hasGroupDescendants = deps.hasGroupDescendants ?? defaultHasGroupDescendants;
  const currentBootId = getBootId();
  const kill = deps.kill ?? defaultKill;
  const warn = deps.warn ?? ((m: string) => console.warn(m));

  let entries: string[];
  try {
    entries = readdirSync(dir).filter((f) => f.startsWith(PREFIX) && f.endsWith(".json"));
  } catch {
    return { killed };
  }
  const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  for (const entry of entries) {
    const file = join(dir, entry);
    let fd: number | null = null;
    try {
      // symlink は O_NOFOLLOW で拒否し、fstat で通常ファイル・自 UID・0600 (他者権限なし) を確認する。
      fd = openSync(file, readFlags);
      const st = fstatSync(fd);
      if (
        !st.isFile() ||
        (typeof process.getuid === "function" && st.uid !== process.getuid()) ||
        (st.mode & 0o077) !== 0
      ) {
        continue;
      }
      const raw = readFileSync(fd, "utf8");
      closeSync(fd);
      fd = null;

      let rec: OrphanRecord;
      try {
        rec = JSON.parse(raw);
        if (
          !Number.isInteger(rec.pid) ||
          rec.pid <= 0 ||
          !Number.isInteger(rec.pgid) ||
          rec.pgid <= 0 ||
          !Number.isInteger(rec.serverPid) ||
          rec.serverPid <= 0
        ) {
          throw new Error("invalid");
        }
      } catch {
        rmSync(file, { force: true });
        continue;
      }

      // 異なる OS ブートの記録・bootId 欠落・現在 bootId 取得不能時は PID を調べず記録だけ消す。
      if (!currentBootId || typeof rec.bootId !== "string" || rec.bootId !== currentBootId) {
        rmSync(file, { force: true });
        continue;
      }

      // 親(記録した server)が終了していると確認できた場合だけ対象にする。
      if (rec.serverPid === selfPid) continue;
      if (typeof rec.serverStart !== "string" || rec.serverStart.length === 0) continue;
      const parent = probe(rec.serverPid);
      if (parent.status === "unknown") continue;
      if (parent.status === "alive" && parent.identity.startTime === rec.serverStart) continue;

      const live = probe(rec.pid);
      if (live.status === "dead") {
        // 先頭(ランチャー)が先に終了して同一 pgid の子孫だけが残っている場合は、検証済み子孫がいるときだけグループ kill する。
        if (
          rec.pgid === rec.pid &&
          rec.child?.startTime &&
          hasGroupDescendants(rec.pgid, rec.child.startTime)
        ) {
          try {
            kill(rec.pid, rec.pgid);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ESRCH") {
              rmSync(file, { force: true });
              continue;
            }
            warn(
              `[UImaneger] 警告: 前回の孤児プロセスグループ(PGID ${rec.pgid})の終了に失敗しました: ${(e as Error).message}`
            );
            continue;
          }
          killed.push(rec.pid);
          console.log(`[UImaneger] 前回の孤児プロセスグループ(PGID ${rec.pgid})を終了しました。`);
        }
        rmSync(file, { force: true }); // 既に終了済み、または子孫掃除完了
        continue;
      }
      if (live.status === "unknown") continue;

      // 記録の pid がプロセスグループ先頭 (pgid === pid) でなければ kill しない。
      if (rec.pgid !== rec.pid || (live.identity.pgid !== undefined && live.identity.pgid !== rec.pid)) {
        warn(
          `[UImaneger] 警告: 前回の子プロセス記録の PID ${rec.pid} はプロセスグループ先頭ではないため終了しません。`
        );
        rmSync(file, { force: true });
        continue;
      }

      if (!rec.child || !identityMatches(live.identity, rec.child, rec.pid)) {
        warn(
          `[UImaneger] 警告: 前回の子プロセス記録の PID ${rec.pid} は別のプロセスに見えるため終了しません(確認できないものは kill しません)。`
        );
        rmSync(file, { force: true });
        continue;
      }

      // kill 直前に識別情報を再確認する(PID 再利用の窓を最小化)。
      const recheck = probe(rec.pid);
      if (recheck.status === "dead") {
        rmSync(file, { force: true });
        continue;
      }
      if (recheck.status === "unknown") continue;
      if (!identityMatches(recheck.identity, rec.child, rec.pid)) {
        warn(
          `[UImaneger] 警告: 前回の子プロセス記録の PID ${rec.pid} は終了直前に別プロセスへ変わったため終了しません。`
        );
        rmSync(file, { force: true });
        continue;
      }

      try {
        kill(rec.pid, rec.pgid);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH") {
          rmSync(file, { force: true });
          continue;
        }
        warn(
          `[UImaneger] 警告: 前回の孤児プロセスグループ(PGID ${rec.pgid})の終了に失敗しました: ${(e as Error).message}`
        );
        continue;
      }
      killed.push(rec.pid);
      console.log(`[UImaneger] 前回の孤児プロセス(PID ${rec.pid})を終了しました。`);
      rmSync(file, { force: true });
    } catch {
      // 1 件の失敗で他の掃除を止めない
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
  return { killed };
}
