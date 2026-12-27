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

it.each([50, 75, 100] as const)("端末枠の明示的なオフと倍率 %i を復元する", zoom => {
  const viewport = {
    preset: "pixel-9", orientation: "landscape", deviceFrame: false,
    touchCursor: true, showKeyboard: false, zoom,
  } as const;
  saveViewPrefs("/a", { ...readViewPrefs(), viewport });
  expect(readViewPrefs("/a").viewport).toStrictEqual(viewport);
});

it("不正な端末設定だけを読み書きから除外する", () => {
  const valid = { preset: "iphone-16", orientation: "portrait", touchCursor: false };
  const viewport = { ...valid, deviceFrame: "false", zoom: "75", showKeyboard: 1 };
  const key = "uim:view:v1:/a";
  localStorage.setItem(key, JSON.stringify({ viewport }));
  expect(readViewPrefs("/a").viewport).toStrictEqual(valid);
  saveViewPrefs("/a", { ...readViewPrefs(), viewport: JSON.parse(JSON.stringify(viewport)) });
  expect(JSON.parse(localStorage.getItem(key)!).viewport).toStrictEqual(valid);
});
