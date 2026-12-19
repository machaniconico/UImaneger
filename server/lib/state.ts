import { GitRequestError } from "./git-error.ts";
import { basename, resolve } from "node:path";
import {
  startTarget,
  findFreePort,
  detectRunner,
  killGroup,
  hasExited,
  type RunningTarget,
} from "./runner.ts";
import { startProxy, type ProxyHandle } from "./proxy.ts";
import {
  prepareBefore,
  resyncBeforeWorktree,
  cleanupBefore,
  type BeforeHandle,
  type GitMode,
} from "./worktree.ts";
import type { PreviewMode, ProjectInfo, TargetPlatform } from "./types.ts";

interface Session {
  root: string;
  framework: string;
  platform: TargetPlatform;
  previewMode: PreviewMode;
  previewNote: string | null;
  runCommand: string;
  overrideCommand: string | null;
  /** before 配信ディレクトリ(worktree/snapshot/none) */
  before: BeforeHandle | null;
  /** 再同期専用。初回起動を取り消してもプロジェクト自体は再起動できる。 */
  resyncState: "pending" | "cancelled" | "initialized";
  /** 編集前スナップショット配信 dev server */
  targetBefore: RunningTarget | null;
  /** 変更後(実作業ツリー)配信 dev server */
  targetAfter: RunningTarget | null;
  /** before 配信プロキシ */
  proxyBefore: ProxyHandle | null;
  /** after 配信プロキシ */
  proxyAfter: ProxyHandle | null;
  gitMode: GitMode | null;
  /** before プレビュー起動失敗時のメッセージ(成功時は null) */
  beforeError: string | null;
  // --- legacy aliases (= after 側) 下位互換 ---
  target: RunningTarget | null;
  proxy: ProxyHandle | null;
}

let session: Session | null = null;

// プレビューを埋め込める親 origin。createApp が自身のポートから設定する
// (未設定ならプロキシが env と本番判定から導出する)。
let previewParentOriginList: readonly string[] | undefined;

export function setPreviewParentOrigins(origins: readonly string[]): void {
  previewParentOriginList = [...origins];
}

export function getPreviewParentOrigins(): readonly string[] | undefined {
  return previewParentOriginList;
}

// --- S3: セッションライフサイクルを直列化する promise-chain mutex ---
// openProject/startProject/stopProject はこのロック経由で1本ずつ実行される。
// 世代カウンタ/kill-on-supersede は使わず、単純な直列化で競合を排除する。
let lifecycle: Promise<unknown> = Promise.resolve();

function formatRunCommand(plan: { command: string; args: string[] }): string {
  return [plan.command, ...plan.args].join(" ").trim();
}

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lifecycle.then(fn, fn);
  // チェーンは成功/失敗どちらでも消化して次を詰まらせない
  lifecycle = run.then(
    () => {},
    () => {}
  );
  return run as Promise<T>;
}

// =========================================================================
// 内部(アンロック)実装: ロック内からのみ呼ぶ。catch 内の後始末は
// ロック済コンテキストで動くため、ネストロックを避けて _stopProject を直接呼ぶ。
// =========================================================================

async function _openProject(
  root: string,
  override?: { command?: string; framework?: string }
): Promise<ProjectInfo> {
  // 既存セッションがあればアンロック版で後始末(ネストロック禁止)
  await _stopProject();
  const plan = detectRunner(root, 0, override);
  session = {
    root,
    framework: plan.framework,
    platform: plan.platform ?? "web",
    previewMode: "iframe",
    previewNote: plan.previewNote ?? null,
    runCommand: formatRunCommand(plan),
    overrideCommand: override?.command ?? null,
    before: null,
    resyncState: "pending",
    targetBefore: null,
    targetAfter: null,
    proxyBefore: null,
    proxyAfter: null,
    gitMode: null,
    beforeError: null,
    target: null,
    proxy: null,
  };
  return getInfo()!;
}

