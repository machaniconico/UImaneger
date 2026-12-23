// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { readViewPrefs, saveViewPrefs } from "./view-prefs";

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

it("プロジェクトごとに表示設定を復元し未設定なら推奨サイズにする", () => {
  const prefs = {
    viewport: { preset: "tablet", orientation: "landscape" },
    comparison: { requestedMode: "opacity", dividerPercent: 23, afterOpacityPercent: 80 },
    syncEnabled: false,
  } as const;
  saveViewPrefs("/a", prefs);
  expect(readViewPrefs("/b", "mobile").viewport.preset).toBe("mobile-lg");
  expect(readViewPrefs("/b").syncEnabled).toBe(true);
  expect(readViewPrefs("/a")).toEqual(prefs);
});

it("破損・未知の値・保存拒否でも操作できる", () => {
  const defaults = readViewPrefs();
  saveViewPrefs("/a", defaults);
  const key = localStorage.key(0)!;
  localStorage.setItem(key, "{");
  expect(readViewPrefs("/a")).toEqual(defaults);
  localStorage.setItem(key, JSON.stringify({ viewport: { preset: "bad" }, comparison: { requestedMode: "bad" }, syncEnabled: 0 }));
  expect(readViewPrefs("/a")).toEqual(defaults);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error(); });
  expect(() => saveViewPrefs("/a", defaults)).not.toThrow();
});
