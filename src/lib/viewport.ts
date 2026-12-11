import type { TargetPlatform } from "./types.ts";

export type ViewportPresetId =
  | "responsive"
  | "mobile-sm"
  | "mobile-lg"
  | "tablet"
  | "desktop";

export type ViewportOrientation = "portrait" | "landscape";

export interface ViewportPreset {
  id: ViewportPresetId;
  label: string;
  shortLabel: string;
  width: number | null;
  height: number | null;
}

export interface ViewportState {
  preset: ViewportPresetId;
  orientation: ViewportOrientation;
}

export const VIEWPORT_PRESETS: readonly ViewportPreset[] = [
  { id: "responsive", label: "自動 (枠いっぱい)", shortLabel: "自動", width: null, height: null },
  { id: "mobile-sm", label: "Mobile S (375×667)", shortLabel: "375", width: 375, height: 667 },
  { id: "mobile-lg", label: "Mobile L (390×844)", shortLabel: "390", width: 390, height: 844 },
  { id: "tablet", label: "Tablet (768×1024)", shortLabel: "768", width: 768, height: 1024 },
  { id: "desktop", label: "Desktop (1280×800)", shortLabel: "1280", width: 1280, height: 800 },
] as const;

export const DEFAULT_VIEWPORT: ViewportState = {
  preset: "responsive",
  orientation: "portrait",
};

export function resolveViewportDimensions(
  state: ViewportState
): { width: number; height: number } | null {
  const preset = VIEWPORT_PRESETS.find((p) => p.id === state.preset);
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
