import type { TargetPlatform } from "./types.ts";

export type ViewportPresetId =
  | "responsive"
  | "mobile-sm"
  | "mobile-lg"
  | "tablet"
  | "desktop"
  | "iphone-se"
  | "iphone-16"
  | "iphone-16-pro-max"
  | "pixel-9"
  | "galaxy-s24"
  | "ipad-mini";

export type ViewportOrientation = "portrait" | "landscape";

interface SafeAreaInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface ViewportPreset {
  id: ViewportPresetId;
  label: string;
  shortLabel: string;
  width: number | null;
  height: number | null;
  deviceClass?: "phone" | "tablet";
  notch?: "none" | "dynamic-island" | "punch-hole";
  safeArea?: SafeAreaInsets;
  dpr?: number;
  hasHomeIndicator?: boolean;
  userAgent?: string;
}

export interface ViewportState {
  preset: ViewportPresetId;
  orientation: ViewportOrientation;
  deviceFrame?: boolean;
  showKeyboard?: boolean;
  zoom?: 50 | 75 | 100;
  touchCursor?: boolean;
}

const iphoneUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const androidUA = (model: string) =>
  `Mozilla/5.0 (Linux; Android 14; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36`;

export const VIEWPORT_PRESETS: readonly ViewportPreset[] = [
  { id: "responsive", label: "自動 (枠いっぱい)", shortLabel: "自動", width: null, height: null },
  { id: "mobile-sm", label: "Mobile S (375×667)", shortLabel: "375", width: 375, height: 667 },
  { id: "mobile-lg", label: "Mobile L (390×844)", shortLabel: "390", width: 390, height: 844 },
  { id: "tablet", label: "Tablet (768×1024)", shortLabel: "768", width: 768, height: 1024 },
  { id: "desktop", label: "Desktop (1280×800)", shortLabel: "1280", width: 1280, height: 800 },
  {
    id: "iphone-se", label: "iPhone SE (375×667)", shortLabel: "iPhone SE",
    width: 375, height: 667, deviceClass: "phone", notch: "none",
    safeArea: { top: 20, bottom: 0, left: 0, right: 0 },
    dpr: 2, hasHomeIndicator: false, userAgent: iphoneUA,
  },
  {
    id: "iphone-16", label: "iPhone 16 (393×852)", shortLabel: "iPhone 16",
    width: 393, height: 852, deviceClass: "phone", notch: "dynamic-island",
    safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
    dpr: 3, hasHomeIndicator: true, userAgent: iphoneUA,
  },
  {
    id: "iphone-16-pro-max", label: "iPhone 16 Pro Max (440×956)", shortLabel: "iPhone 16 Pro Max",
    width: 440, height: 956, deviceClass: "phone", notch: "dynamic-island",
    safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
    dpr: 3, hasHomeIndicator: true, userAgent: iphoneUA,
  },
  {
    id: "pixel-9", label: "Pixel 9 (412×915)", shortLabel: "Pixel 9",
    width: 412, height: 915, deviceClass: "phone", notch: "punch-hole",
    safeArea: { top: 36, bottom: 24, left: 0, right: 0 },
    dpr: 2.625, hasHomeIndicator: true, userAgent: androidUA("Pixel 9"),
  },
  {
    id: "galaxy-s24", label: "Galaxy S24 (360×780)", shortLabel: "Galaxy S24",
    width: 360, height: 780, deviceClass: "phone", notch: "punch-hole",
    safeArea: { top: 32, bottom: 20, left: 0, right: 0 },
    dpr: 3, hasHomeIndicator: true, userAgent: androidUA("SM-S921B"),
  },
  {
    id: "ipad-mini", label: "iPad mini (744×1133)", shortLabel: "iPad mini",
    width: 744, height: 1133, deviceClass: "tablet", notch: "none",
    safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
    dpr: 2, hasHomeIndicator: true, userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  },
] as const;

export const DEFAULT_VIEWPORT: ViewportState = {
  preset: "responsive",
  orientation: "portrait",
};

export function resolveViewportPreset(id: ViewportPresetId): ViewportPreset | undefined {
  return VIEWPORT_PRESETS.find(p => p.id === id);
}

export function isMobileOrTabletPreset(id: ViewportPresetId): boolean {
  return id === "mobile-sm" || id === "mobile-lg" || id === "tablet" ||
    !!resolveViewportPreset(id)?.deviceClass;
}

export function isDeviceFrameEnabled(state: ViewportState): boolean {
  return typeof state.deviceFrame === "boolean"
    ? state.deviceFrame
    : !!resolveViewportPreset(state.preset)?.deviceClass;
}

export function resolveSafeAreaInsets(state: ViewportState): SafeAreaInsets {
  const area = resolveViewportPreset(state.preset)?.safeArea;
  if (!area) return { top: 0, bottom: 0, left: 0, right: 0 };
  const { top, bottom, left, right } = area;
  return state.orientation === "landscape"
    ? { top: right, bottom: left, left: top, right: bottom }
    : { ...area };
}

export function resolveViewportZoom(state: ViewportState): 50 | 75 | 100 {
  return state.zoom === 50 || state.zoom === 75 ? state.zoom : 100;
}

export function resolveViewportDimensions(
  state: ViewportState
): { width: number; height: number } | null {
  const preset = resolveViewportPreset(state.preset);
  if (!preset || preset.width == null || preset.height == null) return null;
  if (state.orientation === "landscape") {
    return { width: preset.height, height: preset.width };
  }
  return { width: preset.width, height: preset.height };
}

export function recommendedViewportForPlatform(
  platform?: TargetPlatform
): ViewportState {
  if (platform === "mobile") {
    return { preset: "mobile-lg", orientation: "portrait" };
  }
  return DEFAULT_VIEWPORT;
}
