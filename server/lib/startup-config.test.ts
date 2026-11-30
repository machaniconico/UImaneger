import { describe, it, expect } from "vitest";
import {
  validateStartupConfig,
  describeListenError,
  formatHostForUrl,
  resolveBindHost,
} from "./startup-config.ts";
import { isLoopbackAddress, isLoopbackBindHost } from "./bind-host.ts";

const v = (e: Record<string, string>, argv: readonly string[] = []) =>
  validateStartupConfig(e as NodeJS.ProcessEnv, argv);

describe("validateStartupConfig", () => {
  it("既定値はエラーなし", () => {
    expect(v({}).errors).toEqual([]);
  });
  it("不正ポートは問題ごとに 1 行", () => {
    const r = v({ UIM_SERVER_PORT: "abc", UIM_CLIENT_PORT: "99999" });
    expect(r.errors).toHaveLength(2);
    expect(r.errors.every((m) => !m.includes("\n"))).toBe(true);
  });
  it("同値ポートはエラー", () => {
    expect(v({ UIM_SERVER_PORT: "6000", UIM_CLIENT_PORT: "6000" }).errors).toHaveLength(1);
    expect(v({ UIM_SERVER_PORT: "6000" }).errors).toEqual([]);
  });
  it("既定ポートとの衝突も検出する", () => {
    expect(v({ UIM_SERVER_PORT: "5173" }).errors).toHaveLength(1);
  });
  it("本番モード(--production / NODE_ENV=production)では UIM_SERVER_PORT と UIM_CLIENT_PORT の衝突をチェックしない (項目5)", () => {
    expect(v({ UIM_SERVER_PORT: "5173", NODE_ENV: "production" }).errors).toEqual([]);
    expect(v({ UIM_SERVER_PORT: "5173" }, ["node", "server/index.ts", "--production"]).errors).toEqual([]);
    expect(v({ UIM_SERVER_PORT: "6000", UIM_CLIENT_PORT: "6000", NODE_ENV: "production" }).errors).toEqual([]);
  });
  it("ループバック以外は ALLOW_REMOTE なしでエラー、ありなら警告", () => {
    expect(v({ UIM_HOST: "192.168.1.5" }).errors[0]).toMatch(/UIM_ALLOW_REMOTE=1/);
    const ok = v({ UIM_HOST: "192.168.1.5", UIM_ALLOW_REMOTE: "1" });
    expect(ok.errors).toEqual([]);
    expect(ok.warnings[0]).toMatch(/認証/);
  });
  it("ループバックは許可し警告なし", () => {
    for (const h of ["127.0.0.1", "localhost", "::1", ""]) {
      const r = v({ UIM_HOST: h });
      expect(r.errors).toEqual([]);
      expect(r.warnings).toEqual([]);
    }
  });
  it("数字とドットだけで IPv4 として不正な値はエラー", () => {
    expect(v({ UIM_HOST: "999.1.1.1", UIM_ALLOW_REMOTE: "1" }).errors[0]).toMatch(/999\.1\.1\.1/);
    expect(v({ UIM_HOST: "1.2.3", UIM_ALLOW_REMOTE: "1" }).errors).toHaveLength(1);
  });
  it("空白や記号を含むホスト名はエラー", () => {
    expect(v({ UIM_HOST: "a b", UIM_ALLOW_REMOTE: "1" }).errors).toHaveLength(1);
  });
  it("UIM_HOST=[::1] を受理して ::1 に正規化しループバック扱い (項目6)", () => {
    const r = v({ UIM_HOST: "[::1]" });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.host).toBe("::1");
  });
  it("ip6-localhost 等のホスト名は DNS 解決前に早期拒否せず resolveBindHost に委ねる", async () => {
    const r = v({ UIM_HOST: "ip6-localhost" });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);

    const ok = await resolveBindHost("ip6-localhost", false, async () => [
      { address: "::1", family: 6 },
    ]);
    expect(ok).toEqual({ ok: true, address: "::1", isLoopback: true });

    const denied = await resolveBindHost("ip6-localhost", false, async () => [
      { address: "192.168.1.20", family: 4 },
    ]);
    expect(denied.ok).toBe(false);
  });
  it("末尾ドット付き FQDN (例: dev.example.com.) を許可し末尾ドットを保持したまま解決に渡す", async () => {
    const r = v({ UIM_HOST: "dev.example.com." });
    expect(r.errors).toEqual([]);
    expect(r.host).toBe("dev.example.com.");

    let lookedUp = "";
    const res = await resolveBindHost("dev.example.com.", false, async (h) => {
      lookedUp = h;
      return [{ address: "127.0.0.1", family: 4 }];
    });
    expect(lookedUp).toBe("dev.example.com.");
    expect(res).toEqual({ ok: true, address: "127.0.0.1", isLoopback: true });

    expect(v({ UIM_HOST: "." }).errors).toHaveLength(1);
    expect(v({ UIM_HOST: ".." }).errors).toHaveLength(1);
    expect(v({ UIM_HOST: "dev..example.com." }).errors).toHaveLength(1);
  });
  it("UIM_ALLOW_REMOTE=' 1 ' のように前後空白がある値は許可しない (項目6)", () => {
    const r = v({ UIM_HOST: "192.168.1.5", UIM_ALLOW_REMOTE: " 1 " });
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/UIM_ALLOW_REMOTE=1/);
  });
  it("値に改行や制御文字が含まれても診断は 1 行に収まる (項目7)", () => {
    const r1 = v({ UIM_SERVER_PORT: "abc\ninjected" });
    expect(r1.errors).toHaveLength(1);
    expect(r1.errors[0]).not.toMatch(/[\r\n]/);

    const r2 = v({ UIM_HOST: "bad\nhost", UIM_ALLOW_REMOTE: "1" });
    expect(r2.errors).toHaveLength(1);
    expect(r2.errors[0]).not.toMatch(/[\r\n]/);
  });
});

