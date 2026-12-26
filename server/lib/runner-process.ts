import { once } from "node:events";
import { sliceUtf8Bytes } from "./utf8.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import net from "node:net";
import { buildChildEnv } from "./child-env.ts";
import { recordChild, removeChildRecord } from "./orphans.ts";
import { prepareCommandInvocation } from "./package-manager.ts";
import { detectRunner, type RunnerPlan } from "./runner-detect.ts";

export interface RunningTarget {
  proc: ChildProcess;
  plan: RunnerPlan;
  port: number;
  /** 実際に待受を確認できたループバックアドレス。 */
  host?: LoopbackHost;
  logs: string[];
}

export class TargetStartupError extends Error {
  readonly target: RunningTarget;

  constructor(message: string, target: RunningTarget) {
    super(message);
    this.name = "TargetStartupError";
    this.target = target;
  }
}

export type LoopbackHost = "127.0.0.1" | "::1";

const liveChildren = new Set<ChildProcess>();

function hasNonZombieInProcessGroup(pgid: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return true; // /proc が読めない場合は安全側(生存扱い)に倒す
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const paren = stat.lastIndexOf(")");
      if (paren === -1) continue;
      const rest = stat.slice(paren + 2).split(" ");
      if (rest[0] === "Z" || rest[0] === "X") continue;
      if (Number(rest[2]) === pgid) return true;
    } catch {
      // 競合で消えた・読めないプロセスは無視
    }
  }
  return false;
}

function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pgid, 0);
    // Linux の kill(-pgid, 0) は未回収ゾンビだけのグループでも成功するため、非ゾンビの生存を確認する。
    if (process.platform === "linux") return hasNonZombieInProcessGroup(pgid);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function registerChild(
  proc: ChildProcess,
  opts?: { keepUntilClose?: boolean }
): () => void {
  liveChildren.add(proc);
  // SIGKILL/OOM で server ごと落ちても次回起動で孤児を掃除できるよう識別情報を残す。
  const childPid = proc.pid;
  if (typeof childPid === "number" && childPid > 0) recordChild(childPid);
  const unregister = () => {
    liveChildren.delete(proc);
    // 先頭が終了しても同一プロセスグループが生存中なら孤児記録を即削除しない。
    if (typeof childPid === "number" && childPid > 0 && !isProcessGroupAlive(childPid)) {
      removeChildRecord(childPid);
    }
  };
  if (!opts?.keepUntilClose) {
    proc.once("exit", unregister);
  }
  proc.once("close", unregister);
  proc.once("error", unregister);
  return unregister;
}

function taskkill(pid: number, force: boolean): boolean {
  const args = ["/pid", String(pid), "/t"];
  if (force) args.push("/f");
  const result = spawnSync("taskkill", args, {
    stdio: "ignore",
    env: buildChildEnv(),
  });
  return result.status === 0;
}

export function killAllChildrenSync(): void {
  for (const proc of Array.from(liveChildren)) {
    liveChildren.delete(proc);
    if (typeof proc.pid === "number" && proc.pid > 0) {
      if (process.platform === "win32" && taskkill(proc.pid, true)) {
        removeChildRecord(proc.pid);
        continue;
      }
      try {
        process.kill(-proc.pid, "SIGKILL");
        removeChildRecord(proc.pid);
        continue;
      } catch {
        // プロセスグループ kill に失敗したら直接子へフォールバック
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // 既に終了済みなら無視
    }
    if (typeof proc.pid === "number" && proc.pid > 0 && !isProcessGroupAlive(proc.pid)) {
      removeChildRecord(proc.pid);
    }
  }
}

// --- プロセスグループ kill の単一実装 (runner-process.ts がプロセスの所有者) ---
// state.ts を含む全利用側は killGroup を import して使う。

export function signalGroup(
  proc: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM"
): void {
  if (typeof proc.pid === "number" && proc.pid > 0) {
    if (process.platform === "win32" && taskkill(proc.pid, signal === "SIGKILL")) {
      return;
    }
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // プロセスグループ kill に失敗したら直接子へフォールバック
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // 既に終了済みなら無視
  }
}

export function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

export function waitForExit(
  proc: ChildProcess,
  timeoutMs: number
): Promise<boolean> {
  if (hasExited(proc)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      proc.off("exit", onExit);
      proc.off("error", onError);
      resolve(ok);
    };
    const onExit = () => done(true);
    const onError = () => {
      if (hasExited(proc)) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    proc.once("exit", onExit);
    proc.once("error", onError);
    if (hasExited(proc)) done(true);
  });
}

