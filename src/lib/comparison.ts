export type CompareMode = "side-by-side" | "wipe" | "opacity" | "multi";
export type FrameStatus = "unavailable" | "loading" | "ready" | "error";

export interface CompareState {
  requestedMode: CompareMode;
  dividerPercent: number;
  afterOpacityPercent: number;
}

export const DEFAULT_COMPARISON: CompareState = {
  requestedMode: "side-by-side",
  dividerPercent: 50,
  afterOpacityPercent: 50,
};

export function percent(value: number, previous: number) {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : previous;
}

export function dividerAt(clientX: number, offset: number, rect: DOMRect, previous: number) {
  if (!Number.isFinite(rect.width) || rect.width <= 0) return previous;
  return percent(((clientX - rect.left - offset) / rect.width) * 100, previous);
}
