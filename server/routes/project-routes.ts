import { isLoopbackBindHost } from "../lib/bind-host.ts";
import { buildChildEnv } from "../lib/child-env.ts";
import { env } from "../lib/env.ts";
import {
  detectPackageManager,
  hasInstalledDependencies,
  packageInstallPlan,
  prepareCommandInvocation,
} from "../lib/package-manager.ts";
import { isProtectedPath, realpathOrNearest } from "../lib/path-policy.ts";
import { detectMonorepoApps, execManaged } from "../lib/runner.ts";
import { getInfo, getRoot, startProject, stopProject } from "../lib/state.ts";
import {
  WriteTargetRejectedError,
  ensureStoresForCurrentRoot,
  readJsonBody,
  serverError,
  serverErrorPayload,
  switchProject,
  type ApiAppEnv,
} from "./api-shared.ts";
import {
  CLONE_OWNER_APP,
  activeCloneTempDirs,
  cloneDirectoryName,
  cloneLocks,
  cloneOwnerMarkerPath,
  isSafeGitRepoUrl,
} from "./clone-cleanup.ts";
import { pExecFile } from "./git-helpers.ts";
import { checkExpectedRoot, portableRelative } from "./project-paths.ts";
import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { existsSync, statSync, type Dir, type Dirent } from "node:fs";
import { mkdir, opendir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

/** GET /project/files が返す最大件数と、走査するエントリ数・深さの上限。 */
const PROJECT_FILES_MAX = 500;
const PROJECT_FILES_SCAN_MAX = 5_000;
const PROJECT_FILES_DEPTH_MAX = 16;
const RUN_COMMAND_MAX_CHARS = 2_000;
const GIT_CLONE_TIMEOUT_MS = 120_000;
const PACKAGE_INSTALL_TIMEOUT_MS = 300_000;

export function isTrustedRunCommandHost(
  host: string | null | undefined
): boolean {
  const raw = host?.trim().toLowerCase();
  if (!raw || raw.includes("/") || raw.includes("@")) return false;
  let hostname: string;
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/") return false;
    hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}

function normalizeRunCommand(
  value: unknown
):
  | { ok: true; command: string | undefined }
  | { ok: false; error: string } {
  if (value === undefined) return { ok: true, command: undefined };
  if (typeof value !== "string") {
    return { ok: false, error: "runCommand は文字列である必要があります" };
  }
  const command = value.trim();
  if (!command) return { ok: false, error: "runCommand が空です" };
  if (command.length > RUN_COMMAND_MAX_CHARS) {
    return {
      ok: false,
      error: `runCommand は ${RUN_COMMAND_MAX_CHARS} 文字以内にしてください`,
    };
  }
  if (/[\u0000-\u001F\u007F]/.test(command)) {
    return { ok: false, error: "runCommand に制御文字は使えません" };
  }
  return { ok: true, command };
}

function runCommandAccessAllowed(
  host: string | undefined,
  bindHost?: string
): boolean {
  return isLoopbackBindHost(bindHost ?? process.env.UIM_HOST) && isTrustedRunCommandHost(host);
}

/** 一覧から除くディレクトリ名(隠しディレクトリは名前が `.` で始まるため別途除外)。 */
const PROJECT_FILES_SKIP_DIRS = new Set(["node_modules", "dist", "build"]);

/**
 * 編集候補ファイルの相対パス一覧(ソート済み・最大 PROJECT_FILES_MAX 件)。
 * 隠しファイル/ディレクトリ・node_modules・dist・build・symlink・非通常ファイル・保護パスは含めない。
 * query(小文字化済み)があれば相対パスの部分一致で絞る。
 * ディレクトリは opendir で 1 エントリずつ非同期に読み、総走査数が PROJECT_FILES_SCAN_MAX に
 * 達したらその場でハンドルを閉じて打ち切る(巨大ディレクトリで event loop を占有しない)。
 */
async function listProjectFiles(
  root: string,
  query: string
): Promise<{ files: string[]; truncated: boolean }> {
  const out: string[] = [];
  let scanned = 0;
  let truncated = false;
  // ディレクトリは末尾に "/" を付けて比較し、深さ優先で歩くだけで相対パスの昇順になるようにする
  const sortKey = (e: Dirent) => (e.isDirectory() ? `${e.name}/` : e.name);
  /** 走査上限までの分だけ読んでソートして返す。上限を超えたら truncated を立てて読み取りを止める。 */
  const readEntries = async (dir: string): Promise<Dirent[]> => {
    let handle: Dir;
    try {
      handle = await opendir(dir);
    } catch {
      return [];
    }
    const entries: Dirent[] = [];
    try {
      for (;;) {
        const entry = await handle.read();
        if (entry === null) break;
        if (++scanned > PROJECT_FILES_SCAN_MAX) {
          truncated = true;
          break;
        }
        entries.push(entry);
      }
    } catch {
      // 読み取り中の失敗は、それまでに読めた分だけを使う
    } finally {
      await handle.close().catch(() => {});
    }
    return entries.sort((a, b) => {
      const ka = sortKey(a);
      const kb = sortKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  };
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    const entries = await readEntries(dir);
    for (const entry of entries) {
      const name = entry.name;
      // 改行を含む名前は複数ファイル出力(1 行の区切り)で扱えないため一覧に出さない
      if (name.startsWith(".") || entry.isSymbolicLink() || /[\r\n]/.test(name)) continue;
      const abs = join(dir, name);
      if (entry.isDirectory()) {
        // 走査上限に達した後は新しいディレクトリへ降りない
        if (truncated) continue;
        if (PROJECT_FILES_SKIP_DIRS.has(name.toLowerCase())) continue;
        if (depth >= PROJECT_FILES_DEPTH_MAX) continue;
        if (!(await walk(abs, depth + 1))) return false;
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = portableRelative(root, abs);
      if (query && !rel.toLowerCase().includes(query)) continue;
      if (isProtectedPath(root, abs)) continue;
      if (out.length >= PROJECT_FILES_MAX) {
        truncated = true;
        return false;
      }
      out.push(rel);
    }
    return !truncated;
  };
  await walk(root, 0);
  out.sort();
  return { files: out, truncated };
}

export function registerProjectRoutes(api: Hono<ApiAppEnv>): void {
  api.post("/project/open", async (c) => {
    const body = await readJsonBody<{
      path: string;
      runCommand?: string;
    }>(c);
    if (body instanceof Response) return body;
    const { path } = body;
    const normalizedCommand = normalizeRunCommand(body.runCommand);
    if (!normalizedCommand.ok) {
      return c.json({ error: normalizedCommand.error }, 400);
    }
    const runCommand = normalizedCommand.command;
    if (runCommand && !runCommandAccessAllowed(c.req.header("host"), c.get("resolvedBindHost"))) {
      return c.json(
        { error: "runCommand の実行にはローカルからのアクセスが必要です" },
        403
      );
    }
    if (typeof path !== "string" || !path.trim()) {
      return c.json({ error: "path は空でない文字列である必要があります" }, 400);
    }
    let projectPath: string;
    try {
      projectPath = resolve(path);
      if (!statSync(projectPath).isDirectory()) {
        return c.json({ error: `ディレクトリではありません: ${path}` }, 400);
      }
    } catch {
      return c.json({ error: `パスが存在しません: ${path}` }, 400);
    }
    try {
      const info = await switchProject(projectPath, runCommand);
      return c.json({ info });
    } catch (e) {
      return serverError(c, e);
    }
  });

  /**
   * monorepo のサブアプリ候補。ルートに起動 script が無い場合は open が失敗して
   * セッションが残らないため、現在のプロジェクトではなく指定されたディレクトリを調べる。
   * 返すのは root の内側の候補だけ(path-policy で検証する)。
   */
  api.get("/project/subapps", (c) => {
    const root = c.req.query("root");
    if (!root?.trim() || root.includes("\0")) {
      return c.json({ error: "root は空でない文字列である必要があります" }, 400);
    }
    const projectRoot = resolve(root);
    try {
      if (
        realpathOrNearest(projectRoot) === null ||
        !statSync(projectRoot).isDirectory()
      ) {
        return c.json({ error: `ディレクトリではありません: ${root}` }, 400);
      }
    } catch {
      return c.json({ error: `パスが存在しません: ${root}` }, 400);
    }
    try {
      return c.json({ root: projectRoot, apps: detectMonorepoApps(projectRoot) });
    } catch (e) {
      return serverError(c, e);
    }
  });

  /** 現在開いているプロジェクトの編集可能ファイル一覧(直接ファイル指定ピッカー用)。 */
  api.get("/project/files", async (c) => {
    const root = getRoot();
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    const expectedRoot = c.req.query("expectedRoot");
    if (expectedRoot !== undefined) {
      const mismatch = checkExpectedRoot(root, expectedRoot, undefined);
      if (mismatch) return c.json({ error: mismatch.error }, 409);
    }
    const query = (c.req.query("q") ?? "").trim().slice(0, 200).toLowerCase();
    try {
      return c.json({ ok: true, ...(await listProjectFiles(root, query)) });
    } catch (e) {
      return serverError(c, e);
    }
  });

  api.post("/project/clone", async (c) => {
    const body = await readJsonBody<{
      repo: string;
      runCommand?: string;
    }>(c);
    if (body instanceof Response) return body;
    const { repo } = body;
    const normalizedCommand = normalizeRunCommand(body.runCommand);
    if (!normalizedCommand.ok) {
      return c.json({ error: normalizedCommand.error }, 400);
    }
    const runCommand = normalizedCommand.command;
    if (runCommand && !runCommandAccessAllowed(c.req.header("host"), c.get("resolvedBindHost"))) {
      return c.json(
        { error: "runCommand の実行にはローカルからのアクセスが必要です" },
        403
      );
    }
    if (!repo) return c.json({ error: "repo URL が必要です" }, 400);
    if (!isSafeGitRepoUrl(repo))
      return c.json({ error: "対応していないリポジトリURL形式です" }, 400);
    let installError: string | null = null;
    let lockedDest: string | null = null;
    /** clone(または既存 clone の確認)まで成功した場合の clone 先 */
    let clonedRoot: string | null = null;
    try {
      const wsDir = resolve(env.workspacesDir);
      await mkdir(wsDir, { recursive: true });
      const dest = join(wsDir, cloneDirectoryName(repo));
      if (cloneLocks.has(dest)) {
        return c.json(
          { error: "同じリポジトリのクローンが進行中です。完了までお待ちください" },
          409
        );
      }
      cloneLocks.add(dest);
      lockedDest = dest;
      if (!existsSync(dest)) {
        // 同じ親ディレクトリの一時ディレクトリへ clone し、成功時だけ rename で確定する。
        // 失敗・タイムアウトで不完全な dest が「クローン済み」と判定されるのを防ぐ。
        const tmpDest = join(wsDir, `.clone-${randomUUID()}`);
        const markerPath = cloneOwnerMarkerPath(tmpDest);
        activeCloneTempDirs.add(tmpDest);
        try {
          await writeFile(
            markerPath,
            JSON.stringify({
              app: CLONE_OWNER_APP,
              pid: process.pid,
              startedAt: Date.now(),
            }),
            "utf8"
          );
          await execManaged(
            "git",
            [
              "-c",
              "protocol.ext.allow=never",
              "clone",
              "--depth",
              "1",
              "--",
              repo,
              tmpDest,
            ],
            {
              cwd: wsDir,
              env: buildChildEnv({
                GIT_ALLOW_PROTOCOL: "https:ssh",
                GIT_TERMINAL_PROMPT: "0",
              }),
              maxBuffer: 8 * 1024 * 1024,
              timeout: GIT_CLONE_TIMEOUT_MS,
            }
          );
          await rename(tmpDest, dest);
          await rm(markerPath, { force: true }).catch(() => {});
        } catch (e) {
          const dirRemoved = await rm(tmpDest, { recursive: true, force: true })
            .then(() => true)
            .catch(() => false);
          if (dirRemoved) {
            await rm(markerPath, { force: true }).catch(() => {});
          }
          throw e;
        } finally {
          activeCloneTempDirs.delete(tmpDest);
        }
      } else {
        if (!existsSync(join(dest, ".git"))) {
          throw new Error(
            `Clone先が既に存在しますがGitリポジトリではありません: workspaces/${basename(dest)}`
          );
        }
        const { stdout } = await pExecFile(
          "git",
          ["remote", "get-url", "origin"],
          {
            cwd: dest,
            env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
            timeout: 15_000,
            windowsHide: true,
          }
        );
        if (stdout.trim() !== repo) {
          throw new Error(`Clone先のoriginが要求URLと一致しません: workspaces/${basename(dest)}`);
        }
      }
      clonedRoot = dest;
      // packageManager/lockfileを尊重し、cloneしたコードのlifecycle scriptは実行しない。
      if (existsSync(join(dest, "package.json"))) {
        const packageManager = detectPackageManager(dest);
        const installPlan = packageInstallPlan(packageManager);
        const { command, args, detached: _detached, ...spawnOptions } =
          prepareCommandInvocation(installPlan.command, installPlan.args);
        if (!hasInstalledDependencies(dest, packageManager.name)) {
          await execManaged(command, args, {
            ...spawnOptions,
            cwd: dest,
            env: buildChildEnv({
              CI: "1",
              YARN_ENABLE_SCRIPTS: "false",
            }),
            maxBuffer: 32 * 1024 * 1024,
            timeout: PACKAGE_INSTALL_TIMEOUT_MS,
          }).catch((e: any) => {
            installError = `${packageManager.name}: ${String(
              e?.stderr || e?.message || e
            )}`
              .split("\n")
              .slice(-8)
              .join("\n");
          });
        }
      }
      const info = await switchProject(dest, runCommand);
      return c.json(
        installError
          ? {
              info,
              warning: `依存関係のインストールに失敗した可能性があります:\n${installError}`,
            }
          : { info }
      );
    } catch (e) {
      // clone 後の起動失敗は、monorepo のサブアプリを選べるように clone 先も返す
      const cloned = clonedRoot ? { cloneRoot: clonedRoot } : {};
      if (installError) {
        return c.json(
          {
            error: `依存関係のインストールに失敗した可能性があります:\n${installError}\n---\n起動エラー: ${String(
              (e as Error)?.message ?? e
            )}`,
            ...cloned,
          },
          500
        );
      }
      if (e instanceof WriteTargetRejectedError) return serverError(c, e);
      return c.json({ ...serverErrorPayload(c, e), ...cloned }, 500);
    } finally {
      if (lockedDest) cloneLocks.delete(lockedDest);
    }
  });

  api.post("/project/start", async (c) => {
    try {
      return c.json({ info: await startProject() });
    } catch (e) {
      return serverError(c, e);
    }
  });

  api.post("/project/stop", async (c) => {
    await stopProject();
    ensureStoresForCurrentRoot();
    return c.json({ info: getInfo() });
  });
}