/**
 * プロセスグループへ SIGTERM → graceMs 待機 → SIGKILL で確実に停止。
 * プロセスの所有者である runner.ts でのみ定義し、export して全利用側で共有する。
 */
export async function killGroup(
  proc: ChildProcess,
  opts?: { graceMs?: number }
): Promise<void> {
  if (process.platform === "win32" && typeof proc.pid === "number" && proc.pid > 0) {
    // cmd.exe/npm.cmd 配下の Node プロセスまで同時に止める。親だけ先に終了すると
    // PID から子孫を辿れなくなるため、Windows では最初からツリーを強制終了する。
    taskkill(proc.pid, true);
    await waitForExit(proc, 1_000);
    return;
  }
  signalGroup(proc, "SIGTERM");
  await waitForExit(proc, opts?.graceMs ?? 3_000);
  signalGroup(proc, "SIGKILL");
  await waitForExit(proc, 1_000);
  if (typeof proc.pid === "number" && proc.pid > 0) {
    // グループ停止後に孤児記録を削除する(先頭終了時点で残っていた記録もここで掃除)。
    if (!isProcessGroupAlive(proc.pid)) {
      removeChildRecord(proc.pid);
    } else {
      // SIGKILL 直後のカーネル回収を短く待って再確認
      await new Promise((r) => setTimeout(r, 50));
      if (!isProcessGroupAlive(proc.pid)) removeChildRecord(proc.pid);
    }
  }
}

/**
 * 外部コマンド(git clone / パッケージインストール)を実行する。
 * POSIX では detached(独立したプロセスグループ)で起動し、registerChild でシャットダウン時の
 * 後始末に載せ、タイムアウト時は killGroup で孫プロセスまで止める。Windows は taskkill /t。
 */
export function execManaged(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer?: number;
    shell?: boolean;
    windowsVerbatimArguments?: boolean;
  }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const { timeout, maxBuffer = 8 * 1024 * 1024, ...spawnOptions } = opts;
    const proc = spawn(command, args, {
      ...spawnOptions,
      env: opts.env ?? buildChildEnv(),
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unregisterChild = registerChild(proc, { keepUntilClose: true });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let failure: Error | null = null;
    let settled = false;
    const decodeOutput = () => ({
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    });
    const killRemainingGroup = () => {
      if (process.platform === "win32") {
        if (!hasExited(proc)) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // 既に終了済みなら無視
          }
        }
        return;
      }
      if (typeof proc.pid === "number") {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          // 既に空
        }
      }
    };
    const releaseRegistration = () => {
      if (hasExited(proc)) {
        unregisterChild();
      } else {
        proc.once("exit", unregisterChild);
      }
    };
    const settleResolve = (val: { stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killRemainingGroup();
      releaseRegistration();
      resolve(val);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killRemainingGroup();
      releaseRegistration();
      reject(err);
    };
    const fail = (message: string) => {
      if (failure) return;
      failure = new Error(message);
      clearTimeout(timer);
      // 別プロセスグループへ逃げた孫がパイプを握っていてもハングしないようローカル側を閉じる。
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      void killGroup(proc, { graceMs: 200 }).finally(() => {
        settleReject(Object.assign(failure!, decodeOutput()));
      });
    };
    const append = (kind: "stdout" | "stderr", chunk: Buffer | string) => {
      if (failure) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (totalBytes + buf.byteLength > maxBuffer) {
        fail(`${command}: 出力が上限(${maxBuffer} bytes)を超えました`);
        return;
      }
      totalBytes += buf.byteLength;
      if (kind === "stdout") stdoutChunks.push(buf);
      else stderrChunks.push(buf);
    };
    proc.stdout?.on("data", (c: Buffer) => append("stdout", c));
    proc.stderr?.on("data", (c: Buffer) => append("stderr", c));
    const timer = setTimeout(
      () => fail(`${command}: ${Math.round(timeout / 1000)} 秒でタイムアウトしました`),
      timeout
    );
    proc.once("error", (err) => {
      settleReject(Object.assign(err, decodeOutput()));
    });
    proc.once("close", (code, signal) => {
      const { stdout, stderr } = decodeOutput();
      if (failure) return settleReject(Object.assign(failure, { stdout, stderr }));
      if (code === 0) return settleResolve({ stdout, stderr });
      settleReject(
        Object.assign(
          new Error(`Command failed: ${command} (${signal ?? `exit ${code}`})\n${stderr}`),
          { stdout, stderr, code }
        )
      );
    });
  });
}

