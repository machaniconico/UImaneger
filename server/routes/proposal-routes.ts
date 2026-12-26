import { applySelectedHunks, createUnifiedDiff } from "../lib/diff.ts";
import {
  PreviewPathError,
  getProposalPreviewStatus,
  startProposalPreview,
  stopProposalPreview,
} from "../lib/edit/proposal-preview.ts";
import { withBom } from "../lib/edit/text-format.ts";
import { PROTECTED_PATH_ERROR, isProtectedPath } from "../lib/path-policy.ts";
import { getInfo, getOverrideCommand, getRoot } from "../lib/state.ts";
import { getStreamStatus } from "../lib/stream-session.ts";
import {
  PROJECT_SWITCHED_ERROR,
  RETARGETED_FILE_ERROR,
  StaleWriteError,
  atomicWrite,
  compareWithDisk,
  decodeEditableUtf8,
  describeFiles,
  editFailure,
  ensureStoresForCurrentRoot,
  inFlight,
  inRoot,
  isCurrentProject,
  isSameRealFile,
  pendingSwitches,
  projectEpoch,
  proposalStore,
  pruneProposals,
  pushHistory,
  pushUndo,
  readJsonBody,
  redoStack,
  rejectDuringSwitch,
  serverError,
  staleWriteMessage,
  type ApiAppEnv,
  type ProposalFile,
  type UndoEntry,
  undoStack,
  withFileLock,
  withFileLocks,
  withHistoryLock,
  writeFilesTransaction,
} from "./api-shared.ts";
import { storeFileProposal } from "./edit-generation.ts";
import { NOT_REGULAR_FILE_ERROR } from "./git-helpers.ts";
import { checkExpectedRoot, isSameProjectRoot, parseExpectedRoot } from "./project-paths.ts";
import type { Context, Hono } from "hono";
import { randomUUID } from "node:crypto";

function pendingProposal(c: Context, body: Record<string, unknown>, epoch: number, preview = false) {
  const { proposalId, expectedRoot } = body;
  if (typeof proposalId !== "string" || !proposalId ||
      typeof expectedRoot !== "string" || !expectedRoot.trim())
    return c.json({ error: "proposalId と expectedRoot が必要です" }, 400);
  const root = getRoot();
  if (!root || pendingSwitches || !isCurrentProject(root, epoch) || checkExpectedRoot(root, expectedRoot))
    return c.json(editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR), 409);
  if (preview) {
    const info = getInfo();
    if (info?.platform !== "web" || info.previewMode !== "iframe" || getStreamStatus().connected)
      return c.json({ error: "Web の iframe プレビューでのみ利用できます" }, 400);
  }
  pruneProposals();
  const parent = proposalStore.get(proposalId);
  if (!parent)
    return c.json(editFailure("PROPOSAL_EXPIRED", "提案が見つかりません (期限切れまたは未存在)。"), 404);
  if (!isSameProjectRoot(root, parent.expectedRoot))
    return c.json(editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR), 409);
  if (inFlight.has(proposalId)) return c.json({ error: "この提案は現在処理中です。" }, 409);

  return { parent, root, proposalId };
}

