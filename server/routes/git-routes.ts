import { buildChildEnv } from "../lib/child-env.ts";
import { GitRequestError } from "../lib/git-error.ts";
import { getBefore, getRoot, resyncBefore } from "../lib/state.ts";
import {
  ensureStoresForCurrentRoot,
  readJsonBody,
  readRegularFileBounded,
  rejectDuringSwitch,
  serverError,
  type ApiAppEnv,
  withHistoryLock,
} from "./api-shared.ts";
import {
  GIT_OPERATION_TIMEOUT_MS,
  discardGitFile,
  gitBody,
  gitDiff,
  gitEntries,
  gitError,
  gitHead,
  gitOperationInProgress,
  gitPathspec,
  gitRoot,
  hasSelectedStagedChanges,
  hasStagedGitChanges,
  normalizeCommitMessage,
  pExecFile,
  parseGitStatusLines,
  runGitWrite,
  selectedGitFiles,
  validateGitFile,
  validateGitRoot,
} from "./git-helpers.ts";
import { checkExpectedRoot, parseExpectedRoot } from "./project-paths.ts";
import type { Hono } from "hono";

export function registerGitRoutes(api: Hono<ApiAppEnv>): void {
  api.get("/git/diff", async c => {
    try {
      const file = c.req.query("file");
      validateGitFile(file);
      const switching = rejectDuringSwitch(c);
      if (switching) return switching;
      return c.json(await gitDiff(gitRoot(c.req.query("expectedRoot")), file, readRegularFileBounded));
    } catch (error) {
      return gitError(c, error, serverError);
    }
  });

  api.post("/git/discard", async c => {
    const entryRoot = getRoot();
    try {
      const body = await gitBody(c, readJsonBody);
      if (body instanceof Response) return body;
      const { file, expectedRoot, confirm } = body;
      validateGitFile(file);
      validateGitRoot(expectedRoot);
      if (confirm !== true) throw new GitRequestError(400, "CONFIRM_REQUIRED", "破棄の確認が必要です。");
      const switching = rejectDuringSwitch(c);
      if (switching) return switching;
      return await withHistoryLock(async () => {
        ensureStoresForCurrentRoot();
        return c.json(await discardGitFile(gitRoot(expectedRoot, entryRoot), file));
      });
    } catch (error) {
      return gitError(c, error, serverError);
    }
  });

  api.post("/git/resync-before", async c => {
    try {
      const body = await gitBody(c, readJsonBody);
      if (body instanceof Response) return body;
      validateGitRoot(body.expectedRoot);
      const switching = rejectDuringSwitch(c);
      if (switching) return switching;
      return c.json(await resyncBefore(body.expectedRoot));
    } catch (error) {
      return gitError(c, error, serverError);
    }
  });

  api.get("/git/status", async (c) => {
    const root = getRoot();
    if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
    try {
      const pathspec = await gitPathspec(root);
      const { stdout } = await pExecFile(
        "git",
        ["-c", "core.quotepath=false", "status", "--porcelain", ...pathspec],
        {
          cwd: root,
          env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
          timeout: GIT_OPERATION_TIMEOUT_MS,
          windowsHide: true,
          encoding: "buffer",
        }
      );
      const before = getBefore();
      const [entries, head, beforeHead] = await Promise.all([
        // -uall が出力上限を超えても従来の changes は表示専用で返す。
        gitEntries(root, pathspec).catch(() => undefined),
        gitHead(root),
        before?.mode === "worktree" && before.root === root ? gitHead(before.dir) : null,
      ]);
      return c.json({ changes: parseGitStatusLines(stdout), entries, head, beforeHead });
    } catch (e) {
      return serverError(c, e);
    }
  });

  api.post("/git/commit", async (c) => {
    const entryRoot = getRoot();
    const body = await readJsonBody<{ message: string; expectedRoot?: unknown; files?: unknown }>(c);
    if (body instanceof Response) return body;
    const parsedExpectedRoot = parseExpectedRoot(body.expectedRoot);
    if (!parsedExpectedRoot.ok) {
      return c.json({ error: parsedExpectedRoot.error }, 400);
    }
    const { message } = body;
    const commitMessage = normalizeCommitMessage(message);
    if (!commitMessage.ok) return c.json({ error: commitMessage.error }, 400);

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
      if (mismatch) return c.json({ error: mismatch.error }, 409);
      if (!root) return c.json({ error: "プロジェクト未オープン" }, 400);
      try {
        const selected = body.files !== undefined ? await selectedGitFiles(root, body.files) : undefined;
        const pathspec = selected ? [] : await gitPathspec(root);
        // サブディレクトリから pathspec 付きでコミットするとマージ等を完了できず、範囲外の
        // 解決結果も扱えないため、git add の前に止める(副作用なし)。
        if ((selected || pathspec.length > 0) && (await gitOperationInProgress(root))) {
          if (selected) return c.json({ error: "マージなどの Git 操作中は部分コミットできません。" }, 409);
          return c.json(
            {
              error:
                "親リポジトリでマージ(または cherry-pick・revert・rebase)が進行中のため、サブディレクトリからはコミットできません。リポジトリ直下で完了してください。",
            },
            409
          );
        }
        if (selected) {
          if (selected.toStage.size) await runGitWrite(root, ["add"], selected.toStage);
          // 空の commitPaths では diff も commit も実行しない。
          if (!(await hasSelectedStagedChanges(root, selected.commitPaths)))
            return c.json({ error: "コミットする変更がありません" }, 409);
        } else {
          await runGitWrite(root, ["add", "-A", ...pathspec]);
          if (!(await hasStagedGitChanges(root, pathspec))) {
            // マージ結果が HEAD と同じ場合も、リポジトリ直下ならマージを完了できる。
            const isRootMerge =
              pathspec.length === 0 && (await gitOperationInProgress(root, ["MERGE_HEAD"]));
            if (!isRootMerge) return c.json({ error: "コミットする変更がありません" }, 409);
          }
        }
        await runGitWrite(root, ["commit", "--no-gpg-sign", "-m", commitMessage.message, ...pathspec], selected?.commitPaths);
        return c.json({ ok: true });
      } catch (e) {
        return e instanceof GitRequestError ? gitError(c, e, serverError) : serverError(c, e);
      }
    });
  });
}
