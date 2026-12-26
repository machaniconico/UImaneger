import {
  CheckpointValidationError,
  createCheckpoint,
  deleteCheckpoint,
  getCheckpoint,
  isCheckpointValid,
  listCheckpoints,
} from "../lib/edit/checkpoint-store.ts";
import { collectEditContext } from "../lib/edit/context-collector.ts";
import { readHistory } from "../lib/edit/history-store.ts";
import {
  RecipeValidationError,
  addUserRecipe,
  deleteUserRecipe,
  listRecipes,
} from "../lib/edit/recipe-store.ts";
import { PROTECTED_PATH_ERROR, isProtectedPath } from "../lib/path-policy.ts";
import { getRoot } from "../lib/state.ts";
import {
  PROJECT_SWITCHED_ERROR,
  RETARGETED_FILE_ERROR,
  StaleWriteError,
  atomicWrite,
  compareWithDisk,
  describeFiles,
  editFailure,
  ensureStoresForCurrentRoot,
  historyLog,
  inFlight,
  inRoot,
  isCurrentProject,
  isSameRealFile,
  projectEpoch,
  pushHistory,
  pushRedo,
  pushUndo,
  readJsonBody,
  readOptionalJsonBody,
  redoStack,
  rejectDuringSwitch,
  serverError,
  staleWriteMessage,
  type ApiAppEnv,
  type FileWrite,
  type UndoEntry,
  undoStack,
  withFileLock,
  withFileLocks,
  withHistoryLock,
  writeFilesTransaction,
} from "./api-shared.ts";
import { NOT_REGULAR_FILE_ERROR } from "./git-helpers.ts";
import { checkExpectedRoot, parseExpectedRoot } from "./project-paths.ts";
import type { Context, Hono } from "hono";
import { randomUUID } from "node:crypto";

function recordUndo(root: string, entry: UndoEntry) {
  const relFiles = entry.files?.map(f => f.relFile);
  undoStack.pop();
  pushRedo(entry);
  pushHistory(root, entry, {
    id: randomUUID(),
    relFile: relFiles ? describeFiles(relFiles) : entry.relFile,
    ...(relFiles && { relFiles }),
    appliedAt: new Date().toISOString(),
    kind: "undo",
  });
}

async function withCheckpointLock(
  c: Context,
  run: (root: string, body: Record<string, unknown>) => Response | Promise<Response>
) {
  const entryRoot = getRoot();
  const body = await readOptionalJsonBody<Record<string, unknown>>(c);
  if (body instanceof Response) return body;
  const parsed = parseExpectedRoot(body.expectedRoot);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const switching = rejectDuringSwitch(c);
  if (switching) return switching;
  return withHistoryLock(async () => {
    ensureStoresForCurrentRoot();
    const root = getRoot();
    const mismatch = checkExpectedRoot(root, parsed.expectedRoot, entryRoot);
    if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    try {
      return await run(root, body);
    } catch (e) {
      if (e instanceof CheckpointValidationError) return c.json({ error: e.message }, 400);
      return serverError(c, e);
    }
  });
}

const checkpointMissing = { error: "チェックポイントが見つかりません。" };

