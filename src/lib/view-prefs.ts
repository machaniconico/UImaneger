import { DEFAULT_COMPARISON, percent, type CompareState } from "./comparison.ts";
import { recommendedViewportForPlatform, resolveViewportPreset, type ViewportState } from "./viewport.ts";
import type { TargetPlatform } from "./types.ts";

interface ViewPrefs {
  viewport: ViewportState;
  comparison: CompareState;
  syncEnabled: boolean;
}

const key = (root: string) => "uim:view:v1:" + root;

function validViewport(value: Partial<ViewportState> | null, fallback: ViewportState): ViewportState {
  if (!value?.preset || !resolveViewportPreset(value.preset)) return fallback;
  const state: ViewportState = {
    preset: value.preset,
    orientation: value.orientation === "landscape" ? "landscape" : "portrait",
  };
  for (const key of ["deviceFrame", "showKeyboard", "touchCursor"] as const) {
    if (typeof value[key] === "boolean") state[key] = value[key];
  }
  if (value.zoom === 50 || value.zoom === 75 || value.zoom === 100) state.zoom = value.zoom;
  return state;
}

export function readViewPrefs(root?: string, platform?: TargetPlatform): ViewPrefs {
  const defaults = {
    viewport: recommendedViewportForPlatform(platform),
    comparison: DEFAULT_COMPARISON,
    syncEnabled: true,
  };
  if (!root) return defaults;
  try {
    const data = JSON.parse(localStorage.getItem(key(root)) ?? "null");
    if (!data) return defaults;
    const { viewport, comparison, syncEnabled } = data;
    const mode = comparison?.requestedMode;
    return {
      viewport: validViewport(viewport, defaults.viewport),
      comparison: {
        requestedMode: mode === "wipe" || mode === "opacity" || mode === "multi" ? mode : "side-by-side",
        dividerPercent: percent(comparison?.dividerPercent, DEFAULT_COMPARISON.dividerPercent),
        afterOpacityPercent: percent(comparison?.afterOpacityPercent, DEFAULT_COMPARISON.afterOpacityPercent),
      },
      syncEnabled: typeof syncEnabled === "boolean" ? syncEnabled : true,
    };
  } catch {
    return defaults;
  }
}

export function saveViewPrefs(root: string, prefs: ViewPrefs) {
  try {
    localStorage.setItem(key(root), JSON.stringify({
      ...prefs,
      viewport: validViewport(prefs.viewport, recommendedViewportForPlatform()),
    }));
  } catch { /* 保存不可でも表示変更は有効 */ }
}

export const SIDEBAR_MIN = 320;
export const SIDEBAR_MAX = 520;
const widthKey = "uim:sidebar-width";

export function readSidebarWidth() {
  try {
    const width = Number(localStorage.getItem(widthKey));
    if (width >= SIDEBAR_MIN && width <= SIDEBAR_MAX) return width;
  } catch { /* 保存不可 */ }
  return 340;
}

export function saveSidebarWidth(width: number) {
  try {
    localStorage.setItem(widthKey, String(width));
  } catch { /* 保存不可 */ }
}