describe("formatHostForUrl (項目6)", () => {
  it("IPv6 アドレスは角括弧で囲む", () => {
    expect(formatHostForUrl("::1")).toBe("[::1]");
    expect(formatHostForUrl("127.0.0.1")).toBe("127.0.0.1");
    expect(formatHostForUrl("0.0.0.0")).toBe("0.0.0.0");
  });
});

describe("IPv6 等価ループバック表記の判定 (項目6)", () => {
  it("::0001 / 0::1 / ::ffff:7f00:1 / ::ffff:127.0.0.1 をループバックと判定する", () => {
    for (const addr of [
      "::1",
      "::0001",
      "0::1",
      "0:0:0:0:0:0:0:0001",
      "::ffff:7f00:1",
      "::ffff:7f00:0001",
      "::ffff:7f01:0203",
      "::ffff:127.0.0.1",
      "::ffff:127.1.2.3",
      "0:0:0:0:0:ffff:127.0.0.1",
    ]) {
      expect(isLoopbackAddress(addr), addr).toBe(true);
      expect(isLoopbackBindHost(addr), addr).toBe(true);
    }
    for (const addr of ["::", "::2", "::ffff:192.168.1.1", "::ffff:7e00:1", "::ffff:8000:1"]) {
      expect(isLoopbackAddress(addr), addr).toBe(false);
    }
  });
});

describe("resolveBindHost (項目5)", () => {
  it("localhost が LAN アドレスに解決された場合 UIM_ALLOW_REMOTE なしで拒否する", async () => {
    const res = await resolveBindHost("localhost", false, async () => [
      { address: "192.168.1.10", family: 4 },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/UIM_ALLOW_REMOTE=1/);
      expect(res.error).not.toMatch(/[\r\n]/);
    }
  });

  it("一部でも非ループバックに解決された場合は拒否する", async () => {
    const res = await resolveBindHost("localhost", false, async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);
    expect(res.ok).toBe(false);
  });

  it("全アドレスがループバックなら許可し数値アドレスを返す", async () => {
    const res = await resolveBindHost("localhost", false, async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ]);
    expect(res).toEqual({ ok: true, address: "127.0.0.1", isLoopback: true });
  });

  it("UIM_ALLOW_REMOTE=1 なら非ループバック解決でも数値アドレスを返す", async () => {
    const res = await resolveBindHost("localhost", true, async () => [
      { address: "192.168.1.10", family: 4 },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.address).toBe("192.168.1.10");
      expect(res.isLoopback).toBe(false);
      expect(res.warning).toMatch(/認証/);
    }
  });
});

describe("describeListenError", () => {
  const e = (code: string, msg = code) => Object.assign(new Error(msg), { code });
  it("EADDRINUSE / ENOTFOUND / EADDRNOTAVAIL / EACCES は 1 行", () => {
    for (const code of ["EADDRINUSE", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL", "EACCES"]) {
      const m = describeListenError(e(code), "example.test", 5174);
      expect(m).toBeTruthy();
      expect(m).not.toContain("\n");
    }
  });
  it("未知のエラー(EAFNOSUPPORT等)もコードとメッセージを含む 1 行を返す (項目7)", () => {
    const m = describeListenError(e("EAFNOSUPPORT", "address family\nnot supported"), "::1", 5174);
    expect(m).toContain("EAFNOSUPPORT");
    expect(m).not.toMatch(/[\r\n]/);
  });
});
