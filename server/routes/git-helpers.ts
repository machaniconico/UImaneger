import type { Context } from "hono";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { buildChildEnv } from "../lib/child-env.ts";
import { createUnifiedDiff } from "../lib/diff.ts";
import { GitRequestError } from "../lib/git-error.ts";
import { isProtectedPath, PROTECTED_PATH_ERROR, realpathOrNearest } from "../lib/path-policy.ts";
import { getRoot } from "../lib/state.ts";
import { __limits, MAX_EDIT_FILE_BYTES } from "./api-limits.ts";
import { checkExpectedRoot, EXPECTED_ROOT_MISMATCH_ERROR, portableRelative } from "./project-paths.ts";

export const pExecFile = promisify(execFile);
const DEFAULT_COMMIT_MESSAGE = "UImaneger edit";
const COMMIT_MESSAGE_MAX_CHARS = 500;
export const GIT_OPERATION_TIMEOUT_MS = 30_000;
export const NOT_REGULAR_FILE_ERROR =
  "対象が通常ファイルではなくなっているため処理できません。";

export function normalizeCommitMessage(
  message: unknown
): { ok: true; message: string } | { ok: false; error: string } {
  if (message !== undefined && typeof message !== "string") {
    return { ok: false, error: "commit message は文字列である必要があります" };
  }
  const trimmed =
    typeof message === "string" ? message.trim().replace(/\r\n?/g, "\n") : "";
  const normalized = trimmed || DEFAULT_COMMIT_MESSAGE;
  if (normalized.length > COMMIT_MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      error: `commit message は ${COMMIT_MESSAGE_MAX_CHARS} 文字以内にしてください`,
    };
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalized)) {
    return { ok: false, error: "commit message に制御文字は使えません" };
  }
  return { ok: true, message: normalized };
}

export async function hasStagedGitChanges(
  root: string,
  pathspec: readonly string[],
  literal = false
): Promise<boolean> {
  try {
    await pExecFile("git", [...(literal ? ["--literal-pathspecs"] : []), "diff", "--cached", "--quiet", "--exit-code", ...pathspec], {
      cwd: root,
      env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
      timeout: GIT_OPERATION_TIMEOUT_MS,
      windowsHide: true,
    });
    return false;
  } catch (e) {
    if (Number((e as { code?: unknown }).code) === 1) return true;
    throw e;
  }
}

// --- git (MVP minimal) ---
// root が親リポジトリのサブディレクトリの場合は、status・add・ステージ判定・commit をすべて
// pathspec `-- .`(cwd=root)でプロジェクト内に限る。root がリポジトリ直下なら pathspec は
// 付けない(pathspec 付きの commit はマージの完了コミットを作れないため)。
export async function gitPathspec(root: string): Promise<readonly string[]> {
  const { stdout } = await pExecFile("git", ["rev-parse", "--show-prefix"], {
    cwd: root,
    env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
    timeout: GIT_OPERATION_TIMEOUT_MS,
    windowsHide: true,
  });
  return stdout.trim() === "" ? [] : ["--", "."];
}

// マージ・cherry-pick・revert・rebase の途中であることを示す git ディレクトリ内の名前。
const GIT_IN_PROGRESS_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
];

export async function gitOperationInProgress(
  root: string,
  markers: readonly string[] = GIT_IN_PROGRESS_MARKERS
): Promise<boolean> {
  const { stdout } = await pExecFile(
    "git",
    ["rev-parse", ...markers.flatMap((name) => ["--git-path", name])],
    {
      cwd: root,
      env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
      timeout: GIT_OPERATION_TIMEOUT_MS,
      windowsHide: true,
    }
  );
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .some((p) => existsSync(resolve(root, p)));
}
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export function decodeGitStatusLine(buf: Buffer): string {
  try {
    return utf8FatalDecoder.decode(buf);
  } catch {
    let out = "";
    for (const byte of buf) {
      if (byte < 0x20 || byte >= 0x7f) {
        out += `\\${byte.toString(8).padStart(3, "0")}`;
      } else {
        out += String.fromCharCode(byte);
      }
    }
    return out;
  }
}

