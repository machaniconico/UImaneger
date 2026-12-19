// 起動スクリプトの検証: 子プロセスで server/index.ts を起動し、終了コードと出力を見る。
import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(fileURLToPath(import.meta.url), "../..");

interface Result {
  code: number | null;
  ready: boolean;
  out: string;
}

// リポジトリ直下の .env に開発者が UIM_ALLOW_REMOTE=1 や UIM_WORKSPACES_DIR 等を書いていても
// env.ts の `if (process.env[key] === undefined)` で注入されないよう、関連キーを空文字で隔離する。
const ISOLATED_ENV_DEFAULTS: Record<string, string> = {
  UIM_HOST: "",
  UIM_SERVER_PORT: "",
  UIM_CLIENT_PORT: "",
  UIM_ALLOW_REMOTE: "",
  UIM_WORKSPACES_DIR: "",
  UIM_EDIT_MODEL: "",
  ANTHROPIC_API_KEY: "",
  NODE_ENV: "",
};

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(base)) {
    if (key.startsWith("UIM_") || key === "ANTHROPIC_API_KEY") delete base[key];
  }
  return { ...base, ...ISOLATED_ENV_DEFAULTS, UIM_LLM_SETTINGS_PATH: process.env.UIM_LLM_SETTINGS_PATH, ...extra };
}

/**
 * 終了を待つか、waitFor が出力に現れた時点で(必要なら onReady 実行後に) teardown する。
 * Windows では SIGTERM が強制終了になり exit code が非 0 になり得るため、
 * 起動成功判定 (ready) と teardown の終了コード (code) を分離して返す。
 */
function run(
  extra: Record<string, string>,
  waitFor?: RegExp,
  cwd = repoRoot,
  onReady?: () => Promise<void>
): Promise<Result> {
  return new Promise((resolveRun, rejectRun) => {
    // テストサーバが実ユーザの本番孤児レジストリ (/tmp/uim-<uid>) を掃除しないよう一時 TMPDIR へ隔離する。
    const testTmp = mkdtempSync(join(tmpdir(), "uim-startup-tmp-"));
    const cleanupTmp = () => {
      try {
        rmSync(testTmp, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };
    const child = spawn(process.execPath, ["--import", "tsx", join(repoRoot, "server/index.ts")], {
      cwd,
      env: childEnv({ TMPDIR: testTmp, TEMP: testTmp, TMP: testTmp, ...extra }),
    });
    let out = "";
    let done = false;
    let ready = false;
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cleanupTmp();
      resolveRun({ code, ready, out });
    };
    const onData = (d: Buffer) => {
      out += d.toString();
      if (waitFor && !ready && waitFor.test(out)) {
        ready = true;
        Promise.resolve(onReady?.())
          .then(() => {
            child.kill("SIGTERM");
          })
          .catch((err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            child.kill("SIGKILL");
            cleanupTmp();
            rejectRun(err);
          });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => finish(code));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(-1);
    }, 25_000);
  });
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
    s.on("error", rej);
  });
}

function expectOneLineError(r: Result, pattern: RegExp) {
  expect(r.code).toBe(1);
  expect(r.out).toMatch(pattern);
  expect(r.out).not.toMatch(/\n\s+at /); // スタックトレースを出さない
  expect(r.out).not.toMatch(/uncaughtException/);
}

describe("起動時の設定検証", () => {
  it("UIM_SERVER_PORT=abc は 1 行の日本語エラーで exit 1", async () => {
    expectOneLineError(await run({ UIM_SERVER_PORT: "abc" }), /UIM_SERVER_PORT.*1〜65535/);
  }, 30_000);

  it("UIM_SERVER_PORT=99999 / 0 も exit 1", async () => {
    expectOneLineError(await run({ UIM_SERVER_PORT: "99999" }), /UIM_SERVER_PORT/);
    expectOneLineError(await run({ UIM_SERVER_PORT: "0" }), /UIM_SERVER_PORT/);
  }, 60_000);

  it("UIM_HOST=999.1.1.1 は ENOTFOUND のスタックでなく 1 行エラー", async () => {
    expectOneLineError(
      await run({ UIM_HOST: "999.1.1.1", UIM_ALLOW_REMOTE: "1", UIM_SERVER_PORT: String(await freePort()) }),
      /UIM_HOST.*999\.1\.1\.1/
    );
  }, 30_000);

  it("サーバとクライアントのポートが同値なら exit 1", async () => {
    const p = String(await freePort());
    expectOneLineError(await run({ UIM_SERVER_PORT: p, UIM_CLIENT_PORT: p }), /同じ|同値/);
  }, 30_000);

  it("複数の問題はそれぞれ 1 行で出す", async () => {
    const r = await run({ UIM_SERVER_PORT: "abc", UIM_CLIENT_PORT: "0" });
    expectOneLineError(r, /UIM_SERVER_PORT/);
    expect(r.out).toMatch(/UIM_CLIENT_PORT/);
  }, 30_000);

  it("ポート使用中は EADDRINUSE のスタックでなく 1 行エラー", async () => {
    const blocker = createServer();
    await new Promise<void>((res) => blocker.listen(0, "127.0.0.1", () => res()));
    const port = (blocker.address() as { port: number }).port;
    try {
      expectOneLineError(await run({ UIM_SERVER_PORT: String(port) }), /使用中/);
    } finally {
      blocker.close();
    }
  }, 30_000);

  it("npm run dev でも UIM_SERVER_PORT=abc はスタックなしの 1 行日本語診断で exit 1", async () => {
    const testTmp = mkdtempSync(join(tmpdir(), "uim-dev-startup-"));
    try {
      const env = childEnv({
        TMPDIR: testTmp,
        TEMP: testTmp,
        TMP: testTmp,
        UIM_SERVER_PORT: "abc",
      });
      const r = await new Promise<Result>((resolveRun) => {
        const child =
          process.platform === "win32"
            ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm run dev"], {
                cwd: repoRoot,
                env,
              })
            : spawn("npm", ["run", "dev"], { cwd: repoRoot, env });
        let out = "";
        child.stdout.on("data", (d) => (out += d.toString()));
        child.stderr.on("data", (d) => (out += d.toString()));
        child.on("exit", (code) => resolveRun({ code, ready: false, out }));
      });
      expectOneLineError(r, /UIM_SERVER_PORT.*1〜65535/);
      expect(r.out).not.toMatch(/at parsePort|failed to load config|\[client\]|\[server\]/);
    } finally {
      rmSync(testTmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("check-startup.ts は解決不能ホスト名も事前検証で 1 行エラー exit 1 にする", async () => {
    const r = await new Promise<Result>((resolveRun) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", join(repoRoot, "server/lib/check-startup.ts")],
        {
          cwd: repoRoot,
          env: childEnv({ UIM_HOST: "nonexistent-uim-host.invalid" }),
        }
      );
      let out = "";
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (out += d.toString()));
      child.on("exit", (code) => resolveRun({ code, ready: false, out }));
    });
    expectOneLineError(r, /UIM_HOST.*解決できません/);
  }, 30_000);
});

