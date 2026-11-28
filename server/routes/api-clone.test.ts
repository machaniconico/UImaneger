// @vitest-environment node
// clone の資源管理: 失敗後に dest が残らない / 同じ dest への並行 clone は 409。
// 偽の git を PATH の先頭に置いて検証する(POSIX のみ)。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { api } from "./api.ts";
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
});