async function _startProject(): Promise<ProjectInfo> {
  if (!session) throw new Error("プロジェクトが開かれていません。");
  // 2本目の並行 start はここで短絡する(直列化されているので最初の start 完了後)
  if (
    session.targetAfter &&
    session.proxyAfter &&
    !hasExited(session.targetAfter.proc)
  ) {
    return getInfo()!;
  }
  if (session.targetAfter || session.proxyAfter) {
    await _stopProject();
  }

  try {
  // before 配信ディレクトリ準備 (worktree/snapshot/none)
  // 例外は投げない想定だが、万が一落ちたら none へ。
  let before: BeforeHandle;
  try {
    before = await prepareBefore(session.root);
  } catch {
    before = {
      dir: session.root,
      mode: "none",
      root: session.root,
      worktreeAdded: false,
    };
  }
  session.before = before;
  session.resyncState = "initialized";
  session.gitMode = before.mode;
  const beforeDir = before.dir;
  const sameDirAsAfter = beforeDir === session.root;

  // before 起動失敗可視化: 成功時は null にリセット
  session.beforeError = null;

  // --- after (実作業ツリー) 起動 ---
  const afterPort = await findFreePort(5180);
  const targetAfter = await startTarget(session.root, afterPort, {
    command: session.overrideCommand ?? undefined,
    framework: session.framework,
  });
  session.targetAfter = targetAfter;
  session.target = targetAfter; // legacy alias
  session.framework = targetAfter.plan.framework;
  session.platform = targetAfter.plan.platform ?? "web";
  session.previewNote = targetAfter.plan.previewNote ?? null;
  if (!session.overrideCommand) {
    session.runCommand = formatRunCommand(targetAfter.plan);
  }

  // --- before (HEAD/snapshot) 起動 ---
  // none モードでは before=after 同一ディレクトリなので別プロセスは起動せず、
  // after の RunningTarget をそのまま before として見なす(before=after 同一)。
  if (sameDirAsAfter) {
    session.targetBefore = targetAfter;
  } else {
    try {
      const beforePort = await findFreePort(5190);
      session.targetBefore = await startTarget(beforeDir, beforePort, {
        command: session.overrideCommand ?? undefined,
        framework: session.framework,
      });
    } catch (e) {
      // before 起動失敗時は after を維持し、proxy も before 側は出さない。
      console.warn("[UImaneger] before target 起動失敗:", e);
      session.beforeError = `編集前プレビュー起動失敗: ${String(
        (e as any)?.message ?? e
      )}`;
      session.targetBefore = null;
    }
  }

  // --- プロキシ起動: after ---
  const afterProxyPort = await findFreePort(6100);
  session.proxyAfter = await startProxy(
    targetAfter.port,
    afterProxyPort,
    targetAfter.host,
    { parentOrigins: previewParentOriginList }
  );
  session.proxy = session.proxyAfter; // legacy alias

  // --- プロキシ起動: before ---
  // targetBefore が無ければ before プロキシも無し(none モードでは targetBefore === after なので
  // 同一内容を別ポートで提供する = "before=after 同一を指す" 仕様)。
  if (session.targetBefore) {
    try {
      const beforeProxyPort = await findFreePort(6110);
      session.proxyBefore = await startProxy(
        session.targetBefore.port,
        beforeProxyPort,
        session.targetBefore.host,
        { parentOrigins: previewParentOriginList }
      );
    } catch (e) {
      console.warn("[UImaneger] before proxy 起動失敗:", e);
      session.beforeError = `編集前プレビュー起動失敗: ${String(
        (e as any)?.message ?? e
      )}`;
      const targetBefore = session.targetBefore;
      session.targetBefore = null;
      if (targetBefore && targetBefore !== session.targetAfter) {
        await killGroup(targetBefore.proc).catch(() => {});
      }
      session.proxyBefore = null;
    }
  }

  return getInfo()!;
  } catch (e) {
    // catch 内はアンロック版を呼ぶ(ネストロック禁止)
    await _stopProject().catch(() => {});
    throw e;
  }
}