export function registerProposalRoutes(api: Hono<ApiAppEnv>): void {
  api.get("/edit/proposal-preview", c => c.json(getProposalPreviewStatus()));

  api.delete("/edit/proposal-preview", async c => {
    const stopped = await stopProposalPreview(c.req.query("proposalId"));
    return c.json({ ok: true, stopped });
  });

  api.post("/edit/proposal-preview", async c => {
    ensureStoresForCurrentRoot();
    const epoch = projectEpoch;
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const pending = pendingProposal(c, body, epoch, true);
    if (pending instanceof Response) return pending;
    const { parent, root, proposalId } = pending;
    try {
      const preview = await startProposalPreview({
        proposalId, root, files: parent.files ?? [parent],
        framework: getInfo()!.framework, overrideCommand: getOverrideCommand(),
      });
      if (pendingSwitches || !isCurrentProject(root, epoch))
        return c.json(editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR), 409);
      return c.json({ ok: true, ...preview });
    } catch (error) {
      if (error instanceof PreviewPathError) return c.json({ error: error.message }, 400);
      if (error instanceof Error && error.name === "AbortError")
        return c.json({ error: "プレビューの起動をキャンセルしました。" }, 409);
      return serverError(c, error, parent.relFile);
    }
  });

  api.post("/edit/derive", async (c) => {
    ensureStoresForCurrentRoot();
    const epoch = projectEpoch;
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const pending = pendingProposal(c, body, epoch);
    if (pending instanceof Response) return pending;
    const { parent } = pending;
    const { selections } = body;
    const sources = parent.files ?? [parent];
    if (!Array.isArray(selections) || !selections.length || selections.length > sources.length)
      return c.json({ error: "selections の件数が不正です" }, 400);
    const chosen = new Map<ProposalFile, number[] | undefined>();
    for (const selection of selections) {
      const { file, include, hunkIndices } = selection ?? {};
      const source = sources.find(f => f.relFile === file || f.file === file);
      if (!source || chosen.has(source) || (include !== undefined && typeof include !== "boolean") ||
          (hunkIndices !== undefined && (!Array.isArray(hunkIndices) ||
            !hunkIndices.every(i => Number.isSafeInteger(i) && i >= 0))))
        return c.json({ error: "未承認のファイルまたは不正な選択です" }, 400);
      chosen.set(source, include === false ? [] : hunkIndices);
    }

    const files: ProposalFile[] = [];
    const diffs = new Map<string, string>();
    for (const source of sources) {
      const indices = chosen.get(source);
      if (!chosen.has(source) || indices?.length === 0) continue;
      const { file, realFile, relFile, originalBytes } = source;
      const decoded = decodeEditableUtf8(originalBytes);
      if (!decoded.ok) return c.json({ error: decoded.error }, 400);
      const { text: original, hadBom } = decoded;
      const full = createUnifiedDiff(original, source.proposed);
      if (!full) continue;
      const selected = indices ?? Array.from(full.matchAll(/\n@@ -/g), (_, i) => i);
      let proposed: string;
      try {
        proposed = applySelectedHunks(original, full, selected);
      } catch {
        return c.json({ error: "ハンクの指定または差分が不正です" }, 400);
      }
      const diff = createUnifiedDiff(original, proposed, relFile);
      if (!diff) continue;
      if (!proposed.trim() && original.trim())
        return c.json(editFailure("INVALID_OUTPUT", "部分適用でファイルが空になります"), 400);
      files.push({ file, realFile, relFile, originalBytes, original, hadBom, proposed });
      diffs.set(relFile, diff);
    }
    if (!files.length) return c.json({ error: "変更が選択されていません" }, 400);
    const result = storeFileProposal(parent.expectedRoot, files, diffs, {
      sentContext: parent.sentContext,
      instruction: parent.instruction, confidence: parent.confidence, multi: !!parent.files, line: parent.line,
    });
    if (!result.ok) return c.json(result, result.status ?? 400);
    return c.json({ ...result, partial: true });
  });

  /** 提案を適用: ここで初めてファイルを書き、直前内容を undo スタックへ。 */
  api.post("/edit/apply", async (c) => {
    const entryRoot = getRoot();
    const body = await readJsonBody<{ proposalId: string; expectedRoot?: unknown }>(c);
    if (body instanceof Response) return body;
    const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
    const { proposalId } = body;
    if (!proposalId)
      return c.json({ error: "proposalId が必要です" }, 400);

    const switching = rejectDuringSwitch(c);
    if (switching) return switching;
    return withHistoryLock(async () => {
      ensureStoresForCurrentRoot();
      const root = getRoot();
      const mismatch = checkExpectedRoot(
        root,
        parsedExpectedRoot.expectedRoot,
        entryRoot
      );
      if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
      if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
      const epoch = projectEpoch;
      pruneProposals();

      const p = proposalStore.get(proposalId);
      if (!p)
        return c.json(
          editFailure("PROPOSAL_EXPIRED", "提案が見つかりません (期限切れまたは未存在)。"),
          404
        );
      // 複数ファイル提案は全ファイルの範囲・保護パスを書き込み前にまとめて検査する
      for (const target of p.files ?? [p]) {
        if (!inRoot(root, target.file))
          return c.json({ error: "解決先がプロジェクト範囲外" }, 403);
        if (isProtectedPath(root, target.file))
          return c.json({ error: PROTECTED_PATH_ERROR }, 403);
      }
      if (inFlight.has(proposalId))
        return c.json({ error: "この提案は現在処理中です。" }, 409);
      inFlight.add(proposalId);

      try {
        if (p.files) {
          const files = p.files;
          return await withFileLocks(
            files.map((f) => f.realFile),
            async () => {
              const result = await writeFilesTransaction(
                root,
                files.map((f) => ({
                  file: f.file,
                  relFile: f.relFile,
                  realFile: f.realFile,
                  expected: f.originalBytes,
                  next: withBom(f.proposed, f.hadBom),
                  revert: f.originalBytes,
                })),
                {
                  staleError: "ファイルが変更されています。再提案してください。",
                  isCurrent: () => isCurrentProject(root, epoch),
                }
              );
              if (!result.ok) {
                const { status, ...failure } = result;
                return c.json(failure, status);
              }
              if (!isCurrentProject(root, epoch)) {
                return c.json(editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR), 409);
              }
              const relFiles = files.map((f) => f.relFile);
              const summary = `${relFiles.length} ファイルを適用しました（${relFiles.join(", ")}）。`;
              proposalStore.delete(proposalId);
              redoStack.splice(0);
              const change: UndoEntry = {
                file: p.file,
                relFile: p.relFile,
                realFile: p.realFile,
                previousContent: p.originalBytes.toString("utf8"),
                appliedContent: withBom(p.proposed, p.hadBom),
                proposalId,
                files: files.map((f) => ({
                  file: f.file,
                  relFile: f.relFile,
                  realFile: f.realFile,
                  previousContent: f.originalBytes.toString("utf8"),
                  appliedContent: withBom(f.proposed, f.hadBom),
                })),
              };
              pushUndo(change);
              pushHistory(root, change, {
                id: randomUUID(),
                relFile: describeFiles(relFiles),
                relFiles,
                summary,
                instruction: p.instruction,
                appliedAt: new Date().toISOString(),
                kind: "apply",
              });
              await stopProposalPreview();
              return c.json({
                ok: true,
                file: p.file,
                relFile: p.relFile,
                relFiles,
                line: p.line,
                summary,
                undoDepth: undoStack.length,
              });
            }
          );
        }
        return await withFileLock(p.file, async () => {
          // 提案時の実体と違う(同一内容の別ファイルへの symlink 差し替え等)なら内容照合の前に拒否する
          if (!isSameRealFile(p.file, p.realFile)) {
            return c.json(editFailure("STALE_PROPOSAL", RETARGETED_FILE_ERROR), 409);
          }
          const diskState = await compareWithDisk(p.file, p.originalBytes);
          if (diskState === "not-regular") {
            return c.json(editFailure("STALE_PROPOSAL", NOT_REGULAR_FILE_ERROR), 409);
          }
          if (diskState === "different") {
            return c.json(
              editFailure("STALE_PROPOSAL", "ファイルが変更されています。再提案してください。"),
              409
            );
          }
          if (!isCurrentProject(root, epoch)) {
            return c.json(
              editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
              409
            );
          }
          const before = p.originalBytes.toString("utf8");
          const appliedContent = withBom(p.proposed, p.hadBom);
          try {
            await atomicWrite(p.file, appliedContent, root, {
              expected: p.originalBytes,
              expectedTarget: p.realFile,
            });
          } catch (e) {
            if (!(e instanceof StaleWriteError)) throw e;
            return c.json(
              editFailure("STALE_PROPOSAL", staleWriteMessage(e, "ファイルが変更されています。再提案してください。")),
              409
            );
          }
          if (!isCurrentProject(root, epoch)) {
            return c.json(
              editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
              409
            );
          }
          // 同期区間内なので順序は挙動に影響しない。バイト上限判定で適用済み提案・破棄予定の redo を計上しない。
          proposalStore.delete(proposalId);
          redoStack.splice(0);
          const change: UndoEntry = {
            file: p.file,
            relFile: p.relFile,
            realFile: p.realFile,
            previousContent: before,
            appliedContent,
            proposalId,
          };
          pushUndo(change);
          pushHistory(root, change, {
            id: randomUUID(),
            relFile: p.relFile,
            summary: `${p.relFile} を適用しました。`,
            instruction: p.instruction,
            appliedAt: new Date().toISOString(),
            kind: "apply",
          });
          await stopProposalPreview();
          return c.json({
            ok: true,
            file: p.file,
            relFile: p.relFile,
            line: p.line,
            summary: `${p.relFile} を適用しました。`,
            undoDepth: undoStack.length,
          });
        });
      } catch (e) {
        return serverError(c, e, p.relFile);
      } finally {
        inFlight.delete(proposalId);
      }
    });
  });

  /** 提案を破棄。 */
  api.post("/edit/reject", async (c) => {
    const entryRoot = getRoot();
    ensureStoresForCurrentRoot();
    const body = await readJsonBody<{ proposalId: string; expectedRoot?: unknown }>(c);
    if (body instanceof Response) return body;
    const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
    const { proposalId } = body;
    if (!proposalId)
      return c.json({ error: "proposalId が必要です" }, 400);
    const mismatch = checkExpectedRoot(
      getRoot(),
      parsedExpectedRoot.expectedRoot,
      entryRoot
    );
    if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
    if (inFlight.has(proposalId))
      return c.json({ error: "この提案は現在処理中です。" }, 409);
    pruneProposals();
    const deleted = proposalStore.delete(proposalId);
    await stopProposalPreview();
    if (!deleted)
      return c.json(editFailure("PROPOSAL_EXPIRED", "提案が見つかりません。"), 404);
    return c.json({ ok: true });
  });
}