export function parseGitStatusLines(stdout: Buffer): string[] {
  const changes: string[] = [];
  let start = 0;
  for (let i = 0; i <= stdout.length; i++) {
    if (i < stdout.length && stdout[i] !== 0x0a) continue;
    let end = i;
    if (end > start && stdout[end - 1] === 0x0d) end--;
    if (end > start) {
      changes.push(decodeGitStatusLine(stdout.subarray(start, end)));
    }
    start = i + 1;
  }
  return changes;
}

async function gitBytes(root: string, ...args: string[]) {
  const { stdout } = await pExecFile("git", ["--no-optional-locks", "--literal-pathspecs", ...args], {
    cwd: root, env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
    timeout: GIT_OPERATION_TIMEOUT_MS, windowsHide: true,
    encoding: "buffer", maxBuffer: __limits.gitMaxBuffer,
  });
  return stdout;
}

export async function gitHead(root: string) {
  try {
    return (await gitBytes(root, "rev-parse", "--verify", "HEAD^{commit}")).toString().trim();
  } catch {
    return null;
  }
}

export async function gitEntries(root: string, pathspec: readonly string[]) {
  const top = (await gitBytes(root, "rev-parse", "--show-toplevel")).toString().replace(/\r?\n$/, "");
  const data = await gitBytes(root, "status", "--porcelain=v1", "-z", "-uall", ...pathspec);
  const records = data.toString("latin1").split("\0");
  const base = realpathSync.native(root);
  // 不正 UTF-8 を置換文字に変換すると別の実在ファイルを指し得る。
  const relativePath = (raw: string) => {
    const bytes = Buffer.from(raw, "latin1");
    const path = bytes.toString();
    return bytes.equals(Buffer.from(path)) ? portableRelative(base, resolve(top, path)) : null;
  };
  const entries = [];
  for (let i = 0; i < records.length && records[i]; i++) {
    const code = records[i].slice(0, 2);
    const path = relativePath(records[i].slice(3));
    const origPath = /[RC]/.test(code) ? relativePath(records[++i]) ?? undefined : undefined;
    if (!path || path.startsWith("../") || isAbsolute(path)) continue;
    entries.push({ code, path, origPath, protected: isProtectedPath(root, resolve(root, path)) });
  }
  return entries;
}

export function validateGitFile(file: unknown): asserts file is string {
  if (typeof file !== "string" || !file || file.length > 4096 || /[\0\r\n]/.test(file) ||
      isAbsolute(file) || /^(?:[a-z]:|\\\\)/i.test(file) || normalize(file) === "." || normalize(file) === "." + sep) {
    throw new GitRequestError(400, "INVALID_FILE", "相対ファイル名を指定してください。");
  }
}

export function validateGitRoot(expected: unknown): asserts expected is string {
  if (typeof expected !== "string" || !expected.trim()) {
    throw new GitRequestError(400, "INVALID_EXPECTED_ROOT", "プロジェクトのルートを指定してください。");
  }
}

export function gitRoot(expected?: string, entryRoot?: string | null) {
  const root = getRoot();
  if (!root || !existsSync(root)) {
    throw new GitRequestError(400, "PROJECT_NOT_OPEN", "プロジェクト未オープン");
  }
  if (checkExpectedRoot(root, expected, entryRoot) || (entryRoot !== undefined && entryRoot !== root)) {
    throw new GitRequestError(409, "ROOT_MISMATCH", EXPECTED_ROOT_MISMATCH_ERROR);
  }
  return root;
}