async function _stopProject(): Promise<void> {
  if (!session) return;

  // before プロキシ停止 (after と別物のみ)
  const proxyBefore = session.proxyBefore;
  if (proxyBefore) {
    session.proxyBefore = null;
    if (session.proxyAfter === proxyBefore) session.proxyAfter = null;
    if (session.proxy === proxyBefore) session.proxy = null;
    await proxyBefore.close().catch(() => {});
  }
  // after プロキシ停止
  const proxyAfter = session.proxyAfter;
  if (proxyAfter) {
    session.proxyAfter = null;
    if (session.proxy === proxyAfter) session.proxy = null;
    await proxyAfter.close().catch(() => {});
  }
  // legacy alias が after と別物として残っている場合も先に切り離してから閉じる。
  const proxy = session.proxy;
  if (proxy) {
    session.proxy = null;
    await proxy.close().catch(() => {});
  }

  // before ターゲット停止 (none モード時は after と同一オブジェクトなので after 側で停止)
  const killTasks: Promise<void>[] = [];
  const sharedTarget = session.targetBefore === session.targetAfter;
  if (session.targetBefore && session.targetBefore !== session.targetAfter) {
    killTasks.push(killGroup(session.targetBefore.proc));
    session.targetBefore = null;
  }
  // after ターゲット停止
  if (session.targetAfter) {
    killTasks.push(killGroup(session.targetAfter.proc));
    session.targetAfter = null;
    session.target = null;
    if (sharedTarget) session.targetBefore = null;
  }
  await Promise.all(killTasks);

  // worktree / snapshot 後始末
  if (session.before) {
    const before = session.before;
    session.before = null;
    await cleanupBefore(before);
  }
  if (session.resyncState === "pending") session.resyncState = "cancelled";
  session.gitMode = null;
  session.beforeError = null;
}

// =========================================================================
// 公開 API: 全て withLock で直列化する。
// =========================================================================

export function getInfo(): ProjectInfo | null {
  if (!session) return null;
  return {
    root: session.root,
    name: basename(session.root),
    framework: session.framework,
    runCommand: session.runCommand,
    // legacy (after 側)
    targetPort: session.targetAfter?.port ?? null,
    proxyPort: session.proxyAfter?.port ?? null,
    running: Boolean(
      session.targetAfter &&
        session.proxyAfter &&
        !hasExited(session.targetAfter.proc)
    ),
    // shared_contract (before/after 二重配信)
    beforeProxyPort: session.proxyBefore?.port ?? null,
    afterProxyPort: session.proxyAfter?.port ?? null,
    targetPortBefore: session.targetBefore?.port ?? null,
    targetPortAfter: session.targetAfter?.port ?? null,
    gitMode: session.gitMode,
    beforeError: session.beforeError,
    platform: session.platform,
    previewMode: session.previewMode,
    previewNote: session.previewNote,
  };
}

export function getRoot(): string | null {
  return session?.root ?? null;
}

export function getBefore(): { dir: string; root: string; mode: string } | null {
  if (!session?.before) return null;
  return {
    dir: session.before.dir,
    root: session.before.root,
    mode: session.before.mode,
  };
}

export function openProject(
  root: string,
  override?: { command?: string; framework?: string }
): Promise<ProjectInfo> {
  return withLock(() => _openProject(root, override));
}

export function startProject(): Promise<ProjectInfo> {
  return withLock(() => _startProject());
}

export function stopProject(): Promise<void> {
  return withLock(() => _stopProject());
}

/**
 * openProject → startProject を1つのロック区間で連続実行する。
 * これにより open と start の間に別のライフサイクル操作が割り込むのを防ぐ。
 */
export function openAndStart(
  root: string,
  override?: { command?: string; framework?: string }
): Promise<ProjectInfo> {
  return withLock(async () => {
    await _openProject(root, override);
    return _startProject();
  });
}

export function getLogs(): string[] {
  return session?.targetAfter?.logs ?? [];
}

export function resyncBefore(expectedRoot: string) {
  return withLock(async () => {
    if (!session || session.resyncState === "cancelled") {
      throw new GitRequestError(400, "PROJECT_NOT_OPEN", "プロジェクト未オープン");
    }
    if (resolve(session.root) !== resolve(expectedRoot)) {
      throw new GitRequestError(409, "ROOT_MISMATCH", "プロジェクトが切り替わっています。");
    }
    const before = session.before;
    if (!before) throw new GitRequestError(409, "BEFORE_NOT_RUNNING", "編集前プレビューが起動していません。");
    if (before.mode !== "worktree") {
      return { ok: true, mode: before.mode, resynced: false, reason: "unsupported-mode", info: getInfo()! };
    }
    const result = await resyncBeforeWorktree(before);
    return { ok: true, mode: before.mode, resynced: true, ...result, info: getInfo()! };
  });
}