/**
 * stdout 1行から待受ポートを抽出するための正規表現群。
 * 未知FWでも "Local:" / "localhost:PORT" / "listening on" / "Server running" 等
 * 主要な出力フォーマットをカバーする。上から順に試し、最初に一致したものを採用。
 */
export const PORT_PATTERNS: readonly RegExp[] = [
  // URL 形式: http(s)://host:PORT (Vite/Next/CRA/Nuxt/Astro/SvelteKit/Django/Laravel/php -S 等)
  /https?:\/\/(?:\[[0-9a-fA-F:]+\]|[^\s/:]+):(\d{2,5})\b/,
  // "Local:   http://host:PORT" (Vite/Next/Nuxt 等) — 上の URL パターンでも拾えるが明示的に
  /\bLocal:\s+https?:\/\/[^\s/:]+:(\d{2,5})\b/,
  // "Listening on host:PORT" / "listening on :PORT" / "listening on PORT" (Angular/Puma/Go)
  /[Ll]istening\s+on\s+(?:[^\s:]*:)?(\d{2,5})\b/,
  // "Listening on port PORT"
  /[Ll]istening\s+on\s+port\s+(\d{2,5})\b/,
  // "Server running at host:PORT" / "Server running on port PORT"
  /Server\s+running\s+(?:at\s+(?:[^\s:]*:)?|on\s+port\s+)(\d{2,5})\b/,
  // "started on host:PORT" / "started on PORT"
  /[Ss]tarted\s+on\s+(?:[^\s:]*:)?(\d{2,5})\b/,
  // "started server on host:PORT" / "started server on port PORT"
  /[Ss]tarted\s+server\s+(?:at\s+|on\s+)?(?:port\s+)?(?:[^\s:]*:)?(\d{2,5})\b/,
  // "started on 7000" / "listening on 7000" など scheme 無し裸ポート
  /\b(?:started|listening)\s+on\s+(\d{2,5})\b/,
  // "ready on http://host:PORT" (Next.js) は URL パターンでカバー済み
];