export function checkedFileTarget(root: string, file: string) {
  const abs = resolve(root, file);
  const rel = portableRelative(root, abs);
  const outside = new GitRequestError(403, "OUT_OF_ROOT", "プロジェクト外のパスです。");
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw outside;
  if (isProtectedPath(root, abs)) throw new GitRequestError(403, "PROTECTED_PATH", PROTECTED_PATH_ERROR);
  const real = realpathOrNearest(abs);
  if (!real) throw outside;
  const base = realpathSync.native(root);
  const actual = portableRelative(base, real);
  if (actual === ".." || actual.startsWith("../") || isAbsolute(actual)) throw outside;
  // realpath は正規化や大小文字で表記が変わる。リンクは各要素自体で判定する。
  let current = root;
  let stat;
  for (const part of rel.split("/")) {
    current = join(current, part);
    stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break; // 親ごと削除された tracked ファイル
    if (stat.isSymbolicLink()) {
      throw new GitRequestError(403, "SYMLINK_REJECTED", "シンボリックリンクは操作できません。");
    }
  }
  return { abs, rel, real, stat };
}

async function classifyGitFile(root: string, file: string, discard: boolean) {
  const target = checkedFileTarget(root, file);
  const { rel, stat } = target;
  const head = await gitHead(root);
  if (!head) {
    if (!(await gitBytes(root, "rev-parse", "--is-inside-work-tree").catch(() => null))) {
      throw new GitRequestError(409, "NOT_GIT_REPO", "Git 管理外です。");
    }
    throw new GitRequestError(409, "NO_HEAD", "HEAD がありません。");
  }
  if (discard && await gitOperationInProgress(root)) {
    throw new GitRequestError(409, "GIT_OPERATION_IN_PROGRESS", "マージなどの Git 操作を完了してください。");
  }
  const pathspec = ["--", "./" + rel];
  const nonRegular = new GitRequestError(400, "NOT_REGULAR_FILE", NOT_REGULAR_FILE_ERROR);
  if (stat && !stat.isFile()) throw nonRegular;
  const tree = (await gitBytes(root, "ls-tree", "-lz", head, ...pathspec)).toString();
  const tab = tree.indexOf("\t");
  const header = tab < 0 ? "" : tree.slice(0, tab);
  const fields = header.split(" ");
  // ls-tree pads the size field with ASCII spaces.
  const padding = fields.slice(3, -1);
  const parts = [fields[0], fields[1], fields[2], fields[fields.length - 1]];
  const [mode, type, sha, size] = parts;
  const isHex = (value: string) => value.length > 0 && [...value].every(char =>
    (char >= "0" && char <= "9") || (char >= "a" && char <= "f"));
  const isDigits = (value: string) => value.length > 0 && [...value].every(char => char >= "0" && char <= "9");
  const blob: [string, string, string] | null = tab >= 0 && fields.length >= 4 &&
    padding.every(field => field === "") && parts.length === 4 &&
    (mode === "100644" || mode === "100755") && type === "blob" &&
    isHex(sha) && isDigits(size) ? [header + "\t", sha, size] : null;
  if (tree && !blob) throw nonRegular;
  const index = (await gitBytes(root, "ls-files", "-z", ...pathspec)).toString();
  // ディレクトリの一括復元や index からの一括削除を防止する。
  if (index && index.split("\0").some(path => path && path !== rel)) throw nonRegular;
  // tracked の差分には status を使わず、内容の取得前にサイズを判定する。
  const needsStatus = discard || (!blob && !index);
  const changed = needsStatus &&
    (await gitBytes(root, "status", "--porcelain=v1", "-z", "-uall", ...pathspec)).length > 0;
  if (!blob && !index && (!stat || (!changed && !discard))) {
    throw new GitRequestError(404, "FILE_NOT_FOUND", "ファイルが見つかりません。");
  }
  if (discard && !changed) throw new GitRequestError(409, "NO_CHANGES", "破棄できる変更がありません。");
  return { ...target, head, blob, index, pathspec };
}

