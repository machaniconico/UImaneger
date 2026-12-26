// @vitest-environment node
// R3 受け入れテスト(Phase 3-A): Git パネル拡張 = status 拡張 / diff / discard / resync-before。
// 基準: phase3a-spec.md §8.1〜§8.4(AC-3A-1〜AC-3A-45)。実装者は編集禁止。
// AC-3A-46 は server/lib/worktree.test.ts(git モック)、AC-3A-47〜58 は jsdom の UI テスト
// (GitPanel.phase3a.test.tsx / BeforePreview.test.tsx)に置く(SPEC §7・§8.4・§8.5 の指定)。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createApp } from "../../server/app.ts";
import * as apiMod from "../../server/routes/api.ts";
import { __stores } from "../../server/routes/api.ts";
import * as stateMod from "../../server/lib/state.ts";
import { openProject, stopProject } from "../../server/lib/state.ts";

vi.mock("../../server/lib/claude.ts", () => ({
  complete: vi.fn(),
  streamComplete: vi.fn(),
  hasKey: () => true,
  stripCodeFence: (text: string) => text.trim(),
  TruncatedError: class TruncatedError extends Error {},
}));

// runner.ts は startTarget だけ、proxy.ts は startProxy だけ差し替える(worktree.ts と git は実物)。
const ctl = vi.hoisted(() => {
  const c = {
    hold: false,
    release: null as null | (() => void),
    targetCalls: 0,
    proxyCalls: 0,
    port: 41000,
    make() {
      const port = ++c.port;
      return {
        port,
        host: "127.0.0.1",
        url: `http://127.0.0.1:${port}`,
        pid: 0,
        stop: async () => {},
        close: async () => {},
        kill: async () => {},
        dispose: async () => {},
        on() {},
        off() {},
      };
    },
  };
  return c;
});

vi.mock("../../server/lib/runner.ts", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    startTarget: vi.fn(async () => {
      ctl.targetCalls++;
      if (ctl.hold) await new Promise<void>((r) => (ctl.release = r));
      // 既存の RunningTarget 契約どおり proc を持たせる(hasExited(proc) が false になる形)。
      return { ...ctl.make(), proc: { exitCode: null, signalCode: null, killed: false, pid: 99999 } };
    }),
  };
});

vi.mock("../../server/lib/proxy.ts", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    startProxy: vi.fn(async () => {
      ctl.proxyCalls++;
      return ctl.make();
    }),
  };
});

const app = createApp({ production: false, useLogger: false, serverPort: 5174, clientPort: 5173 });

function gitAvailable(): boolean {
  try {
    return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}
const hasGit = gitAvailable();

function canMakeSymlink(): boolean {
  let d = "";
  try {
    d = mkdtempSync(join(tmpdir(), "uim-symprobe-"));
    symlinkSync("target", join(d, "l"));
    return true;
  } catch {
    return false;
  } finally {
    if (d) rmSync(d, { recursive: true, force: true });
  }
}
const canSymlink = canMakeSymlink();
// symlink が作れない環境では登録しない(既存方式)。
const itSymlink = (name: string, fn: () => Promise<void> | void, timeout?: number): void => {
  if (canSymlink) it(name, fn, timeout);
};

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_SYSTEM: process.platform === "win32" ? "NUL" : "/dev/null",
};

function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  if (r.status !== 0 && args[0] !== "status") throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return String(r.stdout);
}
function gitTry(args: string[], cwd: string): { status: number; stdout: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  return { status: r.status ?? -1, stdout: String(r.stdout) };
}

function put(repo: string, rel: string, content: string): void {
  const p = join(repo, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content, "utf8");
}

let repo = "";
const extraDirs: string[] = [];

const JA_NAME = "日本語 名.txt";
const RUN_SH = "#!/bin/sh\necho hi\n";
const JSON_HDR = { "content-type": "application/json" };

