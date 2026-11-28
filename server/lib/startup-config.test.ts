import { describe, it, expect } from "vitest";
import { validateStartupConfig, describeListenError } from "./startup-config.ts";

const v = (e: Record<string, string>) => validateStartupConfig(e as NodeJS.ProcessEnv);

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
});

describe("describeListenError", () => {
  const e = (code: string) => Object.assign(new Error(code), { code });
  it("EADDRINUSE / ENOTFOUND / EADDRNOTAVAIL / EACCES は 1 行", () => {
    for (const code of ["EADDRINUSE", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL", "EACCES"]) {
      const m = describeListenError(e(code), "example.test", 5174);
      expect(m).toBeTruthy();
      expect(m).not.toContain("\n");
    }
  });
  it("未知のエラーは null", () => {
    expect(describeListenError(e("EOTHER"), "h", 1)).toBeNull();
  });
});