/** stdout 1行からポート番号を抽出。見つからなければ null。 */
export function extractPort(line: string): number | null {
  for (const re of PORT_PATTERNS) {
    const m = line.match(re);
    if (m) {
      // 16 KiB 切り詰め境界の "…" に接して途中で切れたポート番号は誤検出しない
      if (m.index !== undefined && line[m.index + m[0].length] === "…") {
        continue;
      }
      const p = Number(m[1]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
    }
  }
  return null;
}

const KNOWN_PORT_OVERRIDE_LINE_PATTERN =
  /(?:\blocal\s*:|\blistening\b|\bready\b|\bserver\s+running\b|\bstarted\s+server\b|\bdevelopment\s+server\b|\bon\s+your\s+network\b|https?:\/\/localhost:)/i;

export function extractPortForRunnerOutput(
  line: string,
  knownPort: boolean
): number | null {
  // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 選択肢の列挙のみで入れ子の量指定子なし
  if (knownPort && !KNOWN_PORT_OVERRIDE_LINE_PATTERN.test(line)) {
    return null;
  }
  return extractPort(line);
}

/**
 * 収集した 1 行から次の detectedPort を決める純関数。
 * - knownPort プラン: listen/ready 行で検出した実ポートに上書き(#11 の 60s ハング防止)。
 *   起動ログ中の無関係ポート(redis:// 等)には extractPortForRunnerOutput のガードで騙されない。
 * - 非 knownPort プラン: 最初に検出したポートを維持(first-wins)。後続の無関係トークンで
 *   正しいポートから外れる last-wins 回帰を避ける。
 */
export function reduceDetectedPort(
  current: number,
  line: string,
  knownPort: boolean
): number {
  const p = extractPortForRunnerOutput(line, knownPort);
  if (!p || p === current) return current;
  if (!knownPort && current) return current; // 非 knownPort は first-wins
  return p;
}

/** 子プロセス出力 1 行の上限（UTF-8 バイト数）。改行のない出力で remainder が無制限に伸びるのを防ぐ。 */
export const OUTPUT_LINE_MAX_BYTES = 16 * 1024;
/** 互換エイリアス（実体は UTF-8 バイト上限）。 */
export const OUTPUT_LINE_MAX_CHARS = OUTPUT_LINE_MAX_BYTES;
const OUTPUT_LINE_TRUNCATED = "…(省略)";

function capLine(line: string): string {
  return Buffer.byteLength(line, "utf8") > OUTPUT_LINE_MAX_BYTES
    ? sliceUtf8Bytes(line, OUTPUT_LINE_MAX_BYTES) + OUTPUT_LINE_TRUNCATED
    : line;
}

export function splitOutputChunk(
  remainder: string,
  chunk: Buffer | string
): { lines: string[]; remainder: string } {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
  const pieces = text.split(/\r?\n/);
  // 既に上限で切り詰め済みの行は、次の改行までの続きを捨てる。
  const alreadyCapped =
    remainder.endsWith(OUTPUT_LINE_TRUNCATED) &&
    Buffer.byteLength(remainder, "utf8") > OUTPUT_LINE_MAX_BYTES;
  if (alreadyCapped) {
    if (pieces.length === 1) {
      return { lines: [], remainder };
    }
    return {
      lines: [remainder, ...pieces.slice(1, -1).map(capLine)],
      remainder: capLine(pieces.at(-1) ?? ""),
    };
  }
  const parts = (remainder + text).split(/\r?\n/);
  return {
    lines: parts.slice(0, -1).map(capLine),
    remainder: capLine(parts.at(-1) ?? ""),
  };
}

/** 対象を起動し、ポートが listen するまで待つ。 */
export async function startTarget(
  root: string,
  port: number,
  override?: { command?: string; framework?: string; signal?: AbortSignal },
  onLog?: (line: string) => void
): Promise<RunningTarget> {
  const signal = override?.signal;
  signal?.throwIfAborted();
  const plan = detectRunner(root, port, override);
  const logs: string[] = [];

  if (port > 0 && (await startupWait(isListening(port), signal))) {
    throw new Error(`対象の起動ポート ${port} は既に使用されています。`);
  }

  signal?.throwIfAborted();
  const { command, args, ...spawnOptions } = prepareCommandInvocation(plan.command, plan.args, {
    shell: plan.shell,
    detached: true,
  });

  const proc = spawn(command, args, {
    ...spawnOptions,
    cwd: root,
    env: buildChildEnv({ ...plan.env, FORCE_COLOR: "0" }),
    windowsHide: true,
  });
  registerChild(proc);

  let killing: Promise<void> | undefined;
  const abort = () => { killing = killGroup(proc, { graceMs: 100 }); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await waitForTarget(proc, plan, port, logs, onLog, signal);
  } finally {
    signal?.removeEventListener("abort", abort);
    if (killing) {
      await killing;
      signal?.throwIfAborted();
    }
  }
}

// Interrupt a pending port probe or polling delay without leaving a polling loop running.
async function startupWait<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  signal.throwIfAborted();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort!);
  }
}