/** fixture H: 親リポジトリ(初回コミット済み)。project root は app/。 */
function makeRepo(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "uim-3a-")));
  git(["init"], dir);
  git(["config", "core.autocrlf", "false"], dir);
  git(["config", "user.name", "test"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
  put(dir, "app/a.txt", "a0\n");
  put(dir, "app/run.sh", RUN_SH);
  chmodSync(join(dir, "app/run.sh"), 0o755);
  writeFileSync(join(dir, "app/bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x41, 0x00]));
  put(dir, "app/sub/d.txt", "d0\n");
  put(dir, `app/${JA_NAME}`, "j0\n");
  put(dir, "app/.hidden.txt", "h0\n");
  put(dir, ".gitignore", "app/ignored.log\n");
  put(dir, "sibling/s.txt", "s0\n");
  put(dir, "root.txt", "r0\n");
  git(["add", "."], dir);
  // Windows の chmod/stat では POSIX 実行ビットを扱えないので Git 側で設定する。
  if (process.platform === "win32") git(["update-index", "--chmod=+x", "app/run.sh"], dir);
  git(["commit", "-m", "init"], dir);
  return dir;
}

type Res = { status: number; json: any; text: string };

async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<Res> {
  const res = await app.request(path, {
    method,
    headers: method === "POST" ? JSON_HDR : undefined,
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text };
}

const root = (): string => join(repo, "app");

function diffReq(file?: string, expectedRoot?: string): Promise<Res> {
  const q = new URLSearchParams();
  if (file !== undefined) q.set("file", file);
  if (expectedRoot !== undefined) q.set("expectedRoot", expectedRoot);
  const qs = q.toString();
  return call("GET", `/api/git/diff${qs ? `?${qs}` : ""}`);
}
function discard(file: unknown, o: { expectedRoot?: unknown; confirm?: unknown; omitRoot?: boolean; omitConfirm?: boolean } = {}): Promise<Res> {
  const body: Record<string, unknown> = { file };
  if (!o.omitRoot) body.expectedRoot = "expectedRoot" in o ? o.expectedRoot : root();
  if (!o.omitConfirm) body.confirm = "confirm" in o ? o.confirm : true;
  return call("POST", "/api/git/discard", body);
}
function resync(expectedRoot: unknown = root(), omit = false): Promise<Res> {
  return call("POST", "/api/git/resync-before", omit ? {} : { expectedRoot });
}
const commit = (message = "m"): Promise<Res> => call("POST", "/api/git/commit", { message });
const getStatus = (): Promise<Res> => call("GET", "/api/git/status");

function expectErr(r: Res, status: number, code: string, label = ""): void {
  expect(r.status, `${label} ${r.text}`).toBe(status);
  expect(r.json?.code, `${label} ${r.text}`).toBe(code);
}
function expectNoLeak(r: Res, label = ""): void {
  expect(r.text, `${label} 内容が漏れている`).not.toMatch(/SECRET_|\bs0\b|\br0\b|\bh0\b|repositoryformatversion/);
}

function expectLiteralPathError(r: Res, file: string): void {
  // Windows では NTFS の代替データストリーム対策が先に働く。
  if (process.platform === "win32" && file.includes(":")) expectErr(r, 403, "PROTECTED_PATH", file);
  else expectErr(r, 404, "FILE_NOT_FOUND", file);
  expectNoLeak(r, file);
}

const headSha = (): string => git(["rev-parse", "HEAD"], repo).trim();
const porcelain = (): string => git(["status", "--porcelain"], repo);
const rd = (rel: string): string => readFileSync(join(repo, rel), "utf8");

/** diff 本文のうちヘッダ行を除いた内容行。 */
function bodyLines(diff: string): string[] {
  return diff
    .split("\n")
    .filter((l) => l !== "")
    .filter((l) => !/^(diff |index |--- |\+\+\+ |@@|new file|deleted file|similarity|old mode|new mode|\\ )/.test(l));
}

async function startSession(dir: string): Promise<void> {
  await openProject(dir, { command: "echo test-server-ready" });
  const st: any = stateMod;
  if (typeof st.startProject === "function") {
    await st.startProject();
  } else {
    const r = await call("POST", "/api/project/start", {});
    expect(r.status, `project/start ${r.text}`).toBe(200);
  }
}
function beforeDir(): string {
  const b = (stateMod as any).getBefore?.();
  if (!b?.dir) throw new Error("getBefore().dir が取得できない(起動済みセッションが必要)");
  return b.dir as string;
}
async function waitFor(cond: () => boolean, ms: number, msg: string): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${msg}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** 保留中の startTarget を解放する(別関数にして ctl.release の null 絞り込みを避ける)。 */
function releaseHeld(): void {
  ctl.release?.();
}
/** startTarget を保留した /project/open の最中に run を実行する。 */
async function withPendingSwitch(run: () => Promise<void>): Promise<void> {
  const other = makeRepo();
  extraDirs.push(other);
  ctl.release = null;
  ctl.hold = true;
  const p = Promise.resolve(
    app.request("/api/project/open", {
      method: "POST",
      // 既存契約: runCommand を使う場合はローカル Host ヘッダが必須(runCommandAccessAllowed)。
      headers: { ...JSON_HDR, host: "127.0.0.1:5174" },
      body: JSON.stringify({ path: join(other, "app"), runCommand: "echo test-server-ready" }),
    }),
  ).catch(() => null);
  try {
    await waitFor(() => ctl.release !== null, 5000, "/api/project/open が startTarget に到達しない(ルート形状の前提を確認)");
    await run();
  } finally {
    ctl.hold = false;
    releaseHeld();
    await p;
  }
}

function startConflictedMerge(): void {
  git(["checkout", "-q", "-b", "feat"], repo);
  put(repo, "conflict.txt", "feat\n");
  git(["add", "."], repo);
  git(["commit", "-m", "feat"], repo);
  git(["checkout", "-q", "-"], repo);
  put(repo, "conflict.txt", "main\n");
  git(["add", "."], repo);
  git(["commit", "-m", "main"], repo);
  const r = spawnSync("git", ["merge", "feat"], { cwd: repo, encoding: "utf8", env: gitEnv });
  expect(r.status, "git merge feat は衝突で失敗するはず").not.toBe(0);
}

function digest(dir: string): string {
  const out: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of readdirSync(d).sort()) {
      const p = join(d, e);
      const st = lstatSync(p);
      const r = rel ? `${rel}/${e}` : e;
      if (st.isDirectory()) walk(p, r);
      else if (st.isSymbolicLink()) out.push(`${r}->${readlinkSync(p)}`);
      else out.push(`${r}:${readFileSync(p).toString("base64")}`);
    }
  };
  walk(dir, "");
  return out.join("\n");
}
function portsOf(v: unknown, acc: Record<string, number> = {}, path = ""): Record<string, number> {
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (typeof x === "number" && /port/i.test(k)) acc[p] = x;
      else portsOf(x, acc, p);
    }
  }
  return acc;
}
const storeCounts = (): Record<string, number> =>
  Object.fromEntries(
    Object.entries(__stores as Record<string, any>).map(([k, v]) => [k, (v?.length ?? v?.size ?? 0) as number]),
  );

beforeEach(() => {
  __stores.proposalStore.clear();
  __stores.undoStack.splice(0);
  __stores.redoStack.splice(0);
  __stores.historyLog.splice(0);
  __stores.inFlight.clear();
  ctl.hold = false;
  ctl.release = null;
  ctl.targetCalls = 0;
  ctl.proxyCalls = 0;
  repo = hasGit ? makeRepo() : "";
});

