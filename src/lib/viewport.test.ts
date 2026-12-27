import { expect, it } from "vitest";
import {
  DEFAULT_VIEWPORT, VIEWPORT_PRESETS, isDeviceFrameEnabled, isMobileOrTabletPreset,
  resolveSafeAreaInsets, resolveViewportDimensions, resolveViewportPreset, resolveViewportZoom,
  type ViewportState,
} from "./viewport";

it("従来のサイズと端末枠の初期値を維持する", () => {
  expect(resolveViewportDimensions(DEFAULT_VIEWPORT)).toBeNull();
  expect(isDeviceFrameEnabled(DEFAULT_VIEWPORT)).toBe(false);
  expect(isMobileOrTabletPreset("responsive")).toBe(false);
  for (const [preset, width, height] of [
    ["mobile-sm", 375, 667], ["mobile-lg", 390, 844], ["tablet", 768, 1024], ["desktop", 1280, 800],
  ] as const) {
    const state = { ...DEFAULT_VIEWPORT, preset };
    expect(resolveViewportDimensions(state)).toEqual({ width, height });
    expect(isMobileOrTabletPreset(preset)).toBe(preset !== "desktop");
    expect(isDeviceFrameEnabled(state)).toBe(false);
    expect(isDeviceFrameEnabled({ ...state, deviceFrame: true })).toBe(true);
    expect(resolveSafeAreaInsets(state)).toEqual({ top: 0, bottom: 0, left: 0, right: 0 });
  }
  expect(new Set(VIEWPORT_PRESETS.map(p => p.id)).size).toBe(11);
});

it.each([
  ["iphone-se", 375, 667, "none", 20, 0, 2],
  ["iphone-16", 393, 852, "dynamic-island", 59, 34, 3],
  ["iphone-16-pro-max", 440, 956, "dynamic-island", 59, 34, 3],
  ["pixel-9", 412, 915, "punch-hole", 36, 24, 2.625],
  ["galaxy-s24", 360, 780, "punch-hole", 32, 20, 3],
  ["ipad-mini", 744, 1133, "none", 24, 20, 2],
] as const)("%s の端末情報・向き・安全領域", (preset, width, height, notch, top, bottom, dpr) => {
  const state = { ...DEFAULT_VIEWPORT, preset };
  const rotated = { preset, orientation: "landscape" } as const;
  expect(resolveViewportPreset(preset)).toMatchObject({
    width, height, notch, dpr, deviceClass: preset === "ipad-mini" ? "tablet" : "phone",
    userAgent: expect.stringMatching(/iPhone|Android|iPad/), hasHomeIndicator: preset !== "iphone-se",
  });
  expect(isMobileOrTabletPreset(preset)).toBe(true);
  expect(isDeviceFrameEnabled(state)).toBe(true);
  expect(isDeviceFrameEnabled({ ...state, deviceFrame: false })).toBe(false);
  expect(resolveViewportDimensions(state)).toEqual({ width, height });
  expect(resolveViewportDimensions(rotated)).toEqual({ width: height, height: width });
  expect(resolveSafeAreaInsets(state)).toEqual({ top, bottom, left: 0, right: 0 });
  expect(resolveSafeAreaInsets(rotated)).toEqual({ top: 0, bottom: 0, left: top, right: bottom });
});

it("倍率は既定で100%、未知の値も100%に戻す", () => {
  for (const zoom of [100, 75, 50] as const) {
    expect(resolveViewportZoom({ ...DEFAULT_VIEWPORT, zoom })).toBe(zoom);
  }
  for (const zoom of [undefined, null, 0, 90, "50"]) {
    expect(resolveViewportZoom({ ...DEFAULT_VIEWPORT, zoom } as ViewportState)).toBe(100);
  }
});
