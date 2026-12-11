// @vitest-environment node
// clone の資源管理: 失敗後に dest が残らない / 同じ dest への並行 clone は 409。
// 偽の git を PATH の先頭に置いて検証する(POSIX のみ)。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { spawnSync } from "node:child_process";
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
[ -n "$FAKE_GIT_MONOREPO" ] && mkdir -p "$dest/apps/web" && echo "<h1>web</h1>" > "$dest/apps/web/index.html"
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
    delete process.env.FAKE_GIT_MONOREPO;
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

  it("clone 後の起動失敗は clone 先を返し、そこからサブアプリ候補を取得できる", async () => {
    process.env.FAKE_GIT_OK = "1";
    process.env.FAKE_GIT_MONOREPO = "1";

    const res = await post();

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; cloneRoot: string };
    expect(body.error).toBeTruthy();
    expect(body.cloneRoot).toBe(join(ws, readdirSync(ws)[0]));
    const subApps = await app.request(
      `/api/project/subapps?root=${encodeURIComponent(body.cloneRoot)}`
    );
    expect(
      ((await subApps.json()) as { apps: { relPath: string }[] }).apps.map((a) => a.relPath)
    ).toEqual(["apps/web"]);
  });

  it("clone 自体の失敗では clone 先を返さない", async () => {
    const res = await post();
    expect(await res.json()).not.toHaveProperty("cloneRoot");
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
      tmpEntries = readdirSync(ws).filter(
        (n) => n.startsWith(".clone-") && !n.endsWith(".owner.json")
      );
      if (tmpEntries.length > 0) break;
      await sleep(50);
    }
    expect(tmpEntries).toHaveLength(1);
    // 進行中（生存 PID）の clone は別サーバ起動時の sweepStaleCloneDirs で消されないこと
    sweepStaleCloneDirs(ws);
    expect(existsSync(join(ws, tmpEntries[0]))).toBe(true);

    killAllChildrenSync();
    cleanupActiveCloneDirsSync();
    // 非同期 rm を待たずに即座に消えていること（マーカーも含め空）
    expect(readdirSync(ws)).toEqual([]);
    await Promise.resolve(pending).catch(() => {});
  }, 15_000);

  it("sweepStaleCloneDirs は終了済み PID マーカーのある .clone-<uuid> のみ削除し、生存中・無マーカー・無関係は残す", () => {
    // 確実に終了済みの PID を取得
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = exited.pid!;
    expect(deadPid).toBeGreaterThan(0);

    const deadUuid = ".clone-12345678-1234-4123-8123-1234567890ab";
    const liveUuid = ".clone-22222222-1234-4123-8123-1234567890ab";
    const unmarkedUuid = ".clone-33333333-1234-4123-8123-1234567890ab";
    const unrelatedDir = "repo-0123456789";
    const nonUuidCloneDir = ".clone-keep-me";
    const staleFile = ".clone-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    mkdirSync(join(ws, deadUuid, ".git"), { recursive: true });
    writeFileSync(
      join(ws, `${deadUuid}.owner.json`),
      JSON.stringify({ app: "UImaneger", pid: deadPid })
    );
    mkdirSync(join(ws, liveUuid, ".git"), { recursive: true });
    writeFileSync(
      join(ws, `${liveUuid}.owner.json`),
      JSON.stringify({ app: "UImaneger", pid: process.pid })
    );
    mkdirSync(join(ws, unmarkedUuid), { recursive: true });
    mkdirSync(join(ws, unrelatedDir), { recursive: true });
    mkdirSync(join(ws, nonUuidCloneDir), { recursive: true });
    writeFileSync(join(ws, staleFile), "not a dir");

    sweepStaleCloneDirs(ws);

    expect(existsSync(join(ws, deadUuid))).toBe(false);
    expect(existsSync(join(ws, `${deadUuid}.owner.json`))).toBe(false);
    expect(existsSync(join(ws, liveUuid))).toBe(true);
    expect(existsSync(join(ws, `${liveUuid}.owner.json`))).toBe(true);
    expect(existsSync(join(ws, unmarkedUuid))).toBe(true);
    expect(existsSync(join(ws, unrelatedDir))).toBe(true);
    expect(existsSync(join(ws, nonUuidCloneDir))).toBe(true);
    expect(existsSync(join(ws, staleFile))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)(
    "sweepStaleCloneDirs はディレクトリ削除に失敗したとき所有者マーカーを残す",
    () => {
      const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = exited.pid!;
      const stuckUuid = ".clone-44444444-1234-4123-8123-1234567890ab";
      const stuckDir = join(ws, stuckUuid);
      const markerPath = join(ws, `${stuckUuid}.owner.json`);
      mkdirSync(join(stuckDir, "sub"), { recursive: true });
      writeFileSync(join(stuckDir, "sub", "file"), "data");
      writeFileSync(
        markerPath,
        JSON.stringify({ app: "UImaneger", pid: deadPid })
      );
      // 親ディレクトリを書き込み不可にして rmSync(stuckDir) を失敗させる
      chmodSync(stuckDir, 0o500);
      try {
        sweepStaleCloneDirs(ws);
        expect(existsSync(stuckDir)).toBe(true);
        // 削除失敗時は次回 sweep で再回収できるようマーカーが残ること
        expect(existsSync(markerPath)).toBe(true);
      } finally {
        chmodSync(stuckDir, 0o700);
      }
      // 権限回復後の再 sweep で両方削除される
      sweepStaleCloneDirs(ws);
      expect(existsSync(stuckDir)).toBe(false);
      expect(existsSync(markerPath)).toBe(false);
    }
  );

  it("sweepStaleCloneDirs は対応ディレクトリが無い単独の終了済み .clone-<uuid>.owner.json も削除し、生存中は残す", () => {
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = exited.pid!;
    const deadOrphan = join(
      ws,
      ".clone-55555555-1234-4123-8123-1234567890ab.owner.json"
    );
    const liveOrphan = join(
      ws,
      ".clone-66666666-1234-4123-8123-1234567890ab.owner.json"
    );
    const foreignMarker = join(
      ws,
      ".clone-77777777-1234-4123-8123-1234567890ab.owner.json"
    );
    writeFileSync(
      deadOrphan,
      JSON.stringify({ app: "UImaneger", pid: deadPid })
    );
    writeFileSync(
      liveOrphan,
      JSON.stringify({ app: "UImaneger", pid: process.pid })
    );
    writeFileSync(
      foreignMarker,
      JSON.stringify({ app: "OtherApp", pid: deadPid })
    );

    sweepStaleCloneDirs(ws);

    expect(existsSync(deadOrphan)).toBe(false);
    expect(existsSync(liveOrphan)).toBe(true);
    expect(existsSync(foreignMarker)).toBe(true);
  });
});