afterEach(async () => {
  ctl.hold = false;
  ctl.release?.();
  await stopProject();
  if (repo) rmSync(repo, { recursive: true, force: true });
  for (const d of extraDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// git が無い環境ではこのファイルの AC は登録されない(既存方式)。
if (hasGit) describe("Phase 3-A git panel", () => {
  // ───────── 8.1 status 拡張 ─────────
  it("AC-3A-1 git_status_adds_project_relative_entries_and_keeps_changes_compatible", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    put(repo, `app/${JA_NAME}`, "j1\n");
    put(repo, "app/.hidden.txt", "h1\n");
    put(repo, "sibling/s.txt", "s1\n");

    const s = await getStatus();
    expect(s.status, s.text).toBe(200);
    const entries: any[] = s.json.entries;
    expect(Array.isArray(entries), s.text).toBe(true);
    const paths = entries.map((e) => e.path).sort();
    expect(paths, s.text).toEqual([".hidden.txt", "a.txt", JA_NAME].sort());
    for (const e of entries) {
      expect(typeof e.code).toBe("string");
      expect(e.code.length).toBe(2);
      expect(e.path, "引用符なし").not.toContain('"');
      expect(e.path.includes("sibling") || e.path.startsWith("app/")).toBe(false);
    }
    expect(entries.find((e) => e.path === ".hidden.txt").protected).toBe(true);
    expect(entries.find((e) => e.path === "a.txt").protected).toBe(false);
    expect(entries.find((e) => e.path === JA_NAME).protected).toBe(false);
    // changes は従来どおり(件数・内容)
    expect(s.json.changes, s.text).toHaveLength(3);
    expect(s.json.changes.some((l: string) => l.includes("a.txt"))).toBe(true);
    expect(s.json.changes.some((l: string) => l.includes("sibling"))).toBe(false);
  }, 20_000);

  it("AC-3A-2 git_status_reports_head_and_before_head_only_in_running_worktree_mode", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    let s = await getStatus();
    expect(s.json.head).toBe(headSha());
    expect(s.json.beforeHead, "未起動では null").toBeNull();
    await stopProject();

    await startSession(root());
    const first = headSha();
    s = await getStatus();
    expect(s.json.head).toBe(first);
    expect(s.json.beforeHead, "起動直後は head === beforeHead").toBe(first);

    put(repo, "app/a.txt", "a1\n");
    const c = await commit();
    expect(c.status, c.text).toBe(200);
    s = await getStatus();
    expect(s.json.head).toBe(headSha());
    expect(s.json.beforeHead).toBe(first);
    expect(s.json.head).not.toBe(s.json.beforeHead);
  }, 30_000);

  // ───────── 8.2 diff ─────────
  it("AC-3A-3 diff_returns_unified_diff_for_tracked_modified_file", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    const r = await diffReq("a.txt");
    expect(r.status, r.text).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.file).toBe("a.txt");
    expect(r.json.kind).toBe("modified");
    expect(r.json.diff).toContain("-a0");
    expect(r.json.diff).toContain("+a1");
  }, 20_000);

  it("AC-3A-4 diff_includes_staged_and_unstaged_changes_against_head", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    git(["add", "app/a.txt"], repo);
    put(repo, "app/a.txt", "a2\n");
    const r = await diffReq("a.txt");
    expect(r.status, r.text).toBe(200);
    expect(r.json.kind).toBe("modified");
    expect(r.json.diff).toContain("-a0");
    expect(r.json.diff).toContain("+a2");
    expect(r.json.diff, "中間(ステージ済み)の内容は出ない").not.toContain("a1");
  }, 20_000);

  it("AC-3A-5 diff_returns_all_added_lines_for_untracked_and_index_added_files", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/new.txt", "n1\nn2\n");
    put(repo, "app/added.txt", "ad1\nad2\n");
    git(["add", "app/added.txt"], repo);

    const u = await diffReq("new.txt");
    expect(u.status, u.text).toBe(200);
    expect(u.json.kind).toBe("untracked");
    const ul = bodyLines(u.json.diff);
    expect(ul.length).toBeGreaterThanOrEqual(2);
    expect(ul.every((l) => l.startsWith("+"))).toBe(true);
    expect(u.json.diff).toContain("+n1");
    expect(u.json.diff).toContain("+n2");

    const a = await diffReq("added.txt");
    expect(a.status, a.text).toBe(200);
    expect(a.json.kind).toBe("added");
    const al = bodyLines(a.json.diff);
    expect(al.length).toBeGreaterThanOrEqual(2);
    expect(al.every((l) => l.startsWith("+"))).toBe(true);
  }, 20_000);

  it("AC-3A-6 diff_returns_all_removed_lines_for_deleted_file_including_deleted_directory", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    rmSync(join(repo, "app/a.txt"));
    rmSync(join(repo, "app/sub"), { recursive: true, force: true });

    for (const [file, marker] of [["a.txt", "-a0"], ["sub/d.txt", "-d0"]] as const) {
      const r = await diffReq(file);
      expect(r.status, `${file} ${r.text}`).toBe(200);
      expect(r.json.kind, file).toBe("deleted");
      const ls = bodyLines(r.json.diff);
      expect(ls.length, file).toBeGreaterThanOrEqual(1);
      expect(ls.every((l) => l.startsWith("-")), file).toBe(true);
      expect(r.json.diff).toContain(marker);
    }
  }, 20_000);

  it("AC-3A-7 diff_flags_binary_and_invalid_utf8_without_content", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    writeFileSync(join(repo, "app/bin.dat"), Buffer.from([0x00, 0x09, 0x00, 0x41, 0x42]));
    const b = await diffReq("bin.dat");
    expect(b.status, b.text).toBe(200);
    expect(b.json.binary).toBe(true);
    expect(b.json.diff).toBe("");

    writeFileSync(join(repo, "app/a.txt"), Buffer.from([0xff, 0xfe, 0x41, 0x0a]));
    const u = await diffReq("a.txt");
    expect(u.status, u.text).toBe(200);
    expect(u.json.binary, "不正 UTF-8").toBe(true);
    expect(u.json.diff).toBe("");
  }, 20_000);

  it("AC-3A-8 diff_flags_oversized_file_and_truncates_long_output", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    writeFileSync(join(repo, "app/a.txt"), "x".repeat(2 * 1024 * 1024 + 1));
    const big = await diffReq("a.txt");
    expect(big.status, big.text.slice(0, 200)).toBe(200);
    expect(big.json.tooLarge).toBe(true);
    expect(big.json.diff).toBe("");

    const lines = Array.from({ length: 600 }, (_, i) => `line-${i}`).join("\n") + "\n";
    put(repo, "app/a.txt", lines);
    const full = await diffReq("a.txt");
    expect(full.status, full.text.slice(0, 200)).toBe(200);
    expect(full.json.truncated).toBe(false);
    const fullLines = new Set<string>((full.json.diff as string).split("\n"));

    const limits: any = (apiMod as any).__limits;
    expect(limits, "__limits が export されている").toBeTruthy();
    const orig = limits.gitDiffMaxOutputBytes;
    const LIMIT = 400;
    limits.gitDiffMaxOutputBytes = LIMIT;
    try {
      const t = await diffReq("a.txt");
      expect(t.status, t.text.slice(0, 200)).toBe(200);
      expect(t.json.truncated).toBe(true);
      const d: string = t.json.diff;
      expect(Buffer.byteLength(d, "utf8")).toBeLessThanOrEqual(LIMIT);
      expect(d.length).toBeGreaterThan(0);
      const tl = d.split("\n");
      if (tl[tl.length - 1] === "") tl.pop();
      expect(tl.every((l) => fullLines.has(l)), "行境界で切れている(全行が完全な行)").toBe(true);
    } finally {
      limits.gitDiffMaxOutputBytes = orig;
    }
  }, 30_000);

  it("AC-3A-9 diff_returns_unchanged_for_clean_tracked_and_404_for_unknown_or_ignored", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    const clean = await diffReq("a.txt");
    expect(clean.status, clean.text).toBe(200);
    expect(clean.json.kind).toBe("unchanged");
    expect(clean.json.diff).toBe("");

    expectErr(await diffReq("nope.txt"), 404, "FILE_NOT_FOUND", "unknown");
    put(repo, "app/ignored.log", "log\n");
    expectErr(await diffReq("ignored.log"), 404, "FILE_NOT_FOUND", "ignored");
  }, 20_000);

  it("AC-3A-10 diff_rejects_malformed_file_param_with_400", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    const cases: Array<[string, string | undefined]> = [
      ["欠落", undefined],
      ["空", ""],
      ["絶対パス", "/etc/passwd"],
      ["NUL", "a\u0000.txt"],
      ["LF", "a\n.txt"],
      ["CR", "a\r.txt"],
      ["4097 文字", "a".repeat(4097)],
      ["root 自身 .", "."],
      ["root 自身 ./", "./"],
    ];
    for (const [label, file] of cases) expectErr(await diffReq(file), 400, "INVALID_FILE", label);
  }, 20_000);

  const traversal = ["../sibling/s.txt", "../root.txt", "sub/../../root.txt"];

  it("AC-3A-11 diff_rejects_traversal_and_out_of_project_paths_with_403", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "sibling/s.txt", "SECRET_S\n");
    put(repo, "root.txt", "SECRET_R\n");
    for (const f of traversal) {
      const r = await diffReq(f);
      expectErr(r, 403, "OUT_OF_ROOT", f);
      expectNoLeak(r, f);
    }
  }, 20_000);

  it("AC-3A-12 diff_treats_pathspec_magic_and_globs_literally", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "sibling/s.txt", "SECRET_S\n");
    put(repo, "root.txt", "SECRET_R\n");
    put(repo, "app/a.txt", "SECRET_A\n");
    for (const f of [":/sibling/s.txt", ":(top)root.txt", "*.txt"]) {
      const r = await diffReq(f);
      expectLiteralPathError(r, f);
    }
  }, 20_000);

  itSymlink("AC-3A-13 diff_rejects_symlinked_file_and_directory_components_with_403", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "sibling/s.txt", "SECRET_S\n");
    put(repo, "root.txt", "SECRET_R\n");
    symlinkSync(join(repo, "root.txt"), join(repo, "app/linkfile"));
    symlinkSync(join(repo, "sibling"), join(repo, "app/linkdir_out"));
    symlinkSync(join(repo, "app/sub"), join(repo, "app/linkdir_in"));
    for (const f of ["linkfile", "linkdir_out/s.txt", "linkdir_in/d.txt"]) {
      const r = await diffReq(f);
      expect(r.status, `${f} ${r.text}`).toBe(403);
      expect(["OUT_OF_ROOT", "SYMLINK_REJECTED"], f).toContain(r.json?.code);
      expectNoLeak(r, f);
      expect(r.text).not.toMatch(/\bd0\b/);
    }
  }, 20_000);

  it("AC-3A-14 diff_rejects_protected_paths_with_403_and_leaks_no_content", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/.hidden.txt", "SECRET_HID\n");
    put(repo, "app/.env", "SECRET_ENV=1\n");
    put(repo, "app/node_modules/x.js", "SECRET_NM\n");
    for (const f of [".hidden.txt", ".env", ".git/config", "node_modules/x.js", ".GIT/config"]) {
      const r = await diffReq(f);
      expectErr(r, 403, "PROTECTED_PATH", f);
      expectNoLeak(r, f);
    }
  }, 20_000);

  it("AC-3A-15 diff_checks_expected_root_and_open_project", async () => {
    // 未オープン
    expectErr(await diffReq("a.txt", root()), 400, "PROJECT_NOT_OPEN", "未オープン");
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    expectErr(await diffReq("a.txt", join(repo, "sibling")), 409, "ROOT_MISMATCH", "不一致");
    const ok = await diffReq("a.txt", root());
    expect(ok.status, ok.text).toBe(200);
    const omit = await diffReq("a.txt");
    expect(omit.status, omit.text).toBe(200);
  }, 20_000);

  it("AC-3A-16 diff_has_no_side_effects_and_runs_no_external_diff_or_textconv", async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "uim-3a-hook-")));
    extraDirs.push(scratch);
    const marker = join(scratch, "marker");
    const script = join(scratch, "mark.sh");
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`);
    chmodSync(script, 0o755);
    git(["config", "diff.external", script], repo);
    git(["config", "diff.mytc.textconv", script], repo);
    put(repo, ".gitattributes", "app/*.txt diff=mytc\n");
    git(["add", ".gitattributes"], repo);
    git(["commit", "-m", "attrs"], repo);

    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    const sha = headSha();
    const pb = porcelain();
    const bytes = rd("app/a.txt");

    for (const f of ["a.txt", "sub/d.txt"]) {
      const r = await diffReq(f);
      expect(r.status, `${f} ${r.text}`).toBe(200);
    }
    expect(existsSync(marker), "外部 diff / textconv が起動された").toBe(false);
    expect(headSha()).toBe(sha);
    expect(porcelain()).toBe(pb);
    expect(rd("app/a.txt")).toBe(bytes);
  }, 20_000);

  // ───────── 8.3 discard ─────────
  it("AC-3A-17 discard_restores_tracked_file_content_and_mode_to_head", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    put(repo, "app/run.sh", "#!/bin/sh\necho changed\n");
    chmodSync(join(repo, "app/run.sh"), 0o644);

    const a = await discard("a.txt");
    expect(a.status, a.text).toBe(200);
    expect(a.json).toMatchObject({ ok: true, file: "a.txt", action: "restored" });
    expect(rd("app/a.txt")).toBe("a0\n");

    const s = await discard("run.sh");
    expect(s.status, s.text).toBe(200);
    expect(s.json.action).toBe("restored");
    expect(rd("app/run.sh")).toBe(RUN_SH);
    if (process.platform === "win32") {
      expect(git(["ls-files", "--stage", "--", "app/run.sh"], repo)).toMatch(/^100755 /);
    } else {
      expect(statSync(join(repo, "app/run.sh")).mode & 0o111, "実行ビット").not.toBe(0);
    }
    expect(git(["status", "--porcelain", "--", "app/a.txt", "app/run.sh"], repo)).toBe("");
  }, 20_000);

  it("AC-3A-18 discard_resets_staged_and_unstaged_changes_for_that_path_only", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    git(["add", "app/a.txt"], repo);
    put(repo, "app/a.txt", "a2\n");
    put(repo, `app/${JA_NAME}`, "j1\n");
    put(repo, "app/sub/d.txt", "d1\n");
    git(["add", "app/sub/d.txt"], repo);
    put(repo, "app/new.txt", "n1\n");

    const othersBefore = porcelain().split("\n").filter((l) => l && !l.endsWith("app/a.txt")).join("\n");
    const cachedBefore = git(["diff", "--cached", "--", "app/sub/d.txt"], repo);
    const bytes = [JA_NAME, "sub/d.txt", "new.txt"].map((f) => rd(`app/${f}`));

    const r = await discard("a.txt");
    expect(r.status, r.text).toBe(200);
    expect(git(["status", "--porcelain", "--", "app/a.txt"], repo), "index・作業ツリーともクリーン").toBe("");
    expect(rd("app/a.txt")).toBe("a0\n");

    const othersAfter = porcelain().split("\n").filter((l) => l && !l.endsWith("app/a.txt")).join("\n");
    expect(othersAfter).toBe(othersBefore);
    expect(git(["diff", "--cached", "--", "app/sub/d.txt"], repo)).toBe(cachedBefore);
    expect([JA_NAME, "sub/d.txt", "new.txt"].map((f) => rd(`app/${f}`))).toEqual(bytes);
  }, 20_000);

  it("AC-3A-19 discard_restores_deleted_tracked_file_including_deleted_directory", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    rmSync(join(repo, "app/sub"), { recursive: true, force: true });
    expect(porcelain()).toContain("app/sub/d.txt");
    const r = await discard("sub/d.txt");
    expect(r.status, r.text).toBe(200);
    expect(r.json.action).toBe("restored");
    expect(rd("app/sub/d.txt")).toBe("d0\n");
    expect(git(["status", "--porcelain", "--", "app/sub/d.txt"], repo)).toBe("");
  }, 20_000);

  it("AC-3A-20 discard_deletes_only_the_untracked_regular_file", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/dd/new.txt", "n\n");
    put(repo, "app/dd/other.txt", "o\n");
    const r = await discard("dd/new.txt");
    expect(r.status, r.text).toBe(200);
    expect(r.json.action).toBe("deleted");
    expect(existsSync(join(repo, "app/dd/new.txt"))).toBe(false);
    expect(rd("app/dd/other.txt")).toBe("o\n");
    expect(statSync(join(repo, "app/dd")).isDirectory(), "親ディレクトリは残る").toBe(true);
  }, 20_000);

  it("AC-3A-21 discard_removes_index_added_file_absent_from_head", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/added.txt", "ad\n");
    git(["add", "app/added.txt"], repo);
    const r = await discard("added.txt");
    expect(r.status, r.text).toBe(200);
    expect(r.json.action).toBe("deleted");
    expect(existsSync(join(repo, "app/added.txt"))).toBe(false);
    expect(git(["ls-files", "--", "app/added.txt"], repo), "index からも消える").toBe("");
    expect(git(["status", "--porcelain", "--", "app/added.txt"], repo)).toBe("");
  }, 20_000);

  it("AC-3A-22 discard_requires_literal_confirm_true", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    const variants: Array<[string, { confirm?: unknown; omitConfirm?: boolean }]> = [
      ["欠落", { omitConfirm: true }],
      ["false", { confirm: false }],
      ['"true"', { confirm: "true" }],
      ["1", { confirm: 1 }],
    ];
    for (const [label, v] of variants) {
      expectErr(await discard("a.txt", v), 400, "CONFIRM_REQUIRED", label);
      expect(rd("app/a.txt"), `${label} ファイル不変`).toBe("a1\n");
    }
  }, 20_000);

  it("AC-3A-23 discard_requires_expected_root_and_rejects_mismatch", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    const bad: Array<[string, { expectedRoot?: unknown; omitRoot?: boolean }]> = [
      ["欠落", { omitRoot: true }],
      ["空", { expectedRoot: "" }],
      ["数値", { expectedRoot: 123 }],
      ["null", { expectedRoot: null }],
    ];
    for (const [label, v] of bad) {
      expectErr(await discard("a.txt", v), 400, "INVALID_EXPECTED_ROOT", label);
      expect(rd("app/a.txt"), label).toBe("a1\n");
    }
    expectErr(await discard("a.txt", { expectedRoot: join(repo, "sibling") }), 409, "ROOT_MISMATCH", "不一致");
    expect(rd("app/a.txt")).toBe("a1\n");
  }, 20_000);

  it("AC-3A-24 discard_rejects_out_of_project_paths_without_touching_them", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "sibling/s.txt", "SECRET_S\n");
    put(repo, "root.txt", "SECRET_R\n");
    const pb = porcelain();
    for (const f of traversal) {
      const r = await discard(f);
      expectErr(r, 403, "OUT_OF_ROOT", f);
      expectNoLeak(r, f);
    }
    expect(rd("sibling/s.txt")).toBe("SECRET_S\n");
    expect(rd("root.txt")).toBe("SECRET_R\n");
    expect(porcelain()).toBe(pb);
  }, 20_000);

  it("AC-3A-25 discard_treats_pathspec_magic_and_globs_literally", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "sibling/s.txt", "SECRET_S\n");
    put(repo, "root.txt", "SECRET_R\n");
    put(repo, "app/a.txt", "SECRET_A\n");
    const pb = porcelain();
    for (const f of [":/sibling/s.txt", ":(top)root.txt", "*.txt"]) {
      const r = await discard(f);
      expectLiteralPathError(r, f);
    }
    expectErr(await discard("."), 400, "INVALID_FILE", ".");
    expect(rd("sibling/s.txt")).toBe("SECRET_S\n");
    expect(rd("root.txt")).toBe("SECRET_R\n");
    expect(rd("app/a.txt")).toBe("SECRET_A\n");
    expect(porcelain()).toBe(pb);
  }, 20_000);

  itSymlink("AC-3A-26 discard_rejects_symlinks_and_never_touches_link_or_target", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "sibling/s.txt", "SECRET_S\n");
    put(repo, "root.txt", "SECRET_R\n");
    // (a) 未追跡 symlink
    symlinkSync(join(repo, "root.txt"), join(repo, "app/ulink"));
    // (b) tracked ファイルを symlink に差し替え
    rmSync(join(repo, "app/a.txt"));
    symlinkSync(join(repo, "root.txt"), join(repo, "app/a.txt"));
    // (c) dir symlink 経由
    symlinkSync(join(repo, "sibling"), join(repo, "app/ldir"));

    for (const f of ["ulink", "a.txt", "ldir/s.txt"]) {
      const r = await discard(f);
      expect(r.status, `${f} ${r.text}`).toBe(403);
      expect(["OUT_OF_ROOT", "SYMLINK_REJECTED"], f).toContain(r.json?.code);
    }
    for (const l of ["app/ulink", "app/a.txt", "app/ldir"]) {
      expect(lstatSync(join(repo, l)).isSymbolicLink(), `${l} が残る`).toBe(true);
    }
    expect(rd("root.txt")).toBe("SECRET_R\n");
    expect(rd("sibling/s.txt")).toBe("SECRET_S\n");
  }, 20_000);

  it("AC-3A-27 discard_rejects_directories_and_non_regular_targets_with_400", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/newdir/inner.txt", "in\n");
    expectErr(await discard("newdir"), 400, "NOT_REGULAR_FILE", "未追跡ディレクトリ");
    expect(rd("app/newdir/inner.txt")).toBe("in\n");
    expectErr(await discard("sub"), 400, "NOT_REGULAR_FILE", "tracked ディレクトリ");
    expect(rd("app/sub/d.txt")).toBe("d0\n");
  }, 20_000);

  it("AC-3A-28 discard_rejects_protected_paths_with_403", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/.env", "SECRET_ENV=1\n");
    put(repo, "app/.hidden.txt", "SECRET_HID\n");
    put(repo, "app/node_modules/x", "SECRET_NM\n");
    const head = rd(".git/HEAD");
    for (const f of [".env", ".hidden.txt", ".git/HEAD", "node_modules/x"]) {
      expectErr(await discard(f), 403, "PROTECTED_PATH", f);
    }
    expect(rd("app/.env")).toBe("SECRET_ENV=1\n");
    expect(rd("app/.hidden.txt")).toBe("SECRET_HID\n");
    expect(rd("app/node_modules/x")).toBe("SECRET_NM\n");
    expect(rd(".git/HEAD")).toBe(head);
  }, 20_000);

  it("AC-3A-29 discard_refuses_ignored_and_unchanged_files_and_404s_missing", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/ignored.log", "log\n");
    expectErr(await discard("ignored.log"), 409, "NO_CHANGES", "ignored");
    expect(rd("app/ignored.log")).toBe("log\n");
    expectErr(await discard("a.txt"), 409, "NO_CHANGES", "クリーンな tracked");
    expect(rd("app/a.txt")).toBe("a0\n");
    expectErr(await discard("nope.txt"), 404, "FILE_NOT_FOUND", "存在しない");
  }, 20_000);

  it("AC-3A-30 discard_returns_409_during_merge_at_toplevel_and_subdir_without_side_effects", async () => {
    put(repo, "conflict.txt", "base\n");
    git(["add", "."], repo);
    git(["commit", "-m", "base"], repo);
    startConflictedMerge();
    put(repo, "app/a.txt", "a1\n");
    const mergeHead = join(repo, ".git", "MERGE_HEAD");
    expect(existsSync(mergeHead), "前提: MERGE_HEAD あり").toBe(true);

    const cases: Array<[string, string, string]> = [
      ["サブディレクトリ", root(), "a.txt"],
      ["トップレベル", repo, "app/a.txt"],
    ];
    for (const [label, dir, file] of cases) {
      await stopProject();
      await openProject(dir, { command: "echo test-server-ready" });
      const sha = headSha();
      const pb = porcelain();
      const r = await discard(file, { expectedRoot: dir });
      expectErr(r, 409, "GIT_OPERATION_IN_PROGRESS", label);
      expect(String(r.json?.error ?? ""), `${label} マージ中の理由`).toContain("マージ");
      expect(headSha(), `${label} HEAD`).toBe(sha);
      expect(porcelain(), `${label} status`).toBe(pb);
      expect(existsSync(mergeHead), `${label} MERGE_HEAD`).toBe(true);
      expect(rd("app/a.txt")).toBe("a1\n");
    }
  }, 30_000);

  it("AC-3A-31 discard_returns_409_while_project_switch_is_pending", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/a.txt", "a1\n");
    await withPendingSwitch(async () => {
      expectErr(await discard("a.txt"), 409, "SWITCHING", "切替中");
      expect(rd("app/a.txt")).toBe("a1\n");
    });
  }, 30_000);

  it("AC-3A-32 discard_and_commit_serialize_without_committed_then_deleted_state", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    for (let i = 0; i < 5; i++) {
      put(repo, "app/new.txt", `n${i}\n`);
      put(repo, "app/a.txt", `a-round-${i}\n`);
      const [c, d] = await Promise.all([commit(`r${i}`), discard("new.txt")]);
      expect(c.status, `commit ${c.text}`).not.toBe(500);
      expect(d.status, `discard ${d.text}`).not.toBe(500);
      expect(c.status, `commit ${c.text}`).toBe(200);
      const inHead = git(["ls-tree", "-r", "--name-only", "HEAD"], repo).split("\n").includes("app/new.txt");
      const onDisk = existsSync(join(repo, "app/new.txt"));
      expect(inHead && !onDisk, `round ${i}: コミット済みなのに削除された`).toBe(false);
      if (d.status === 200) {
        // discard が先: new.txt は消え、HEAD には入らない
        expect(inHead, `round ${i}`).toBe(false);
        expect(onDisk, `round ${i}`).toBe(false);
      } else {
        // commit が先: new.txt はコミット済みでクリーン → NO_CHANGES
        expectErr(d, 409, "NO_CHANGES", `round ${i}`);
        expect(inHead && onDisk, `round ${i}`).toBe(true);
      }
      if (existsSync(join(repo, "app/new.txt"))) {
        // 次ラウンド用に tracked のものは別名で上書きされるため掃除
        git(["rm", "-q", "-f", "--cached", "--ignore-unmatch", "app/new.txt"], repo);
        rmSync(join(repo, "app/new.txt"), { force: true });
        git(["commit", "-q", "--allow-empty", "-m", `clean${i}`], repo);
      }
    }
  }, 60_000);

  it("AC-3A-33 discard_leaves_undo_redo_and_history_stores_unchanged", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    (__stores.undoStack as any[]).push({ marker: 1 });
    (__stores.redoStack as any[]).push({ marker: 2 });
    (__stores.historyLog as any[]).push({ marker: 3 });
    put(repo, "app/a.txt", "a1\n");
    put(repo, "app/new.txt", "n\n");
    const before = storeCounts();
    expect((await discard("a.txt")).status).toBe(200);
    expect((await discard("new.txt")).status).toBe(200);
    expect(storeCounts()).toEqual(before);
  }, 20_000);

  it("AC-3A-34 git_phase3a_errors_carry_code_and_japanese_message_without_absolute_paths", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    put(repo, "app/.hidden.txt", "h1\n");
    put(repo, "app/ignored.log", "log\n");
    const samples: Array<[string, Res]> = [
      ["diff INVALID_FILE", await diffReq("")],
      ["diff OUT_OF_ROOT", await diffReq("../root.txt")],
      ["diff PROTECTED_PATH", await diffReq(".hidden.txt")],
      ["diff FILE_NOT_FOUND", await diffReq("nope.txt")],
      ["diff ROOT_MISMATCH", await diffReq("a.txt", join(repo, "sibling"))],
      ["discard CONFIRM_REQUIRED", await discard("a.txt", { confirm: false })],
      ["discard INVALID_EXPECTED_ROOT", await discard("a.txt", { omitRoot: true })],
      ["discard OUT_OF_ROOT", await discard("../root.txt")],
      ["discard NO_CHANGES", await discard("ignored.log")],
      ["discard NOT_REGULAR_FILE", await discard("sub")],
      ["resync BEFORE_NOT_RUNNING", await resync()],
      ["resync INVALID_EXPECTED_ROOT", await resync(undefined, true)],
    ];
    for (const [label, r] of samples) {
      expect(r.status, `${label} ${r.text}`).toBeGreaterThanOrEqual(400);
      expect(typeof r.json?.code, `${label} ${r.text}`).toBe("string");
      expect(r.json.code.length).toBeGreaterThan(0);
      const msg = String(r.json?.error ?? "");
      expect(msg, `${label} 日本語の文言`).toMatch(/[぀-ヿ一-鿿]/);
      expect(r.text, `${label} 絶対パスを含まない`).not.toContain(repo);
    }
  }, 30_000);

  // ───────── 8.4 resync-before ─────────
  it("AC-3A-35 resync_updates_before_worktree_to_new_head_after_commit", async () => {
    await startSession(root());
    const prev = headSha();
    put(repo, "app/a.txt", "a1\n");
    const c = await commit();
    expect(c.status, c.text).toBe(200);
    const now = headSha();
    expect(now).not.toBe(prev);

    const r = await resync();
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ ok: true, mode: "worktree", resynced: true, changed: true, head: now, previousHead: prev });
    expect(r.json.info, "info を返す").toBeTruthy();
    expect(readFileSync(join(beforeDir(), "a.txt"), "utf8")).toBe("a1\n");
  }, 40_000);

  it("AC-3A-36 resync_is_idempotent_when_already_at_head", async () => {
    await startSession(root());
    put(repo, "app/a.txt", "a1\n");
    expect((await commit()).status).toBe(200);
    expect((await resync()).status).toBe(200);
    const dir = beforeDir();
    const snap = digest(dir);
    const r = await resync();
    expect(r.status, r.text).toBe(200);
    expect(r.json.changed).toBe(false);
    expect(r.json.resynced).toBe(true);
    expect(digest(dir)).toBe(snap);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a1\n");
  }, 40_000);

  it("AC-3A-37 resync_never_modifies_user_worktree_index_branch_or_refs", async () => {
    await startSession(root());
    put(repo, "app/a.txt", "a1\n");
    expect((await commit()).status).toBe(200);
    put(repo, `app/${JA_NAME}`, "j-uncommitted\n");
    put(repo, "app/u.txt", "u\n");
    git(["add", "app/u.txt"], repo);

    const snap = () => ({
      porcelain: porcelain(),
      sym: gitTry(["symbolic-ref", "HEAD"], repo).stdout,
      refs: git(["for-each-ref"], repo),
      wt: git(["worktree", "list", "--porcelain"], repo).split("\n").filter((l) => l.startsWith("worktree ")).length,
      head: headSha(),
    });
    const before = snap();
    const r = await resync();
    expect(r.status, r.text).toBe(200);
    expect(snap()).toEqual(before);

    const dir = beforeDir();
    expect(readFileSync(join(dir, JA_NAME), "utf8"), "before に未コミット変更は現れない").toBe("j0\n");
    expect(existsSync(join(dir, "u.txt"))).toBe(false);
    expect(gitTry(["symbolic-ref", "-q", "HEAD"], dir).status, "detached のまま").not.toBe(0);
    expect(git(["rev-parse", "HEAD"], dir).trim()).toBe(headSha());
  }, 40_000);

  it("AC-3A-38 resync_preserves_dependency_symlinks_marker_and_untracked_files", async () => {
    put(repo, "app/node_modules/pkg/index.js", "module.exports = 1;\n");
    await startSession(root());
    const dir = beforeDir();
    const top = git(["rev-parse", "--show-toplevel"], dir).trim();
    const nm = join(dir, "node_modules");
    expect(lstatSync(nm).isSymbolicLink(), "前提: 依存 symlink").toBe(true);
    const target = realpathSync.native(join(repo, "app/node_modules"));
    expect(realpathSync.native(nm)).toBe(target);
    const markers = [join(top, ".uim-worktree-source"), join(dir, ".uim-worktree-source")].filter((p) => existsSync(p));
    expect(markers.length, "前提: マーカーあり").toBeGreaterThan(0);
    const markerBodies = markers.map((p) => readFileSync(p, "utf8"));
    put(dir, ".cache-test/x.bin", "cache\n");

    put(repo, "app/a.txt", "a1\n");
    expect((await commit()).status).toBe(200);
    const r = await resync();
    expect(r.status, r.text).toBe(200);

    expect(lstatSync(nm).isSymbolicLink()).toBe(true);
    expect(realpathSync.native(nm)).toBe(target);
    expect(rd("app/node_modules/pkg/index.js")).toBe("module.exports = 1;\n");
    expect(markers.map((p) => readFileSync(p, "utf8"))).toEqual(markerBodies);
    expect(readFileSync(join(dir, ".cache-test/x.bin"), "utf8")).toBe("cache\n");
  }, 40_000);

  it("AC-3A-39 resync_keeps_ports_and_does_not_restart_targets_or_proxies", async () => {
    await startSession(root());
    const t0 = ctl.targetCalls;
    const p0 = ctl.proxyCalls;
    put(repo, "app/a.txt", "a1\n");
    expect((await commit()).status).toBe(200);
    const r1 = await resync();
    expect(r1.status, r1.text).toBe(200);
    expect(ctl.targetCalls, "startTarget 再呼び出しなし").toBe(t0);
    expect(ctl.proxyCalls, "startProxy 再呼び出しなし").toBe(p0);

    const ports1 = portsOf(r1.json.info);
    expect(Object.keys(ports1).length, "info にポートがある").toBeGreaterThan(0);
    put(repo, "app/a.txt", "a2\n");
    expect((await commit()).status).toBe(200);
    const r2 = await resync();
    expect(r2.status, r2.text).toBe(200);
    expect(portsOf(r2.json.info)).toEqual(ports1);
    expect(ctl.targetCalls).toBe(t0);
    expect(ctl.proxyCalls).toBe(p0);
  }, 40_000);

  it("AC-3A-40 resync_in_subdir_project_updates_offset_dir_and_keeps_before_dir_path", async () => {
    await startSession(root());
    const dir = beforeDir();
    expect(git(["rev-parse", "--show-prefix"], dir).trim(), "サブディレクトリ offset").toBe("app/");
    put(repo, "app/a.txt", "a1\n");
    expect((await commit()).status).toBe(200);
    const r = await resync();
    expect(r.status, r.text).toBe(200);
    expect(beforeDir(), "before.dir は不変").toBe(dir);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a1\n");
  }, 40_000);

  it("AC-3A-41 resync_returns_409_when_new_head_lacks_project_directory", async () => {
    await startSession(root());
    const dir = beforeDir();
    const old = git(["rev-parse", "HEAD"], dir).trim();
    git(["rm", "-r", "-q", "--cached", "app"], repo);
    git(["commit", "-q", "-m", "drop app"], repo);
    expect(headSha()).not.toBe(old);

    const r = await resync();
    expectErr(r, 409, "BEFORE_PATH_MISSING");
    expect(git(["rev-parse", "HEAD"], dir).trim(), "before の HEAD は旧 sha のまま").toBe(old);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a0\n");
  }, 40_000);

  it("AC-3A-42 resync_is_a_safe_noop_in_snapshot_and_none_modes", async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "uim-3a-plain-")));
    extraDirs.push(plain);
    put(plain, "index.html", "<!doctype html><title>x</title>\n");
    put(plain, "style.css", "body{}\n");
    await startSession(plain);
    const b = (stateMod as any).getBefore?.();
    const snap = b?.dir ? digest(b.dir) : null;
    const srcSnap = digest(plain);
    const r = await resync(plain);
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ ok: true, resynced: false, reason: "unsupported-mode" });
    expect(["snapshot", "none"]).toContain(r.json.mode);
    if (b?.dir) expect(digest(b.dir), "snapshot の内容は不変").toBe(snap);
    expect(digest(plain)).toBe(srcSnap);
  }, 40_000);

  it("AC-3A-43 resync_returns_409_before_start_and_400_without_project", async () => {
    await openProject(root(), { command: "echo test-server-ready" });
    expectErr(await resync(), 409, "BEFORE_NOT_RUNNING", "起動前");
    await stopProject();
    expectErr(await resync(root()), 400, "PROJECT_NOT_OPEN", "未オープン");
  }, 30_000);

  it("AC-3A-44 resync_requires_expected_root_and_rejects_mismatch_and_switching", async () => {
    await startSession(root());
    expectErr(await resync(undefined, true), 400, "INVALID_EXPECTED_ROOT", "欠落");
    expectErr(await resync(""), 400, "INVALID_EXPECTED_ROOT", "空");
    expectErr(await resync(123), 400, "INVALID_EXPECTED_ROOT", "非文字列");
    expectErr(await resync(join(repo, "sibling")), 409, "ROOT_MISMATCH", "不一致");
    await withPendingSwitch(async () => {
      expectErr(await resync(), 409, "SWITCHING", "切替中");
    });
  }, 40_000);

  it("AC-3A-45 resync_serializes_with_lifecycle_operations", async () => {
    // (a) resync 同士の並行
    await startSession(root());
    put(repo, "app/a.txt", "a1\n");
    expect((await commit()).status).toBe(200);
    const [r1, r2] = await Promise.all([resync(), resync()]);
    expect(r1.status, r1.text).toBe(200);
    expect(r2.status, r2.text).toBe(200);
    const s = await getStatus();
    expect(s.json.beforeHead).toBe(s.json.head);
    expect(s.json.head).toBe(headSha());
    await stopProject();

    // (b) stopProject と並行
    const isolatedTmp = mkdtempSync(join(tmpdir(), "uim-3a-45-"));
    try {
      vi.stubEnv("TMPDIR", isolatedTmp);
      if (process.platform === "win32") {
        vi.stubEnv("TEMP", isolatedTmp);
        vi.stubEnv("TMP", isolatedTmp);
      }
      await startSession(root());
      put(repo, "app/a.txt", "a2\n");
      expect((await commit()).status).toBe(200);
      const [r] = await Promise.all([resync(), stopProject()]);
      if (r.status !== 200) expectErr(r, 409, "BEFORE_NOT_RUNNING", "stop と並行");
      const leftoverAfter = readdirSync(tmpdir()).filter((n) => n.startsWith("uim-before-"));
      expect(leftoverAfter, "uim-before-* の残骸なし").toEqual([]);
      const wts = git(["worktree", "list", "--porcelain"], repo).split("\n").filter((l) => l.startsWith("worktree "));
      expect(wts.length, "余分な worktree 登録なし").toBe(1);
    } finally {
      try {
        await stopProject();
      } finally {
        vi.unstubAllEnvs();
        rmSync(isolatedTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  }, 60_000);
});