export async function gitDiff(
  root: string,
  file: string,
  readRegularFileBounded: (file: string, maxBytes: number, root: string) => Promise<Buffer>
) {
  const { abs, rel, stat, blob, index } = await classifyGitFile(root, file, false);
  const kind = blob ? (stat ? "modified" : "deleted") : index ? "added" : "untracked";
  const result = { ok: true, file: rel, kind, binary: false, tooLarge: false, truncated: false, diff: "" };
  if ((stat?.size ?? 0) > MAX_EDIT_FILE_BYTES || (blob && Number(blob[2]) > MAX_EDIT_FILE_BYTES)) {
    return { ...result, tooLarge: true };
  }
  const original = blob ? await gitBytes(root, "cat-file", "blob", blob[1]) : Buffer.alloc(0);
  const current = stat ? await readRegularFileBounded(abs, MAX_EDIT_FILE_BYTES, root) : Buffer.alloc(0);
  if (blob && stat && original.equals(current) &&
      Boolean(stat.mode & 0o100) === blob[0].startsWith("100755")) result.kind = "unchanged";
  if ([original, current].some(buf => buf.subarray(0, 8000).includes(0))) return { ...result, binary: true };
  let before, after;
  try {
    before = utf8FatalDecoder.decode(original);
    after = utf8FatalDecoder.decode(current);
  } catch {
    return { ...result, binary: true };
  }
  if (before.replace(/\r\n?/g, "\n") === after.replace(/\r\n?/g, "\n")) return result;
  const diff = Buffer.from(createUnifiedDiff(before, after, rel));
  const limit = __limits.gitDiffMaxOutputBytes;
  if (diff.length <= limit) return { ...result, diff: diff.toString() };
  const prefix = diff.subarray(0, limit);
  return { ...result, truncated: true, diff: prefix.toString("utf8", 0, prefix.lastIndexOf(10) + 1) };
}

export async function discardGitFile(root: string, file: string) {
  const { abs, rel, real, stat, head, blob, index, pathspec } = await classifyGitFile(root, file, true);
  const assertTarget = () => {
    const now = checkedFileTarget(root, rel);
    if (now.real !== real || now.stat?.ino !== stat?.ino || (now.stat && !now.stat.isFile())) {
      throw new GitRequestError(403, "OUT_OF_ROOT", "対象ファイルが変わりました。");
    }
  };
  assertTarget();
  if (blob) {
    await gitBytes(root, "restore", "--source=" + head, "--staged", "--worktree", ...pathspec);
    return { ok: true, file: rel, action: "restored" };
  }
  if (index) await gitBytes(root, "rm", "--cached", "-f", ...pathspec);
  if (stat) {
    assertTarget();
    await unlink(abs);
  }
  return { ok: true, file: rel, action: "deleted" };
}

export async function gitBody(
  c: Context,
  readJsonBody: (c: Context) => Promise<Record<string, unknown> | Response>
) {
  const body = await readJsonBody(c);
  if (body instanceof Response && body.status === 400) {
    throw new GitRequestError(400, "INVALID_BODY", "JSON オブジェクトを指定してください。");
  }
  return body;
}

export function gitError(
  c: Context,
  error: unknown,
  serverError: (c: Context, error: unknown, relFile: undefined, code: "INTERNAL") => Response
) {
  if (error instanceof GitRequestError) return c.json({ error: error.message, code: error.code }, error.status);
  return serverError(c, error, undefined, "INTERNAL");
}

// GitPanel の表示上限 200 件がすべて rename の場合、新旧 2 パスずつ必要。
const MAX_SELECTED_GIT_PATHS = 200 * 2;

// Windows のコマンドライン長上限に余裕を持たせる。各パスは検証済みで最大 4096 文字。
function* gitPathChunks(paths: Iterable<string>) {
  let chunk: string[] = [];
  let length = 0;
  for (const path of paths) {
    if (length + path.length + 1 > 8000) {
      yield chunk;
      chunk = [];
      length = 0;
    }
    chunk.push(path);
    length += path.length + 1;
  }
  if (chunk.length) yield chunk;
}

export async function hasSelectedStagedChanges(root: string, paths: ReadonlySet<string>) {
  for (const chunk of gitPathChunks(paths)) {
    if (await hasStagedGitChanges(root, ["--", ...chunk], true)) return true;
  }
  return false;
}