async function waitForTarget(
  proc: ChildProcess, plan: RunnerPlan, port: number, logs: string[],
  onLog?: (line: string) => void, signal?: AbortSignal
): Promise<RunningTarget> {
  let spawnFailed = false;
  let spawnErrorMessage = "";
  proc.on("error", (e) => {
    spawnFailed = true;
    spawnErrorMessage = e.message;
  });

  try {
    await once(proc, "spawn", { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(
      `${plan.command} を起動できません: ${String(
        (error as Error)?.message ?? error
      )}`
    );
  }

  let detectedPort = plan.knownPort ? port : 0;
  const failStartup = async (message: string): Promise<never> => {
    await killGroup(proc);
    throw new TargetStartupError(message, { proc, plan, port: detectedPort || port, logs });
  };
  const appendLog = (line: string) => {
    logs.push(line);
    if (logs.length > 500) logs.shift();
    onLog?.(line);
  };
  const collectLine = (line: string) => {
    if (!line.trim()) return;
    appendLog(line);
    const next = reduceDetectedPort(detectedPort, line, plan.knownPort);
    if (next !== detectedPort) {
      if (detectedPort) {
        appendLog(
          `[UImaneger] detected port ${next} from output; using it instead of ${detectedPort}`
        );
      }
      detectedPort = next;
    }
  };
  const attachOutput = (stream: NonNullable<typeof proc.stdout>) => {
    let remainder = "";
    stream.on("data", (chunk: Buffer | string) => {
      const split = splitOutputChunk(remainder, chunk);
      remainder = split.remainder;
      for (const line of split.lines) collectLine(line);
    });
    stream.on("end", () => {
      if (remainder.trim()) collectLine(remainder);
      remainder = "";
    });
  };
  if (proc.stdout) attachOutput(proc.stdout);
  if (proc.stderr) attachOutput(proc.stderr);

  // ポート確定 & listen 待ち
  // 同じ port・host に連続 2 回(poll 間隔を挟んで)接続できた時だけ確定する。Vite などは起動中に
  // 127.0.0.1 で一時的に listen してから本番を localhost(Windows では ::1)に bind するため、
  // 1 回の接続で確定すると一時リスナーの host を掴み、プレビューが ECONNREFUSED になる。
  let lastSeen: { port: number; host: LoopbackHost } | null = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (spawnFailed) {
      // spawn 直後の失敗: pid が無ければプロセスグループ kill は意味を持たず、
      // 発火しない exit イベントを待ってブロックすると即 reject すべきテストが
      // 壊れるため、best-effort/非ブロッキングで抜ける。
      const message = `${plan.command} を起動できません: ${spawnErrorMessage}`;
      if (proc.pid) return failStartup(message);
      throw new Error(message);
    }
    if (hasExited(proc)) {
      const exitDetail =
        proc.exitCode !== null
          ? `exit ${proc.exitCode}`
          : `signal ${proc.signalCode ?? "unknown"}`;
      return failStartup(
        `対象の起動に失敗しました (${exitDetail}).\n` +
          logs.slice(-15).join("\n")
      );
    }
    const portsToProbe = [detectedPort, port].filter(
      (candidate, index, all) => candidate > 0 && all.indexOf(candidate) === index
    );
    // 2 回目は前回見つけた host を直接確認する(両方で listen するサーバでも
    // Promise.any の勝者が poll ごとに入れ替わって確定できない、ということが起きない)。
    // 候補を優先順(出力で検出した port → 要求 port)に調べる。前回見つけた port の番では保存済み host を
    // 直接再確認し、通れば確定する。前回より優先度の高い候補が新たに listen していれば、それを次回の確認対象にする。
    // これで、ログの port が後から listen した場合の切替と、未 listen の場合の要求 port での確定を両立する。
    const detectedAtPollStart = detectedPort;
    let found: { port: number; host: LoopbackHost } | null = null;
    for (const candidate of portsToProbe) {
      if (lastSeen && candidate === lastSeen.port) {
        const host = lastSeen.host;
        const confirmed = await startupWait(probeHost(host, candidate).then(
          () => true,
          () => false
        ), signal);
        if (confirmed) {
          // 再確認の待ち中に出力から新しい port が検出されたら、確定を見送り次の poll で最新の候補順から調べ直す。
          if (detectedPort === detectedAtPollStart) return { proc, plan, port: candidate, host, logs };
          found = lastSeen;
          break;
        }
      }
      const host: LoopbackHost | null = await startupWait(findListeningHost(candidate), signal);
      if (host) {
        found = { port: candidate, host };
        break;
      }
    }
    lastSeen = found;
    await startupWait(sleep(300), signal);
  }
  // deadline 超過: プロセスグループを確実に停止してから reject。
  return failStartup(
    "対象 dev server が時間内に起動しませんでした。\n" + logs.slice(-15).join("\n")
  );
}

function probeHost(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port }, () => {
      sock.destroy();
      resolve();
    });
    sock.on("error", () => {
      sock.destroy();
      reject();
    });
    sock.setTimeout(800, () => {
      sock.destroy();
      reject();
    });
  });
}

export function findListeningHost(port: number): Promise<LoopbackHost | null> {
  return Promise.any([
    probeHost("127.0.0.1", port).then(() => "127.0.0.1" as const),
    probeHost("::1", port).then(() => "::1" as const),
  ]).catch(() => null);
}

export function isListening(port: number): Promise<boolean> {
  return findListeningHost(port).then((host) => host !== null);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function portFreeOn(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", (err: NodeJS.ErrnoException) => {
      if (host === "::1") {
        resolve(err.code !== "EADDRINUSE");
        return;
      }
      resolve(false);
    });
    srv.listen(port, host, () => {
      srv.close(() => resolve(true));
    });
  });
}

/** 空きポートを探す(IPv4/IPv6 両スタックで確認)。 */
export async function findFreePort(start: number): Promise<number> {
  if (start > 65_535) {
    throw new Error("no free port found");
  }
  const free4 = await portFreeOn("127.0.0.1", start);
  const free6 = await portFreeOn("::1", start);
  if (!free4 || !free6) {
    return findFreePort(start + 1);
  }
  return start;
}
