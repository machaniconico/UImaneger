// SIGKILL / OOM で server が落ちると detached な dev server が孤児として残りポートを握る。
// 子を起動したら識別情報(開始時刻・コマンドライン)を一時ディレクトリに記録し、
// 次回起動時に「記録どおりのプロセスだと確認できた場合だけ」kill する。
// PID は再利用されるため、識別情報が一致しない PID は絶対に kill しない。
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ProcessIdentity {
  startTime: string;
  cmdline: string;
}

interface OrphanRecord {
  pid: number;
  pgid: number;
  serverPid: number;
  serverStart: string | null;
  child: ProcessIdentity | null;
}

export interface OrphanDeps {
  dir?: string;
  selfPid?: number;
  readIdentity?: (pid: number) => ProcessIdentity | null;
  kill?: (pid: number, pgid: number) => void;
  warn?: (message: string) => void;
}

const PREFIX = "uim-child-";
const supported = () => process.platform !== "win32";

/** PID の識別情報。存在しない・ゾンビ・取得不能なら null。 */
export function readProcessIdentity(pid: number): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // comm は括弧内に空白や ')' を含みうるので最後の ')' 以降で分割する。
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (rest[0] === "Z" || rest[0] === "X") return null;
      const startTime = rest[19]; // 全体の 22 番目のフィールド(starttime)
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      if (!startTime) return null;
      return { startTime, cmdline };
    } catch {
      return null;
    }
  }
  const ps = (field: string) => {
    const r = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const startTime = ps("lstart");
  const cmdline = ps("command");
  return startTime && cmdline ? { startTime, cmdline } : null;
}

function defaultKill(pid: number, pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    process.kill(pid, "SIGKILL");
  }
}

function recordPath(dir: string, serverPid: number, pid: number): string {
  return join(dir, `${PREFIX}${serverPid}-${pid}.json`);
}

/** detached で起動した子(プロセスグループ先頭)を記録する。 */
export function recordChild(pid: number, deps: OrphanDeps = {}): void {
  if (!supported() || !Number.isInteger(pid) || pid <= 0) return;
  const dir = deps.dir ?? tmpdir();
  const serverPid = deps.selfPid ?? process.pid;
  const readIdentity = deps.readIdentity ?? readProcessIdentity;
  const rec: OrphanRecord = {
    pid,
    pgid: pid,
    serverPid,
    serverStart: readIdentity(serverPid)?.startTime ?? null,
    child: readIdentity(pid),
  };
  try {
    writeFileSync(recordPath(dir, serverPid, pid), JSON.stringify(rec), { mode: 0o600 });
  } catch {
    // ベストエフォート(記録できなくても起動は止めない)
  }
}

export function removeChildRecord(pid: number, deps: OrphanDeps = {}): void {
  try {
    rmSync(recordPath(deps.dir ?? tmpdir(), deps.selfPid ?? process.pid, pid), { force: true });
  } catch {
    // ベストエフォート
  }
}

/** 前回起動の孤児を、識別情報が一致するものに限って kill する。 */
export function reapOrphanedChildren(deps: OrphanDeps = {}): { killed: number[] } {
  const killed: number[] = [];
  if (!supported()) return { killed };
  const dir = deps.dir ?? tmpdir();
  const selfPid = deps.selfPid ?? process.pid;
  const readIdentity = deps.readIdentity ?? readProcessIdentity;
  const kill = deps.kill ?? defaultKill;
  const warn = deps.warn ?? ((m: string) => console.warn(m));

  let entries: string[];
  try {
    entries = readdirSync(dir).filter((f) => f.startsWith(PREFIX) && f.endsWith(".json"));
  } catch {
    return { killed };
  }
  for (const entry of entries) {
    const file = join(dir, entry);
    try {
      // 共有 /tmp 上の他ユーザー作成ファイル・symlink は信用しない。
      const st = lstatSync(file);
      if (!st.isFile() || (typeof process.getuid === "function" && st.uid !== process.getuid())) {
        continue;
      }
      let rec: OrphanRecord;
      try {
        rec = JSON.parse(readFileSync(file, "utf8"));
        if (!Number.isInteger(rec.pid) || rec.pid <= 0 || !Number.isInteger(rec.pgid) || rec.pgid <= 0) {
          throw new Error("invalid");
        }
      } catch {
        rmSync(file, { force: true });
        continue;
      }
      // 記録した server が(同じ開始時刻で)生きていれば、その子は孤児ではない。
      if (rec.serverPid === selfPid) {
        continue;
      }
      const server = readIdentity(rec.serverPid);
      if (server && rec.serverStart !== null && server.startTime === rec.serverStart) continue;

      const live = readIdentity(rec.pid);
      if (!live) {
        rmSync(file, { force: true }); // 既に終了済み
        continue;
      }
      if (
        !rec.child ||
        live.startTime !== rec.child.startTime ||
        live.cmdline !== rec.child.cmdline
      ) {
        warn(
          `[UImaneger] 警告: 前回の子プロセス記録の PID ${rec.pid} は別のプロセスに見えるため終了しません(確認できないものは kill しません)。`
        );
        rmSync(file, { force: true });
        continue;
      }
      kill(rec.pid, rec.pgid);
      killed.push(rec.pid);
      console.log(`[UImaneger] 前回の孤児プロセス(PID ${rec.pid})を終了しました。`);
      rmSync(file, { force: true });
    } catch {
      // 1 件の失敗で他の掃除を止めない
    }
  }
  return { killed };
}
