import { lstatSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { isInsideRoot, isProtectedPath } from "../path-policy.ts";
import { getPreviewParentOrigins } from "../preview-origins.ts";
import { startProxy, type ProxyHandle } from "../proxy.ts";
import { findFreePort, killGroup, signalGroup, startTarget, type RunningTarget } from "../runner.ts";
import { copySnapshot, isPidAlive, makeTempDir } from "../worktree.ts";
import { withBom } from "./text-format.ts";

interface PreviewRequest {
  proposalId: string;
  root: string;
  files: readonly { relFile: string; proposed: string; hadBom?: boolean }[];
  framework: string;
  overrideCommand?: string | null;
}

interface Preview {
  dir: string;
  proposalId: string;
  target?: RunningTarget;
  proxy?: ProxyHandle;
}

let lifecycle: Promise<unknown> = Promise.resolve();
let current: Preview | undefined;
let generation = 0;
let inFlight: { proposalId: string; controller: AbortController } | undefined;

// Invalidate queued starts and wake the runner before waiting on lifecycle.
function cancelStartup() {
  generation++;
  inFlight?.controller.abort();
  inFlight = undefined;
}

function serialize<T>(operation: () => Promise<T>) {
  const run = lifecycle.then(operation, operation);
  lifecycle = run.catch(() => {});
  return run;
}

export class PreviewPathError extends Error {}

function checkedFile(root: string, relFile: string) {
  const parts = relFile.split(/[/\\]/);
  if (win32.isAbsolute(relFile) || parts.some(part => !part || part.startsWith(".") || part.includes(":")))
    throw new PreviewPathError("不正なプレビューパスです");
  const name = parts.at(-1)!;
  if (!/\.(tsx|jsx|vue|svelte|html?|css|scss|sass|less|svg)$/i.test(name) ||
      parts.some(part => /^(server|scripts?|build|config|api|vendor|venv|node_modules)[. ]*$/i.test(part)) ||
      /(^|\.)(config|server|scripts?|build)\./i.test(name)) {
    throw new PreviewPathError("承認前ライブプレビューは UI・スタイルファイルのみ対象です。設定・ビルド・サーバー・スクリプトの変更はプレビューできません。");
  }
  let file = root;
  for (const part of parts) {
    file = join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw new PreviewPathError("シンボリックリンクは編集できません");
  }
  if (!isInsideRoot(root, file) || isProtectedPath(root, file) || !lstatSync(file).isFile())
    throw new PreviewPathError("プレビュー対象外のファイルです");
  return file;
}

async function stopCurrent(preview = current) {
  if (!preview) return;
  await preview.proxy?.close().catch(() => {});
  if (preview.target) {
    try {
      await killGroup(preview.target.proc);
    } catch {
      signalGroup(preview.target.proc, "SIGKILL");
    }
  }
  if (current === preview) current = undefined;
  try {
    rmSync(preview.dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A locked cache file must not turn a successful apply into an API failure.
    console.warn("[UImaneger] Preview cleanup deferred until next startup");
  }
}

export async function stopProposalPreview(proposalId?: string) {
  const owner = inFlight?.proposalId ?? current?.proposalId;
  if (proposalId !== undefined && proposalId !== owner) return false;
  cancelStartup();
  await serialize(() => stopCurrent());
  return owner !== undefined;
}

const previewUrl = (port: number) => `http://localhost:${port}/`;

export function getProposalPreviewStatus() {
  return current?.proxy
    ? { active: true, proposalId: current.proposalId, previewUrl: previewUrl(current.proxy.port) }
    : { active: false, proposalId: null, previewUrl: null };
}

export function startProposalPreview(request: PreviewRequest) {
  cancelStartup();
  const runId = generation;
  const controller = new AbortController();
  const { signal } = controller;
  inFlight = { proposalId: request.proposalId, controller };
  return serialize(async () => {
    signal.throwIfAborted();
    await stopCurrent();
    signal.throwIfAborted();
    const { proposalId, files, framework, overrideCommand } = request;
    const root = realpathSync.native(request.root);
    if (root === realpathSync.native(tmpdir()) || isInsideRoot(root, tmpdir()))
      throw new Error("プロジェクト内には一時ディレクトリを作成できません");
    for (const file of files) checkedFile(root, file.relFile);
    const dir = makeTempDir("proposal-preview");
    const preview: Preview = { dir, proposalId };
    current = preview;
    try {
      copySnapshot(root, dir, undefined, true);
      for (const file of files) {
        writeFileSync(checkedFile(dir, file.relFile), withBom(file.proposed, !!file.hadBom));
      }
      const target = await startTarget(dir, await findFreePort(5180), {
        command: overrideCommand ?? undefined, framework, signal,
      });
      preview.target = target;
      signal.throwIfAborted();
      const proxyPort = await findFreePort(5280);
      signal.throwIfAborted();
      preview.proxy = await startProxy(target.port, proxyPort, target.host, {
        parentOrigins: getPreviewParentOrigins(), inspector: false,
      });
      signal.throwIfAborted();
      const port = preview.proxy.port;
      return { proposalId, previewUrl: previewUrl(port), port };
    } catch (error) {
      await stopCurrent(preview);
      throw error;
    }
  }).finally(() => {
    if (runId === generation) inFlight = undefined;
  });
}

export function cleanupProposalPreviewSync() {
  cancelStartup();
  if (!current) return;
  if (current.target) signalGroup(current.target.proc, "SIGKILL");
  void current.proxy?.close().catch(() => {});
  try {
    rmSync(current.dir, { recursive: true, force: true });
  } catch { /* retry on next startup */ }
  current = undefined;
}

export function sweepStaleProposalPreviewDirs() {
  try {
    for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
      const match = /^uim-proposal-preview-(\d+)-/.exec(entry.name);
      if (!entry.isDirectory() || !match || isPidAlive(Number(match[1]))) continue;
      try {
        rmSync(join(tmpdir(), entry.name), { recursive: true, force: true });
      } catch { /* best effort */ }
    }
  } catch { /* tmpdir unavailable */ }
}
