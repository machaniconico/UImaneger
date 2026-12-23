import {
  createContext,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import type { InspectorRuntimeError } from "../lib/types.ts";
import { usePreviewBridge } from "./usePreviewBridge.ts";
import { dividerAt, type CompareMode } from "../lib/comparison.ts";
import type { PaneId } from "../lib/preview-sync.ts";
import { resolveViewportDimensions, type ViewportState } from "../lib/viewport.ts";

// 見出しだけをスクロール領域の外へ出し、iframe の親と DOM 順序を固定する。
export const ComparisonContext = createContext<{
  before: HTMLDivElement | null;
  after: HTMLDivElement | null;
  stacked: boolean;
  multi: boolean;
  blocked: Record<PaneId, boolean>;
} | null>(null);

interface Props {
  mode: CompareMode;
  viewport: ViewportState;
  tab: PaneId | "controls";
  ready: boolean;
  divider: number;
  dragging: boolean;
  opacity: number;
  onDrag: (value: number | null) => void;
  onCommit: (value: number) => void;
  children: [ReactNode, ReactNode];
}

interface DragSession {
  handle: HTMLDivElement;
  pointerId: number;
  offset: number;
}

export function PreviewComparison({
  mode,
  viewport,
  tab,
  ready,
  divider,
  dragging,
  opacity,
  onDrag,
  onCommit,
  children,
}: Props) {
  const [before, setBefore] = useState<HTMLDivElement | null>(null);
  const [after, setAfter] = useState<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<DragSession | null>(null);
  const [alt, setAlt] = useState(false);
  const [held, setHeld] = useState(false);
  const flipping = mode === "opacity" && (alt || held);
  const effectiveOpacity = flipping ? (opacity >= 50 ? 0 : 100) : opacity;
  useLayoutEffect(() => {
    if (mode !== "opacity") return;
    function key(e: KeyboardEvent) {
      if (e.key === "Alt" && !e.isComposing) setAlt(e.type === "keydown");
    }
    function reset() { setHeld(false); setAlt(false); }
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", key);
    window.addEventListener("blur", reset);
    return () => {
      reset();
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", key);
      window.removeEventListener("blur", reset);
    };
  }, [mode]);
  const multi = mode === "multi";
  const stacked = mode !== "side-by-side";
  const wipe = mode === "wipe";
  const dims = stacked && !multi ? resolveViewportDimensions(viewport) : null;
  const blocked = {
    before: dragging || (mode === "opacity" && effectiveOpacity > 0),
    after: dragging || (mode === "opacity" && effectiveOpacity < 100),
  };

  // ドラッグ中は仮の値だけを更新し、pointerup で初めて確定する。
  function cancel() {
    const session = drag.current;
    if (!session) return;
    drag.current = null;
    onDrag(null);
    if (session.handle.hasPointerCapture(session.pointerId)) {
      session.handle.releasePointerCapture(session.pointerId);
    }
  }

  useLayoutEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") cancel();
    }
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel);
    return () => {
      cancel();
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel);
    };
  }, [mode, ready, tab, viewport, onDrag]);

  function start(e: PointerEvent<HTMLDivElement>) {
    if (!ready || drag.current || !e.isPrimary || e.button !== 0) return;
    const rect = canvas.current!.getBoundingClientRect();
    const offset = e.clientX - rect.left - (rect.width * divider) / 100;
    if (rect.width <= 0 || !Number.isFinite(offset)) return;
    const handle = e.currentTarget;
    try {
      handle.setPointerCapture(e.pointerId);
      if (!handle.hasPointerCapture(e.pointerId)) return;
    } catch {
      return;
    }
    e.preventDefault();
    // 直前に iframe 内を操作していても、親で Escape を受け取る。
    document.getElementById("uim-comparison-range")?.focus({ preventScroll: true });
    drag.current = { handle, pointerId: e.pointerId, offset };
    onDrag(divider);
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const session = drag.current;
    if (!session || session.pointerId !== e.pointerId) return;
    const next = dividerAt(
      e.clientX,
      session.offset,
      canvas.current!.getBoundingClientRect(),
      divider
    );
    if (e.type === "pointerup") {
      onCommit(next);
      cancel();
    } else {
      onDrag(next);
    }
  }

  function abort(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId === e.pointerId) cancel();
  }

  const column = (pane: PaneId) =>
    `min-w-0 flex-1 ${!stacked && tab !== pane ? "hidden lg:block" : ""}`;
  return (
    <ComparisonContext.Provider value={{ before, after, stacked, blocked, multi }}>
      <div className="flex min-h-[260px] flex-1 flex-col" data-compare-mode={mode}>
        <div className={`flex shrink-0 bg-surface ${stacked ? "flex-col sm:flex-row" : ""}`}>
          <div ref={setBefore} className={multi ? "hidden" : column("before")} />
          {mode === "opacity" && (
            <button type="button" className="uim-chip self-center touch-none select-none" aria-pressed={flipping}
              onPointerDown={e => {
                e.currentTarget.setPointerCapture?.(e.pointerId);
                setHeld(true);
              }}
              onPointerUp={() => setHeld(false)} onPointerCancel={() => setHeld(false)}
              onLostPointerCapture={() => setHeld(false)} onBlur={() => setHeld(false)}
              onKeyDown={e => { if (e.key === " " || e.key === "Enter") setHeld(true); }}
              onKeyUp={e => { if (e.key === " " || e.key === "Enter") setHeld(false); }}>
              Before/After 切替ホールド (Alt)
            </button>
          )}
          <div ref={setAfter} className={column("after")} />
        </div>
        <div className={`min-h-0 flex-1 ${dims ? "overflow-auto" : ""}`}>
          <div
            ref={canvas}
            style={dims ?? undefined}
            className="relative mx-auto flex h-full isolate"
          >
            <main
              className={
                multi ? "hidden" : stacked ? "absolute inset-0" : column("before") + " border-r border-neutral-800"
              }
            >
              {children[0]}
            </main>
            <section
              className={stacked ? "absolute inset-0" : column("after")}
              style={{
                clipPath: wipe ? `inset(0 0 0 ${divider}%)` : undefined,
                opacity: mode === "opacity" ? effectiveOpacity / 100 : undefined,
                pointerEvents: blocked.after ? "none" : undefined,
              }}
            >
              {children[1]}
            </section>
            {wipe && (
              <>
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white ring-1 ring-black"
                  style={{ left: `clamp(1px, ${divider}%, 100% - 1px)` }}
                />
                <div
                  aria-hidden
                  data-testid="wipe-handle"
                  className={`absolute top-1/2 flex size-11 -translate-x-1/2 -translate-y-1/2 touch-none select-none items-center justify-center rounded-full border-2 border-white bg-neutral-900 shadow-lg ring-1 ring-black ${ready ? "cursor-ew-resize hover:bg-accent-600" : "pointer-events-none opacity-50"}`}
                  style={{ left: `clamp(22px, ${divider}%, 100% - 22px)` }}
                  onPointerDown={start}
                  onPointerMove={move}
                  onPointerUp={move}
                  onPointerCancel={abort}
                  onLostPointerCapture={abort}
                >
                  <svg width="24" height="24" fill="none" stroke="white" strokeWidth="2">
                    <path d="M8 7l-5 5 5 5m8-10 5 5-5 5M12 3v18" />
                  </svg>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </ComparisonContext.Provider>
  );
}

const widths = (["mobile-lg", "tablet", "desktop"] as const).map(preset =>
  resolveViewportDimensions({ preset, orientation: "portrait" })!);

interface MultiProps {
  active: boolean;
  src: string;
  children: ReactNode;
  overlay?: ReactNode;
  onRuntimeError?: (error: InspectorRuntimeError) => void;
}

function ExtraFrame({ src, width, height, onRuntimeError }:
  Pick<MultiProps, "src" | "onRuntimeError"> & { width: number; height: number }) {
  const { iframeRef, ping } = usePreviewBridge({
    url: src, selectMode: false, acceptSelect: false, onRuntimeError,
  });
  return <iframe ref={iframeRef} title={`変更後プレビュー ${width}px`} src={src}
    width={width} height={height} className="block border-0" onLoad={ping} />;
}

// 既存の After は同じ DOM 位置のままデスクトップ枠として使う。
export function MultiPreview({ active, src, children, overlay, onRuntimeError }: MultiProps) {
  const host = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    if (!active || !host.current || typeof ResizeObserver === "undefined") return;
    const total = widths.reduce((sum, d) => sum + d.width, 0);
    const observer = new ResizeObserver(([entry]) => {
      setScale(Math.max(0.1, Math.min(1, (entry.contentRect.width - 16) / total)));
    });
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [active]);
  return (
    <div ref={host} className={active ? "flex h-full gap-2 overflow-auto bg-base p-2" : "contents"}>
      {widths.map(({ width, height }, i) => {
        const desktop = i === widths.length - 1;
        if (!active && !desktop) return null;
        return (
          <div key={width} className={active ? "shrink-0" : "contents"}
            style={active ? { width: width * scale } : undefined}>
            {active && <p className="pb-2 text-center font-mono text-xs text-neutral-300">{width}px</p>}
            <div className={active ? "relative overflow-hidden" : "contents"}
              style={active ? { height: height * scale } : undefined}>
              <div className={active ? "absolute origin-top-left bg-white" : "contents"}
                style={active ? { width, height, transform: `scale(${scale})` } : undefined}>
                {desktop ? children :
                  <ExtraFrame src={src} width={width} height={height} onRuntimeError={onRuntimeError} />}
                {overlay}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