export function registerCheckpointRoutes(api: Hono<ApiAppEnv>): void {
  api.get("/edit/checkpoints", (c) => {
    ensureStoresForCurrentRoot();
    const mismatch = checkExpectedRoot(getRoot(), c.req.query("expectedRoot"));
    if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
    return c.json({ checkpoints: listCheckpoints() });
  });

  api.post("/edit/checkpoints", c => withCheckpointLock(c, (_, body) =>
    c.json({ ok: true, checkpoint: createCheckpoint(body.label, undoStack) }, 201)
  ));

  api.delete("/edit/checkpoints/:id", c => withCheckpointLock(c, () =>
    deleteCheckpoint(c.req.param("id")) ? c.json({ ok: true }) : c.json(checkpointMissing, 404)
  ));

  api.post("/edit/checkpoints/:id/restore", c => withCheckpointLock(c, async root => {
    const cp = getCheckpoint(c.req.param("id"));
    if (!cp) return c.json(checkpointMissing, 404);
    const stale = (error: string) => c.json(editFailure("STALE_CHECKPOINT", error), 409);
    if (!isCheckpointValid(cp, undoStack))
      return stale("編集履歴が変わったため、このチェックポイントには復元できません。");

    const epoch = projectEpoch;
    const entries = undoStack.slice(cp.undoDepth).reverse();
    const writes = new Map<string, FileWrite>();
    // 最新の適用内容を照合・失敗時の復帰用に保持し、書き込み先の内容だけを遡る。
    for (const entry of entries) {
      for (const f of entry.files ?? [entry]) {
        const write = writes.get(f.realFile);
        if (write) {
          if (write.file !== f.file || write.next !== f.appliedContent)
            return stale("編集の途中でファイルが変更されたため復元できません。");
          write.next = f.previousContent;
        } else {
          writes.set(f.realFile, {
            file: f.file, realFile: f.realFile, relFile: f.relFile,
            expected: Buffer.from(f.appliedContent), revert: f.appliedContent, next: f.previousContent,
          });
        }
      }
    }
    return withFileLocks([...writes.keys()], async () => {
      const result = await writeFilesTransaction(root, [...writes.values()], {
        staleError: "適用後にファイルが変更されたため復元できません。",
        isCurrent: () => isCurrentProject(root, epoch),
      });
      if (!result.ok) {
        if (result.code === "STALE_PROPOSAL") return stale(result.error);
        const { status, ...failure } = result;
        return c.json(failure, status);
      }
      if (!isCurrentProject(root, epoch))
        return c.json(editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR), 409);
      for (const entry of entries) recordUndo(root, entry);
      return c.json({
        ok: true, restoredSteps: entries.length, undoDepth: undoStack.length, redoDepth: redoStack.length,
      });
    });
  }));

  /** 最後の適用を取り消す。 */
  api.post("/edit/undo", async (c) => {
    const entryRoot = getRoot();
    const body = await readOptionalJsonBody<{ expectedRoot?: unknown }>(c);
    if (body instanceof Response) return body;
    const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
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
      const entry = undoStack.at(-1);
      if (!entry)
        return c.json({ error: "元に戻せる適用がありません。" }, 404);
      if (inFlight.has(entry.proposalId))
        return c.json({ error: "この提案は現在処理中です。" }, 409);
      for (const target of entry.files ?? [entry]) {
        if (!inRoot(root, target.file))
          return c.json({ error: "対象がプロジェクト範囲外" }, 403);
        if (isProtectedPath(root, target.file))
          return c.json({ error: PROTECTED_PATH_ERROR }, 403);
      }
      inFlight.add(entry.proposalId);
      try {
        if (entry.files) {
          const files = entry.files;
          return await withFileLocks(
            files.map((f) => f.realFile),
            async () => {
              const result = await writeFilesTransaction(
                root,
                files.map((f) => ({
                  file: f.file,
                  relFile: f.relFile,
                  realFile: f.realFile,
                  expected: Buffer.from(f.appliedContent, "utf8"),
                  next: f.previousContent,
                  revert: f.appliedContent,
                })),
                {
                  staleError: "適用後にファイルが変更されているため取り消せません。",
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
              recordUndo(root, entry);
              return c.json({
                ok: true,
                file: entry.file,
                relFile: entry.relFile,
                relFiles,
                summary: `${relFiles.length} ファイルの適用を取り消しました（${relFiles.join(", ")}）。`,
                undoDepth: undoStack.length,
                redoDepth: redoStack.length,
              });
            }
          );
        }
        return await withFileLock(entry.file, async () => {
          // 提案時の実体と違う(同一内容の別ファイルへの symlink 差し替え等)なら内容照合の前に拒否する
          if (!isSameRealFile(entry.file, entry.realFile)) {
            return c.json(editFailure("STALE_PROPOSAL", RETARGETED_FILE_ERROR), 409);
          }
          const diskState = await compareWithDisk(
            entry.file,
            Buffer.from(entry.appliedContent, "utf8")
          );
          if (diskState === "not-regular") {
            return c.json(editFailure("STALE_PROPOSAL", NOT_REGULAR_FILE_ERROR), 409);
          }
          if (diskState === "different") {
            return c.json(
              editFailure("STALE_PROPOSAL", "適用後にファイルが変更されているため取り消せません。"),
              409
            );
          }
          if (!isCurrentProject(root, epoch)) {
            return c.json(
              editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
              409
            );
          }
          try {
            await atomicWrite(entry.file, entry.previousContent, root, {
              expected: Buffer.from(entry.appliedContent, "utf8"),
              expectedTarget: entry.realFile,
            });
          } catch (e) {
            if (!(e instanceof StaleWriteError)) throw e;
            return c.json(
              editFailure("STALE_PROPOSAL", staleWriteMessage(e, "適用後にファイルが変更されているため取り消せません。")),
              409
            );
          }
          if (!isCurrentProject(root, epoch)) {
            return c.json(
              editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
              409
            );
          }
          recordUndo(root, entry);
          return c.json({
            ok: true,
            file: entry.file,
            relFile: entry.relFile,
            summary: `${entry.relFile} の適用を取り消しました。`,
            undoDepth: undoStack.length,
            redoDepth: redoStack.length,
          });
        });
      } catch (e) {
        return serverError(c, e, entry.relFile);
      } finally {
        inFlight.delete(entry.proposalId);
      }
    });
  });

  /** 最後に取り消した適用をやり直す。 */
  api.post("/edit/redo", async (c) => {
    const entryRoot = getRoot();
    const body = await readOptionalJsonBody<{ expectedRoot?: unknown }>(c);
    if (body instanceof Response) return body;
    const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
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
      const entry = redoStack.at(-1);
      if (!entry)
        return c.json({ error: "やり直せる取り消しがありません。" }, 404);
      if (inFlight.has(entry.proposalId))
        return c.json({ error: "この提案は現在処理中です。" }, 409);
      for (const target of entry.files ?? [entry]) {
        if (!inRoot(root, target.file))
          return c.json({ error: "対象がプロジェクト範囲外" }, 403);
        if (isProtectedPath(root, target.file))
          return c.json({ error: PROTECTED_PATH_ERROR }, 403);
      }
      inFlight.add(entry.proposalId);
      try {
        if (entry.files) {
          const files = entry.files;
          return await withFileLocks(
            files.map((f) => f.realFile),
            async () => {
              const result = await writeFilesTransaction(
                root,
                files.map((f) => ({
                  file: f.file,
                  relFile: f.relFile,
                  realFile: f.realFile,
                  expected: Buffer.from(f.previousContent, "utf8"),
                  next: f.appliedContent,
                  revert: f.previousContent,
                })),
                {
                  staleError:
                    "取り消し後にファイルが変更されているためやり直せません。",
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
              redoStack.pop();
              pushUndo(entry);
              pushHistory(root, entry, {
                id: randomUUID(),
                relFile: describeFiles(relFiles),
                relFiles,
                appliedAt: new Date().toISOString(),
                kind: "redo",
              });
              return c.json({
                ok: true,
                file: entry.file,
                relFile: entry.relFile,
                relFiles,
                summary: `${relFiles.length} ファイルをやり直しました（${relFiles.join(", ")}）。`,
                undoDepth: undoStack.length,
                redoDepth: redoStack.length,
              });
            }
          );
        }
        return await withFileLock(entry.file, async () => {
          // 提案時の実体と違う(同一内容の別ファイルへの symlink 差し替え等)なら内容照合の前に拒否する
          if (!isSameRealFile(entry.file, entry.realFile)) {
            return c.json(editFailure("STALE_PROPOSAL", RETARGETED_FILE_ERROR), 409);
          }
          const diskState = await compareWithDisk(
            entry.file,
            Buffer.from(entry.previousContent, "utf8")
          );
          if (diskState === "not-regular") {
            return c.json(editFailure("STALE_PROPOSAL", NOT_REGULAR_FILE_ERROR), 409);
          }
          if (diskState === "different") {
            return c.json(
              editFailure("STALE_PROPOSAL", "取り消し後にファイルが変更されているためやり直せません。"),
              409
            );
          }
          if (!isCurrentProject(root, epoch)) {
            return c.json(
              editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
              409
            );
          }
          try {
            await atomicWrite(entry.file, entry.appliedContent, root, {
              expected: Buffer.from(entry.previousContent, "utf8"),
              expectedTarget: entry.realFile,
            });
          } catch (e) {
            if (!(e instanceof StaleWriteError)) throw e;
            return c.json(
              editFailure("STALE_PROPOSAL", staleWriteMessage(e, "取り消し後にファイルが変更されているためやり直せません。")),
              409
            );
          }
          if (!isCurrentProject(root, epoch)) {
            return c.json(
              editFailure("PROJECT_CHANGED", PROJECT_SWITCHED_ERROR),
              409
            );
          }
          redoStack.pop();
          pushUndo(entry);
          pushHistory(root, entry, {
            id: randomUUID(),
            relFile: entry.relFile,
            appliedAt: new Date().toISOString(),
            kind: "redo",
          });
          return c.json({
            ok: true,
            file: entry.file,
            relFile: entry.relFile,
            summary: `${entry.relFile} をやり直しました。`,
            undoDepth: undoStack.length,
            redoDepth: redoStack.length,
          });
        });
      } catch (e) {
        return serverError(c, e, entry.relFile);
      } finally {
        inFlight.delete(entry.proposalId);
      }
    });
  });

  /** 編集履歴を新しい順で返す。 */
  api.get("/edit/recipes", c => {
    const root = getRoot();
    const mismatch = checkExpectedRoot(root, c.req.query("expectedRoot"));
    if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
    return c.json({ recipes: listRecipes(root) });
  });

  api.post("/edit/recipes", async c => {
    const input = await readJsonBody(c, 16 * 1024);
    if (input instanceof Response) return input;
    try {
      return c.json({ ok: true, recipe: addUserRecipe(input) }, 201);
    } catch (e) {
      if (e instanceof RecipeValidationError) return c.json({ error: e.message }, 400);
      return serverError(c, e);
    }
  });

  api.delete("/edit/recipes/:id", c => {
    try {
      if (!deleteUserRecipe(c.req.param("id"))) return c.json({ error: "レシピが見つかりません。" }, 404);
      return c.json({ ok: true });
    } catch (e) {
      return serverError(c, e);
    }
  });

  api.get("/edit/history", (c) => {
    ensureStoresForCurrentRoot();
    const root = getRoot();
    const merged = new Map([...historyLog].reverse().map(e => [e.id, { ...e }]));
    for (const e of root ? readHistory(root) : []) {
      const current = merged.get(e.id);
      if (!current) merged.set(e.id, { ...e, persisted: true });
      else current.diff ??= e.diff;
    }
    const history = [...merged.values()].sort((a,b) => b.appliedAt.localeCompare(a.appliedAt));
    return c.json({ history });
  });

  api.get("/edit/context", c => {
    const root = getRoot();
    const mismatch = checkExpectedRoot(root, c.req.query("expectedRoot"));
    if (mismatch) return c.json(editFailure("PROJECT_CHANGED", mismatch.error), 409);
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    const { conventions, attachedTokens } = collectEditContext(root, []).sentContext;
    return c.json({ conventions, attachedTokens });
  });
}
