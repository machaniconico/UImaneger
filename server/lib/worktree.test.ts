// ラウンド3: バックエンド ライフサイクル統合テスト (worktree)
// 対象: prepareBefore(root) / cleanup
// 実 git リポジトリ・temp ディレクトリを使う node 環境テスト。
import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareBefore, cleanup, sweepStaleBeforeDirs } from "./worktree.ts";

// --- helpers ---

function gitAvailable(): boolean {
  try {
    const r = spawnSync("git", ["--version"], { encoding: "utf8" });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** temp dir を git init してファイルを commit。commit 成功で true。 */
function gitInitAndCommit(dir: string): boolean {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    // ユーザのグローバル/システム設定に依存しないよう固定化
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const run = (args: string[]) =>
    spawnSync("git", args, { cwd: dir, encoding: "utf8", env });
  if (run(["init"]).status !== 0) return false;
  if (run(["add", "."]).status !== 0) return false;
  // -c user.name/email も併記して二重保険(env でも足す)
  const c = run([
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "init",
  ]);
  return c.status === 0;
}

// --- prepareBefore / cleanup ---

describe("prepareBefore / cleanup", () => {
  it("creates a git worktree at HEAD when the project is a git repo (before is immutable)", async (ctx) => {
    if (!gitAvailable()) {
      // git バイナリがない環境: silent pass にしない。ログを残して skip。
      console.log(
        "[skip] git binary is not available; cannot test worktree mode"
      );
      ctx.skip();
      return;
    }
    const root = mkdtempSync(join(tmpdir(), "uim-wt-"));
    try {
      writeFileSync(join(root, "index.html"), "<h1>HEAD</h1>");
      const committed = gitInitAndCommit(root);
      if (!committed) {
        // commit が失敗する環境(GPG・hook 等)では worktree モードを検証できない
        console.log(
          "[skip] git commit failed in this environment; cannot test worktree mode"
        );
        ctx.skip();
        return;
      }

      const h = await prepareBefore(root);
      try {
        // mode:'worktree' で別ディレクトリに HEAD の内容が展開される
        expect(h.mode).toBe("worktree");
        expect(h.dir).not.toBe(root);
        expect(existsSync(join(h.dir, "index.html"))).toBe(true);
        expect(readFileSync(join(h.dir, "index.html"), "utf8")).toBe(
          "<h1>HEAD</h1>"
        );

        // 元 dir のファイルを編集しても worktree 側は HEAD のまま(before 不変)
        writeFileSync(join(root, "index.html"), "<h1>EDITED</h1>");
        expect(readFileSync(join(h.dir, "index.html"), "utf8")).toBe(
          "<h1>HEAD</h1>"
        );
      } finally {
        await cleanup(h);
        // cleanup() が worktree を後始末し、ディレクトリが削除されていること
        const wtRoot = h.worktreeRoot ?? h.dir;
        expect(existsSync(wtRoot)).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("serves before from a child directory named like '..demo' inside the git repo", async (ctx) => {
    if (!gitAvailable()) {
      console.log("[skip] git binary is not available; cannot test worktree mode");
      ctx.skip();
      return;
    }
    const repo = mkdtempSync(join(tmpdir(), "uim-wt-dotdot-"));
    try {
      writeFileSync(join(repo, "index.html"), "<h1>REPO ROOT</h1>");
      mkdirSync(join(repo, "..demo"));
      writeFileSync(join(repo, "..demo", "index.html"), "<h1>DEMO</h1>");
      if (!gitInitAndCommit(repo)) {
        console.log("[skip] git commit failed in this environment; cannot test worktree mode");
        ctx.skip();
        return;
      }

      const h = await prepareBefore(join(repo, "..demo"));
      try {
        expect(h.mode).toBe("worktree");
        expect(h.dir).not.toBe(h.worktreeRoot);
        expect(readFileSync(join(h.dir, "index.html"), "utf8")).toBe("<h1>DEMO</h1>");
      } finally {
        await cleanup(h);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(process.platform === "win32")(
    "serves before from the subdirectory when the project is opened through a symlinked path",
    async (ctx) => {
      if (!gitAvailable()) {
        ctx.skip();
        return;
      }
      // macOS の /var → /private/var と同じ状況: git は実体パスを返し、開いたパスは symlink 経由
      const base = mkdtempSync(join(tmpdir(), "uim-wt-link-"));
      const repo = join(base, "real-repo");
      try {
        mkdirSync(join(repo, "app"), { recursive: true });
        writeFileSync(join(repo, "index.html"), "<h1>REPO ROOT</h1>");
        writeFileSync(join(repo, "app", "index.html"), "<h1>APP</h1>");
        if (!gitInitAndCommit(repo)) {
          ctx.skip();
          return;
        }
        symlinkSync(repo, join(base, "link-repo"));
        const h = await prepareBefore(join(base, "link-repo", "app"));
        try {
          expect(h.mode).toBe("worktree");
          expect(h.dir).not.toBe(h.worktreeRoot);
          expect(readFileSync(join(h.dir, "index.html"), "utf8")).toBe("<h1>APP</h1>");
        } finally {
          await cleanup(h);
        }
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
    20_000
  );

  it.skipIf(process.platform === "win32")(
    "does not serve outside the worktree when HEAD has the opened subdirectory as a symlink",
    async (ctx) => {
      if (!gitAvailable()) {
        ctx.skip();
        return;
      }
      const base = mkdtempSync(join(tmpdir(), "uim-wt-escape-"));
      const repo = join(base, "repo");
      const outside = join(base, "outside");
      try {
        mkdirSync(repo);
        mkdirSync(outside);
        writeFileSync(join(outside, "index.html"), "<h1>OUTSIDE</h1>");
        writeFileSync(join(repo, "index.html"), "<h1>REPO ROOT</h1>");
        // HEAD では app → 外部ディレクトリの symlink
        symlinkSync(outside, join(repo, "app"));
        if (!gitInitAndCommit(repo)) {
          ctx.skip();
          return;
        }
        // 作業ツリーでは app を通常のディレクトリに置き換える(未コミット)
        rmSync(join(repo, "app"));
        mkdirSync(join(repo, "app"));
        writeFileSync(join(repo, "app", "index.html"), "<h1>APP</h1>");

        const h = await prepareBefore(join(repo, "app"));
        try {
          expect(h.mode).not.toBe("worktree");
          if (h.dir) {
            expect(readFileSync(join(h.dir, "index.html"), "utf8")).not.toBe("<h1>OUTSIDE</h1>");
          }
          // worktree add 成功後に例外で fallback しても .git/worktrees に残骸を残さないこと
          const wtList = spawnSync("git", ["worktree", "list", "--porcelain"], {
            cwd: repo,
            encoding: "utf8",
          });
          const worktreeEntries = (wtList.stdout ?? "")
            .split("\n")
            .filter((line) => line.startsWith("worktree "));
          expect(worktreeEntries).toHaveLength(1);
        } finally {
          await cleanup(h);
        }
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
    20_000
  );

  it("degrades to snapshot or none (no throw) when the dir is not a git repo", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-nogit-"));
    try {
      writeFileSync(join(root, "file.txt"), "hello");
      // git 未init / git バイナリ不可 のどちらでも例外を投げず degrade する
      const h = await prepareBefore(root);
      expect(["snapshot", "none"]).toContain(h.mode);

      if (h.mode === "snapshot") {
        // 別ディレクトリに内容がコピーされている
        expect(h.dir).not.toBe(root);
        expect(existsSync(join(h.dir, "file.txt"))).toBe(true);
        expect(readFileSync(join(h.dir, "file.txt"), "utf8")).toBe("hello");
      } else {
        // none の場合は before = after 同一ディレクトリ
        expect(h.dir).toBe(root);
      }

      // 例外を投げずここまで到達したこと( degrade 成功)。cleanup る也例外なし。
      await cleanup(h);
      // snapshot の場合は作業ディレクトリが削除されていること(none は noop)
      if (h.mode === "snapshot") {
        expect(existsSync(h.dir)).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("removes a partially-created snapshot dir when cpSync fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-cpfail-root-"));
    const ownSnapPrefix = `uim-snap-${process.pid}-`;
    const before = new Set(
      readdirSync(tmpdir()).filter((entry) => entry.startsWith(ownSnapPrefix))
    );
    try {
      writeFileSync(join(root, "file.txt"), "hello");
      vi.resetModules();
      vi.doMock("node:fs", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:fs")>();
        return {
          ...actual,
          cpSync: vi.fn(() => {
            throw new Error("forced cpSync failure");
          }),
        };
      });
      const { prepareBefore: prepareWithFailingCopy } = await import(
        "./worktree.ts"
      );
      const h = await prepareWithFailingCopy(root);
      expect(h).toMatchObject({
        dir: root,
        mode: "none",
        root,
        worktreeAdded: false,
      });

      const leaked = readdirSync(tmpdir()).filter(
        (entry) => entry.startsWith(ownSnapPrefix) && !before.has(entry)
      );
      expect(leaked).toEqual([]);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sweeps stale UImaneger before and snapshot dirs from tmpdir", () => {
    const staleBefore = join(
      tmpdir(),
      `uim-before-stale-${process.pid}-${Date.now()}`
    );
    const staleSnap = join(
      tmpdir(),
      `uim-snap-stale-${process.pid}-${Date.now()}`
    );
    mkdirSync(staleBefore, { recursive: true });
    mkdirSync(staleSnap, { recursive: true });
    try {
      expect(existsSync(staleBefore)).toBe(true);
      expect(existsSync(staleSnap)).toBe(true);

      sweepStaleBeforeDirs();

      expect(existsSync(staleBefore)).toBe(false);
      expect(existsSync(staleSnap)).toBe(false);
    } finally {
      rmSync(staleBefore, { recursive: true, force: true });
      rmSync(staleSnap, { recursive: true, force: true });
    }
  });

  it("does not sweep before dirs whose encoded pid is still alive", () => {
    const liveBefore = join(
      tmpdir(),
      `uim-before-${process.pid}-${Date.now()}-live`
    );
    mkdirSync(liveBefore, { recursive: true });
    try {
      sweepStaleBeforeDirs();

      expect(existsSync(liveBefore)).toBe(true);
    } finally {
      rmSync(liveBefore, { recursive: true, force: true });
    }
  });

  it("removes stale worktree metadata before deleting marker-backed worktree dirs", async () => {
    const staleWorktree = join(
      tmpdir(),
      `uim-before-stale-worktree-${Date.now()}`
    );
    const sourceRoot = mkdtempSync(join(tmpdir(), "uim-wt-source-"));
    mkdirSync(staleWorktree, { recursive: true });
    writeFileSync(join(staleWorktree, ".uim-worktree-source"), sourceRoot);

    const spawnMock = vi.fn((_cmd: string, args: string[]) => ({
      status: args.includes("remove") ? 1 : 0,
      stdout: "",
      stderr: "",
    }));

    try {
      vi.resetModules();
      vi.doMock("node:child_process", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          spawnSync: spawnMock,
        };
      });
      const { sweepStaleBeforeDirs: sweepWithMockedGit } = await import(
        "./worktree.ts"
      );

      sweepWithMockedGit();

      expect(spawnMock).toHaveBeenCalledWith(
        "git",
        ["worktree", "remove", "--force", staleWorktree],
        expect.objectContaining({ cwd: sourceRoot, encoding: "utf8" })
      );
      expect(spawnMock).toHaveBeenCalledWith(
        "git",
        ["worktree", "prune"],
        expect.objectContaining({ cwd: sourceRoot, encoding: "utf8" })
      );
      expect(existsSync(staleWorktree)).toBe(false);
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
      rmSync(staleWorktree, { recursive: true, force: true });
      rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  it("uses async execFile with GIT_TERMINAL_PROMPT=0, windowsHide, timeout, and maxBuffer in prepareBefore and cleanupBefore", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-wt-async-"));
    const spawnSyncMock = vi.fn(() => {
      throw new Error("spawnSync should not be called on normal async path");
    });
    const execFileCalls: Array<{
      cmd: string;
      args: string[];
      opts: Record<string, unknown>;
    }> = [];
    const execFileMock = vi.fn(
      (
        cmd: string,
        args: string[],
        opts: Record<string, unknown>,
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => {
        execFileCalls.push({ cmd, args, opts });
        if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
          cb(null, `${root}\n`, "");
          return;
        }
        cb(null, "true\n", "");
      }
    );

    try {
      vi.resetModules();
      vi.doMock("node:child_process", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          spawnSync: spawnSyncMock,
          execFile: execFileMock,
        };
      });
      const mod = await import("./worktree.ts");
      const h = await mod.prepareBefore(root);
      expect(h.mode).toBe("worktree");
      expect(spawnSyncMock).not.toHaveBeenCalled();
      expect(execFileCalls.length).toBeGreaterThanOrEqual(4);

      await mod.cleanupBefore(h);
      expect(spawnSyncMock).not.toHaveBeenCalled();
      expect(
        execFileCalls.some(
          (c) => c.args[0] === "worktree" && c.args[1] === "remove"
        )
      ).toBe(true);

      for (const call of execFileCalls) {
        expect(call.cmd).toBe("git");
        expect(call.opts.windowsHide).toBe(true);
        expect(typeof call.opts.timeout).toBe("number");
        expect(call.opts.timeout as number).toBeGreaterThan(0);
        expect(typeof call.opts.maxBuffer).toBe("number");
        expect(call.opts.maxBuffer as number).toBeGreaterThan(0);
        const env = call.opts.env as Record<string, string | undefined>;
        expect(env?.GIT_TERMINAL_PROMPT).toBe("0");
      }
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes GIT_TERMINAL_PROMPT=0, windowsHide, timeout, and maxBuffer to sync git calls in cleanupAllBefore and sweepStaleBeforeDirs", async () => {
    const staleWorktree = join(
      tmpdir(),
      `uim-before-stale-opts-${Date.now()}`
    );
    const sourceRoot = mkdtempSync(join(tmpdir(), "uim-wt-sync-opts-"));
    mkdirSync(staleWorktree, { recursive: true });
    writeFileSync(join(staleWorktree, ".uim-worktree-source"), sourceRoot);

    const spawnMock = vi.fn(
      (_cmd: string, _args: string[], _opts?: Record<string, unknown>) => ({
        status: 0,
        stdout: "",
        stderr: "",
      })
    );

    try {
      vi.resetModules();
      vi.doMock("node:child_process", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          spawnSync: spawnMock,
        };
      });
      const { sweepStaleBeforeDirs: sweepWithMockedGit } = await import(
        "./worktree.ts"
      );

      sweepWithMockedGit();

      expect(spawnMock).toHaveBeenCalled();
      const opts = (spawnMock.mock.calls[0]?.[2] ?? {}) as Record<string, unknown>;
      expect(opts.windowsHide).toBe(true);
      expect(typeof opts.timeout).toBe("number");
      expect(opts.timeout as number).toBeGreaterThan(0);
      expect(typeof opts.maxBuffer).toBe("number");
      expect(opts.maxBuffer as number).toBeGreaterThan(0);
      const env = opts.env as Record<string, string | undefined>;
      expect(env?.GIT_TERMINAL_PROMPT).toBe("0");
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
      rmSync(staleWorktree, { recursive: true, force: true });
      rmSync(sourceRoot, { recursive: true, force: true });
    }
  });

  it("cleans up git worktree metadata when an error occurs after git worktree add succeeds", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-wt-postadd-err-"));
    const execFileCalls: Array<{ args: string[] }> = [];
    const execFileMock = vi.fn(
      (
        _cmd: string,
        args: string[],
        _opts: Record<string, unknown>,
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => {
        execFileCalls.push({ args });
        if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
          // worktree add 成功後の後続処理で失敗させる
          cb(new Error("show-toplevel failed"), "", "fatal");
          return;
        }
        if (
          args[0] === "worktree" &&
          args[1] === "remove" &&
          args.filter((a) => a === "--force").length === 1
        ) {
          // 単一 --force が失敗したケースを模擬し --force --force が呼ばれることを確認
          cb(new Error("remove failed"), "", "fatal");
          return;
        }
        cb(null, "true\n", "");
      }
    );

    try {
      writeFileSync(join(root, "file.txt"), "hello");
      vi.resetModules();
      vi.doMock("node:child_process", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          execFile: execFileMock,
        };
      });
      const mod = await import("./worktree.ts");
      const h = await mod.prepareBefore(root);
      try {
        expect(h.mode).not.toBe("worktree");
        expect(
          execFileCalls.some(
            (c) =>
              c.args[0] === "worktree" &&
              c.args[1] === "remove" &&
              c.args[2] === "--force" &&
              c.args[3] !== "--force"
          )
        ).toBe(true);
        expect(
          execFileCalls.some(
            (c) =>
              c.args[0] === "worktree" &&
              c.args[1] === "remove" &&
              c.args[2] === "--force" &&
              c.args[3] === "--force"
          )
        ).toBe(true);
        expect(
          execFileCalls.some(
            (c) => c.args[0] === "worktree" && c.args[1] === "prune"
          )
        ).toBe(false);
      } finally {
        await mod.cleanupBefore(h);
      }
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips heavy build/cache directories and symlinks vendor/.venv/venv in snapshot mode", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-snap-skip-"));
    const skippedOnlyDirs = ["target", ".nuxt", ".svelte-kit", "__pycache__"];
    const linkedDepDirs = [".venv", "venv", "vendor"];
    try {
      writeFileSync(join(root, "index.html"), "<h1>OK</h1>");
      for (const dir of [...skippedOnlyDirs, ...linkedDepDirs]) {
        mkdirSync(join(root, dir), { recursive: true });
        writeFileSync(join(root, dir, "dummy.txt"), "dep-or-cache");
      }

      const h = await prepareBefore(root, { snapshotLimits: { maxFiles: 2 } });
      try {
        expect(h.mode).toBe("snapshot");
        expect(existsSync(join(h.dir, "index.html"))).toBe(true);
        for (const dir of skippedOnlyDirs) {
          expect(existsSync(join(h.dir, dir))).toBe(false);
        }
        for (const dir of linkedDepDirs) {
          const linkedPath = join(h.dir, dir);
          expect(existsSync(linkedPath)).toBe(true);
          expect(lstatSync(linkedPath).isSymbolicLink()).toBe(true);
          expect(realpathSync(linkedPath)).toBe(realpathSync(join(root, dir)));
          expect(readFileSync(join(linkedPath, "dummy.txt"), "utf8")).toBe(
            "dep-or-cache"
          );
        }
      } finally {
        await cleanup(h);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("degrades to none and cleans up temp dir when snapshot exceeds maxFiles limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-snap-maxfiles-"));
    const ownSnapPrefix = `uim-snap-${process.pid}-`;
    const before = new Set(
      readdirSync(tmpdir()).filter((entry) => entry.startsWith(ownSnapPrefix))
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i += 1) {
        writeFileSync(join(root, `file-${i}.txt`), "x");
      }

      const h = await prepareBefore(root, { snapshotLimits: { maxFiles: 3 } });

      expect(h).toMatchObject({
        dir: root,
        mode: "none",
        root,
        worktreeAdded: false,
      });
      expect(warnSpy).toHaveBeenCalled();

      const leaked = readdirSync(tmpdir()).filter(
        (entry) => entry.startsWith(ownSnapPrefix) && !before.has(entry)
      );
      expect(leaked).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("degrades to none and cleans up temp dir when snapshot exceeds maxBytes limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-snap-maxbytes-"));
    const ownSnapPrefix = `uim-snap-${process.pid}-`;
    const before = new Set(
      readdirSync(tmpdir()).filter((entry) => entry.startsWith(ownSnapPrefix))
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(join(root, "large.bin"), Buffer.alloc(2048, 0x61));

      const h = await prepareBefore(root, {
        snapshotLimits: { maxBytes: 1024 },
      });

      expect(h).toMatchObject({
        dir: root,
        mode: "none",
        root,
        worktreeAdded: false,
      });
      expect(warnSpy).toHaveBeenCalled();

      const leaked = readdirSync(tmpdir()).filter(
        (entry) => entry.startsWith(ownSnapPrefix) && !before.has(entry)
      );
      expect(leaked).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("degrades to none and cleans up temp dir when snapshot exceeds maxFiles with empty directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-snap-emptydirs-"));
    const ownSnapPrefix = `uim-snap-${process.pid}-`;
    const before = new Set(
      readdirSync(tmpdir()).filter((entry) => entry.startsWith(ownSnapPrefix))
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i += 1) {
        mkdirSync(join(root, `empty-${i}`));
      }

      const h = await prepareBefore(root, { snapshotLimits: { maxFiles: 3 } });

      expect(h).toMatchObject({
        dir: root,
        mode: "none",
        root,
        worktreeAdded: false,
      });
      expect(warnSpy).toHaveBeenCalled();

      const leaked = readdirSync(tmpdir()).filter(
        (entry) => entry.startsWith(ownSnapPrefix) && !before.has(entry)
      );
      expect(leaked).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("symlinks nested vendor, .venv, and venv directories in snapshot mode without copying their contents", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-snap-nested-deps-"));
    const nestedDeps = [
      { dir: join("packages", "site", "vendor"), file: "autoload.php", content: "<?php" },
      { dir: join("services", "api", ".venv"), file: "pyvenv.cfg", content: "home = /usr" },
      { dir: join("apps", "legacy", "venv"), file: "pyvenv.cfg", content: "home = /usr" },
    ];
    try {
      writeFileSync(join(root, "index.html"), "<h1>ROOT</h1>");
      for (const dep of nestedDeps) {
        mkdirSync(join(root, dep.dir), { recursive: true });
        writeFileSync(join(root, dep.dir, dep.file), dep.content);
      }

      const h = await prepareBefore(root, { snapshotLimits: { maxFiles: 12 } });
      try {
        expect(h.mode).toBe("snapshot");
        for (const dep of nestedDeps) {
          const linkedPath = join(h.dir, dep.dir);
          expect(existsSync(linkedPath)).toBe(true);
          expect(lstatSync(linkedPath).isSymbolicLink()).toBe(true);
          expect(realpathSync(linkedPath)).toBe(realpathSync(join(root, dep.dir)));
          expect(readFileSync(join(linkedPath, dep.file), "utf8")).toBe(dep.content);
        }
      } finally {
        await cleanup(h);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to git worktree remove --force --force after rmSync in cleanupBefore without repo-wide prune", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-wt-cleanup-order-"));
    const wtRoot = mkdtempSync(join(tmpdir(), "uim-before-order-"));
    let wtExistsDuringDoubleForce: boolean | null = null;
    const callOrder: string[] = [];

    const execFileMock = vi.fn(
      (
        _cmd: string,
        args: string[],
        _opts: Record<string, unknown>,
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => {
        if (args[0] === "worktree" && args[1] === "remove") {
          const forceCount = args.filter((a) => a === "--force").length;
          if (forceCount === 1) {
            callOrder.push("remove-force");
            // 単一 --force がロック等で失敗してディレクトリが残った状態を模擬
            cb(new Error("cannot remove a locked working tree"), "", "locked");
            return;
          }
          if (forceCount === 2) {
            callOrder.push("remove-double-force");
            wtExistsDuringDoubleForce = existsSync(wtRoot);
            cb(null, "", "");
            return;
          }
        }
        if (args[0] === "worktree" && args[1] === "prune") {
          callOrder.push("prune");
          cb(null, "", "");
          return;
        }
        cb(null, "", "");
      }
    );

    try {
      vi.resetModules();
      vi.doMock("node:child_process", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          execFile: execFileMock,
        };
      });
      const { cleanupBefore: cleanupWithMock } = await import("./worktree.ts");

      await cleanupWithMock({
        dir: wtRoot,
        mode: "worktree",
        root,
        worktreeAdded: true,
        worktreeRoot: wtRoot,
      });

      expect(callOrder).toEqual(["remove-force", "remove-double-force"]);
      expect(wtExistsDuringDoubleForce).toBe(false);
      expect(existsSync(wtRoot)).toBe(false);
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
      rmSync(wtRoot, { recursive: true, force: true });
    }
  });

  it("tracks in-flight worktree creation and cleanup in liveBeforeHandles so cleanupAllBefore cleans them up", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-wt-inflight-"));
    const spawnSyncCalls: Array<{ args: string[] }> = [];
    const spawnSyncMock = vi.fn((_cmd: string, args: string[]) => {
      spawnSyncCalls.push({ args });
      return { status: 0, stdout: "", stderr: "" };
    });

    let releaseWorktreeAdd: (() => void) | null = null;
    let worktreeAddStartedResolve!: () => void;
    const worktreeAddStarted = new Promise<void>((r) => {
      worktreeAddStartedResolve = r;
    });

    let releaseCleanupRemove: (() => void) | null = null;
    let cleanupRemoveStartedResolve!: () => void;
    const cleanupRemoveStarted = new Promise<void>((r) => {
      cleanupRemoveStartedResolve = r;
    });

    let pauseWorktreeAdd = true;
    let pauseCleanupRemove = false;

    const execFileMock = vi.fn(
      (
        _cmd: string,
        args: string[],
        _opts: Record<string, unknown>,
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => {
        if (args[0] === "worktree" && args[1] === "add" && pauseWorktreeAdd) {
          releaseWorktreeAdd = () => cb(new Error("aborted during shutdown"), "", "");
          worktreeAddStartedResolve();
          return;
        }
        if (args[0] === "worktree" && args[1] === "remove" && pauseCleanupRemove) {
          releaseCleanupRemove = () => cb(null, "", "");
          cleanupRemoveStartedResolve();
          return;
        }
        if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
          cb(null, `${root}\n`, "");
          return;
        }
        cb(null, "true\n", "");
      }
    );

    try {
      vi.resetModules();
      vi.doMock("node:child_process", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          spawnSync: spawnSyncMock,
          execFile: execFileMock,
        };
      });
      const mod = await import("./worktree.ts");

      // Part A: worktree add 実行中に cleanupAllBefore() が走っても追跡されていること
      const pendingPrepare = mod.prepareBefore(root);
      await worktreeAddStarted;
      mod.cleanupAllBefore();
      expect(
        spawnSyncCalls.some(
          (c) => c.args[0] === "worktree" && c.args[1] === "remove"
        )
      ).toBe(true);
      releaseWorktreeAdd!();
      const degraded = await pendingPrepare;
      await mod.cleanupBefore(degraded);

      // Part B: cleanupBefore の await 中に cleanupAllBefore() が走っても追跡されていること
      spawnSyncCalls.length = 0;
      pauseWorktreeAdd = false;
      const h = await mod.prepareBefore(root);
      expect(h.mode).toBe("worktree");

      pauseCleanupRemove = true;
      const pendingCleanup = mod.cleanupBefore(h);
      await cleanupRemoveStarted;
      mod.cleanupAllBefore();
      expect(
        spawnSyncCalls.some(
          (c) => c.args[0] === "worktree" && c.args[1] === "remove"
        )
      ).toBe(true);
      releaseCleanupRemove!();
      await pendingCleanup;

      // cleanupBefore 完了後は追跡から外れていること
      spawnSyncCalls.length = 0;
      mod.cleanupAllBefore();
      expect(spawnSyncCalls).toHaveLength(0);
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("kills active async git child processes with SIGKILL before cleanupAllBefore removes worktrees", async () => {
    const root = mkdtempSync(join(tmpdir(), "uim-wt-killchild-"));
    const events: string[] = [];
    const spawnSyncMock = vi.fn((_cmd: string, args: string[]) => {
      events.push(`spawnSync:${args[0]}:${args[1]}`);
      return { status: 0, stdout: "", stderr: "" };
    });

    let releaseWorktreeAdd: (() => void) | null = null;
    let worktreeAddStartedResolve!: () => void;
    const worktreeAddStarted = new Promise<void>((r) => {
      worktreeAddStartedResolve = r;
    });

    const fakeChild = {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      killed: false,
      kill: vi.fn((sig?: NodeJS.Signals) => {
        events.push(`kill:${sig ?? "SIGTERM"}`);
        fakeChild.killed = true;
        return true;
      }),
    };

    const execFileMock = vi.fn(
      (
        _cmd: string,
        args: string[],
        _opts: Record<string, unknown>,
        cb: (err: Error | null, stdout: string, stderr: string) => void
      ) => {
        if (args[0] === "worktree" && args[1] === "add") {
          releaseWorktreeAdd = () => cb(new Error("killed"), "", "");
          worktreeAddStartedResolve();
          return fakeChild;
        }
        cb(null, "true\n", "");
        return { exitCode: 0, signalCode: null, killed: false, kill: vi.fn() };
      }
    );

    try {
      vi.resetModules();
      vi.doMock("node:child_process", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          spawnSync: spawnSyncMock,
          execFile: execFileMock,
        };
      });
      const mod = await import("./worktree.ts");

      const pending = mod.prepareBefore(root);
      await worktreeAddStarted;
      mod.cleanupAllBefore();

      expect(fakeChild.kill).toHaveBeenCalledWith("SIGKILL");
      const killIdx = events.indexOf("kill:SIGKILL");
      const removeIdx = events.indexOf("spawnSync:worktree:remove");
      expect(killIdx).toBeGreaterThanOrEqual(0);
      expect(removeIdx).toBeGreaterThan(killIdx);

      releaseWorktreeAdd!();
      const degraded = await pending;
      await mod.cleanupBefore(degraded);
    } finally {
      vi.doUnmock("node:child_process");
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it.each([
  ["AC-3A-46 resync_rolls_back_to_previous_head_when_checkout_fails", "rollback"],
  ["resync returns BEFORE_UNAVAILABLE if the Before top disappears", "missing"],
  ...(process.platform === "win32" ? [["resync restores junctions after a partial detach", "partial"] as const] : []),
  ["resync restores dependencies when both checkouts fail", "double"],
  ["resync tolerates a dangling dependency after its source disappears", "dangling"],
] as const)("%s", async (_, scenario) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "uim-source-")));
  const dir = mkdtempSync(join(tmpdir(), "uim-before-"));
  const dependency = join(root, "node_modules");
  const link = join(dir, "node_modules");
  let detached = false;
  const previous = "a".repeat(40);
  const next = "b".repeat(40);
  const execFile = vi.fn((
    cmd: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; windowsHide: boolean },
    callback: (err: Error | null, stdout: string, stderr: string) => void
  ) => {
    if (args[0] === "checkout" && scenario === "double") {
      // Windows では検査前に junction を外す。他 OS では checkout による削除を再現する。
      if (process.platform !== "win32" && args.includes(next)) unlinkSync(link);
      detached = !lstatSync(link, { throwIfNoEntry: false });
      return callback(new Error("index.lock"), "", "");
    }
    if (scenario === "rollback" && args[0] === "checkout" && args.includes(next)) return callback(new Error("failed"), "", "");
    if (scenario === "missing" && options.cwd === dir && args.includes("--show-toplevel")) {
      return callback(null, join(dir, "missing"), "");
    }
    const out = args.includes("--absolute-git-dir") ? root : args.includes("--show-toplevel") ? options.cwd :
      args[0] === "rev-parse" ? options.cwd === dir ? previous : next : "";
    callback(null, out, "");
  });
  try {
    if (scenario === "double" || scenario === "dangling" || scenario === "partial") {
      mkdirSync(dependency);
      symlinkSync(dependency, link, process.platform === "win32" ? "junction" : "dir");
      if (scenario === "dangling") rmSync(dependency, { recursive: true });
    }
    if (scenario === "partial") {
      mkdirSync(join(root, "vendor"));
      symlinkSync(join(root, "vendor"), join(dir, "vendor"), "junction");
      vi.doMock("node:fs", async importOriginal => ({
        ...await importOriginal<typeof import("node:fs")>(),
        unlinkSync(path: string) {
          if (path === join(dir, "vendor")) {
            detached = !lstatSync(link, { throwIfNoEntry: false });
            throw new Error("locked junction");
          }
          unlinkSync(path);
        },
      }));
    }
    writeFileSync(join(dir, ".uim-worktree-source"), root);
    writeFileSync(join(dir, ".git"), "gitdir: " + root);
    writeFileSync(join(root, "gitdir"), join(dir, ".git"));
    vi.resetModules();
    vi.doMock("node:child_process", async importOriginal => ({
      ...await importOriginal<typeof import("node:child_process")>(), execFile,
    }));
    const { resyncBeforeWorktree } = await import("./worktree.ts");
    const result = resyncBeforeWorktree({
      mode: "worktree", worktreeAdded: true, root, worktreeRoot: dir, dir,
    });
    if (scenario === "partial" || scenario === "missing") {
      await expect(result).rejects.toMatchObject({ status: 409, code: "BEFORE_UNAVAILABLE" });
      if (scenario === "partial") {
        expect(detached).toBe(true);
        expect(realpathSync.native(link)).toBe(realpathSync.native(dependency));
      }
      expect(execFile.mock.calls.some(([, args]) => args[0] === "checkout")).toBe(false);
      return;
    }
    if (scenario === "dangling") {
      await expect(result).resolves.toEqual({ head: next, previousHead: previous, changed: true });
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      return;
    }
    await expect(result).rejects.toThrow("checkout failed");
    if (scenario === "double") {
      expect(detached).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(realpathSync.native(link)).toBe(realpathSync.native(dependency));
    }
    expect(execFile.mock.calls.find(([, args]) => args[0] === "ls-files")?.[1])
      .toEqual(expect.arrayContaining(["--others", "--exclude-standard", "-z"]));
    const checkouts = execFile.mock.calls.filter(([, args]) => args[0] === "checkout");
    expect(checkouts.map(([, args, opts]) => [opts.cwd, args])).toEqual(
      [next, previous].map(sha => [dir, ["checkout", "--detach", "--force", sha]])
    );
    for (const [cmd, , opts] of execFile.mock.calls) {
      expect(cmd).toBe("git");
      expect(opts.env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(opts.timeout).toBeGreaterThan(0);
      expect(opts.windowsHide).toBe(true);
    }
  } finally {
    vi.doUnmock("node:fs");
    vi.doUnmock("node:child_process");
    vi.resetModules();
    rmSync(dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