describe("ループバック以外への bind", () => {
  it("UIM_HOST=0.0.0.0 は UIM_ALLOW_REMOTE なしで起動拒否 (exit 1)", async () => {
    const r = await run({ UIM_HOST: "0.0.0.0", UIM_SERVER_PORT: String(await freePort()) });
    expectOneLineError(r, /UIM_ALLOW_REMOTE=1/);
    expect(r.out).not.toMatch(/listening/);
  }, 30_000);

  it("UIM_ALLOW_REMOTE=1 なら起動でき、強い警告を出し、実際に接続できる (項目9)", async () => {
    const port = await freePort();
    let status = 0;
    const r = await run(
      { UIM_HOST: "0.0.0.0", UIM_ALLOW_REMOTE: "1", UIM_SERVER_PORT: String(port) },
      /listening/,
      repoRoot,
      async () => {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        status = res.status;
      }
    );
    expect(r.ready).toBe(true);
    expect(r.out).toMatch(/警告.*認証/);
    expect(status).toBe(200);
  }, 30_000);

  it("UIM_HOST=[::1] で起動でき、URL は http://[::1]:port 形式で表示される (項目6)", async () => {
    const port = await freePort();
    const r = await run(
      { UIM_HOST: "[::1]", UIM_SERVER_PORT: String(port) },
      /listening/
    );
    expect(r.ready).toBe(true);
    expect(r.out).toContain(`http://[::1]:${port}`);
  }, 30_000);
});

describe("ANTHROPIC_API_KEY プレースホルダ", () => {
  it("sk-ant-xxxxxxxx は未設定扱いの警告を出す", async () => {
    const r = await run(
      { ANTHROPIC_API_KEY: "sk-ant-xxxxxxxx", UIM_SERVER_PORT: String(await freePort()) },
      /listening[\s\S]*ANTHROPIC_API_KEY 未設定|ANTHROPIC_API_KEY 未設定[\s\S]*listening/
    );
    expect(r.ready).toBe(true);
    expect(r.out).toMatch(/ANTHROPIC_API_KEY 未設定/);
  }, 30_000);
});

describe(".env の解決", () => {
  it("リポジトリ外の cwd から起動しても .env のパスはリポジトリ直下", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "uim-cwd-"));
    try {
      const envModuleUrl = pathToFileURL(join(repoRoot, "server/lib/env.ts")).href;
      const r = await new Promise<string>((res) => {
        const c = spawn(
          process.execPath,
          [
            "--import",
            pathToFileURL(join(repoRoot, "node_modules/tsx/dist/loader.mjs")).href,
            "-e",
            `import(${JSON.stringify(envModuleUrl)}).then(m=>console.log(JSON.stringify({p:m.dotenvPath,w:m.env.workspacesDir})))`,
          ],
          { cwd, env: childEnv({}) }
        );
        let o = "";
        c.stdout.on("data", (d) => (o += d));
        c.on("exit", () => res(o));
      });
      const parsed = JSON.parse(r.trim().split("\n").pop() ?? "{}");
      expect(parsed.p).toBe(join(repoRoot, ".env"));
      expect(parsed.w).toBe(join(repoRoot, "workspaces"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});

it("AC-3C-98: 保存済みキーがあるとき起動時の未設定警告を出さず、anthropic でキーが無いときは ANTHROPIC_API_KEY 未設定 を出す", async () => {
  const temp = mkdtempSync(join(tmpdir(), "uim-llm-start-"));
  const path = join(temp, "settings.json");
  const start = async () => run({
    UIM_LLM_SETTINGS_PATH: path, UIM_SERVER_PORT: String(await freePort()),
  }, /許可 Origin/);
  try {
    const missing = await start();
    expect(missing.ready).toBe(true);
    expect(missing.out).toContain("ANTHROPIC_API_KEY 未設定");
    writeFileSync(path, JSON.stringify({
      version: 1, activeProvider: "openai", providers: { openai: { apiKey: "test-file-key" } },
    }), { mode: 0o600 });
    const saved = await start();
    expect(saved.ready).toBe(true);
    expect(saved.out).not.toMatch(/API_KEY 未設定|test-file-key/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);