// add / commit は分割せず、選択パスを一度に標準入力で渡す。
export async function runGitWrite(root: string, args: string[], paths?: ReadonlySet<string>) {
  if (paths?.size === 0)
    throw new GitRequestError(409, "NO_CHANGES", "コミットする変更がありません");
  const command = paths
    ? ["--literal-pathspecs", ...args, "--pathspec-from-file=-", "--pathspec-file-nul"]
    : args;
  await runGitWithInput(root, command, paths);
}

async function runGitWithInput(root: string, command: string[], paths?: ReadonlySet<string>) {
  const result = pExecFile("git", command, {
    cwd: root,
    env: buildChildEnv({ GIT_TERMINAL_PROMPT: "0" }),
    timeout: GIT_OPERATION_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: __limits.gitMaxBuffer,
  });
  let inputError: Error | undefined;
  if (paths) {
    const stdin = result.child.stdin!;
    stdin.on("error", error => { inputError = error; });
    stdin.end([...paths].join("\0") + "\0");
  }
  await result;
  if (inputError) throw inputError;
}

async function hasIgnoredGitFiles(root: string, paths: ReadonlySet<string>) {
  if (!paths.size) return false;
  try {
    // 先頭の ":" が pathspec magic として解釈されないようにする。
    const literalPaths = new Set([...paths].map(p => "./" + p));
    await runGitWithInput(root, ["check-ignore", "-z", "--stdin"], literalPaths);
    return true; // 1 件以上一致
  } catch (e) {
    if ((e as { code?: unknown }).code === 1) return false;
    throw e;
  }
}

export async function selectedGitFiles(root: string, files: unknown) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_SELECTED_GIT_PATHS)
    throw new GitRequestError(400, "INVALID_FILES", `files は 1〜${MAX_SELECTED_GIT_PATHS} 件の配列で指定してください。`);
  const paths = new Set<string>();
  const toStage = new Set<string>();
  for (const file of files) {
    validateGitFile(file);
    if (file.split(/[\\/]/).includes(".."))
      throw new GitRequestError(403, "OUT_OF_ROOT", "親ディレクトリは指定できません。");
    if (!file.trim()) throw new GitRequestError(400, "INVALID_FILE", "ファイル名を指定してください。");
    const { rel, stat } = checkedFileTarget(root, file);
    if (stat && !stat.isFile()) throw new GitRequestError(400, "NOT_REGULAR_FILE", NOT_REGULAR_FILE_ERROR);
    paths.add(rel);
    if (stat) toStage.add(rel);
  }
  // 削除済みディレクトリにも pathspec は一致するため、index と HEAD の両方で確認。
  // index にしかないパス (AD / RD の移動先) は add 後に消えるため commit から除く。
  const commitPaths = new Set(toStage);
  // リネーム元が再作成された場合も含め、実在して index にないパスだけを確認する。
  const untracked = new Set(toStage);
  const head = await gitHead(root);
  for (const chunk of gitPathChunks(paths)) {
    const args = ["--", ...chunk];
    const index = (await gitBytes(root, "ls-files", "-z", ...args)).toString().split("\0");
    const tree = head ? (await gitBytes(root, "ls-tree", "-r", "-z", "--name-only", head, ...args)).toString().split("\0") : [];
    if ([...index, ...tree].some(name => name && !paths.has(name)))
      throw new GitRequestError(400, "NOT_REGULAR_FILE", NOT_REGULAR_FILE_ERROR);
    for (const name of index) {
      if (!name) continue;
      toStage.add(name);
      untracked.delete(name);
    }
    for (const name of tree) if (name) commitPaths.add(name);
  }
  for (const rel of paths) {
    if (!toStage.has(rel) && !commitPaths.has(rel))
      throw new GitRequestError(409, "NO_CHANGES", "コミットする変更がありません");
  }
  if (await hasIgnoredGitFiles(root, untracked))
    throw new GitRequestError(409, "IGNORED_FILE", ".gitignore 対象のファイルが含まれるため部分コミットできません。全変更コミットを利用してください。");
  return { paths, toStage, commitPaths };
}
