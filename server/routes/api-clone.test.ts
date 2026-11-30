// @vitest-environment node
// clone の資源管理: 失敗後に dest が残らない / 同じ dest への並行 clone は 409。
// 偽の git を PATH の先頭に置いて検証する(POSIX のみ)。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  api,
  cleanupActiveCloneDirsSync,
  sweepStaleCloneDirs,
} from "./api.ts";
import { killAllChildrenSync } from "../lib/runner.ts";
import { env } from "../lib/env.ts";

const app = new Hono();
app.route("/api", api);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const repo = "https://example.invalid/owner/repo.git";

describe.skipIf(process.platform === "win32")("POST /api/project/clone resources", () => {
  let ws: string;
  let bin: string;
  let prevPath: string | undefined;
  let prevWs: string;

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "uim-clone-ws-"));
    bin = mkdtempSync(join(tmpdir(), "uim-clone-bin-"));
    prevPath = process.env.PATH;
    prevWs = env.workspacesDir;
    (env as { workspacesDir: string }).workspacesDir = ws;
    // 最後の引数(dest)に部分的なファイルを作ってから失敗する偽 git。
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
for a in "$@"; do dest="$a"; done
mkdir -p "$dest/.git"
sleep \${FAKE_GIT_SLEEP:-0}
[ -n "$FAKE_GIT_OK" ] && exit 0
echo "fatal: simulated failure" >&2
exit 128
`
    );
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}${delimiter}${prevPath ?? ""}`;
  });
  afterEach(() => {
    process.env.PATH = prevPath;
    (env as { workspacesDir: string }).workspacesDir = prevWs;
    rmSync(ws, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
    delete process.env.FAKE_GIT_SLEEP;
    delete process.env.FAKE_GIT_OK;
  });

  const post = () =>
    app.request("/api/project/clone", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo }),
    });

  it("clone が失敗しても dest も一時ディレクトリも残らない", async () => {
    const res = await post();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(readdirSync(ws)).toEqual([]);
  });

  it("clone 成功時は一時ディレクトリが dest に確定される", async () => {
    process.env.FAKE_GIT_OK = "1";
    await post();
    const entries = readdirSync(ws);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/^repo-[0-9a-f]{10}$/);
    expect(existsSync(join(ws, entries[0], ".git"))).toBe(true);
  });

  it("同じ dest への並行 clone は片方が 409", async () => {
    process.env.FAKE_GIT_SLEEP = "1";
    const first = post();
    await sleep(300);
    const second = await post();
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toContain("クローン");
    await first;
    expect(readdirSync(ws)).toEqual([]);
    // ロックは完了後に解放される
    process.env.FAKE_GIT_SLEEP = "0";
    expect((await post()).status).not.toBe(409);
  }, 15_000);

  it("cleanupActiveCloneDirsSync で進行中 clone の .clone-<uuid> を同期削除する", async () => {
    process.env.FAKE_GIT_SLEEP = "5";
    const pending = post();
    // 一時ディレクトリが作られるまで待つ
    let tmpEntries: string[] = [];
    for (let i = 0; i < 40; i++) {
      tmpEntries = readdirSync(ws).filter((n) => n.startsWith(".clone-"));
      if (tmpEntries.length > 0) break;
      await sleep(50);
    }
    expect(tmpEntries).toHaveLength(1);
    killAllChildrenSync();
    cleanupActiveCloneDirsSync();
    // 非同期 rm を待たずに即座に消えていること
    expect(readdirSync(ws)).toEqual([]);
    await Promise.resolve(pending).catch(() => {});
  }, 15_000);

  it("sweepStaleCloneDirs は .clone-<uuid> のみ削除し無関係なディレクトリは残す", () => {
    const staleUuid = ".clone-12345678-1234-4123-8123-1234567890ab";
    const unrelatedDir = "repo-0123456789";
    const nonUuidCloneDir = ".clone-keep-me";
    const staleFile = ".clone-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    mkdirSync(join(ws, staleUuid, ".git"), { recursive: true });
    mkdirSync(join(ws, unrelatedDir), { recursive: true });
    mkdirSync(join(ws, nonUuidCloneDir), { recursive: true });
    writeFileSync(join(ws, staleFile), "not a dir");

    sweepStaleCloneDirs(ws);

    const remaining = readdirSync(ws).sort();
    expect(remaining).toEqual([nonUuidCloneDir, staleFile, unrelatedDir].sort());
  });
});
