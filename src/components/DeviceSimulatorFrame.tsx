import { useRef, type CSSProperties, type ReactNode } from "react";
import {
  isDeviceFrameEnabled, isMobileOrTabletPreset, resolveSafeAreaInsets,
  resolveViewportPreset, resolveViewportZoom, type ViewportState,
} from "../lib/viewport.ts";

interface Props {
  pane: "before" | "after";
  dims: { width: number; height: number } | null;
  viewport: ViewportState;
  stacked?: boolean;
  onDismissKeyboard?: () => void;
  children: ReactNode;
}

function Hardware({ viewport }: { viewport: ViewportState }) {
  const preset = resolveViewportPreset(viewport.preset);
  const landscape = viewport.orientation === "landscape";
  const island = preset?.notch === "dynamic-island";
  const insets = resolveSafeAreaInsets(viewport);
  const cutoutLength = island ? 120 : 14;
  const cutoutThickness = island ? 36 : 14;
  const edge = island ? 11 : 9;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 select-none">
      {insets.top > 0 && (
        <div data-testid="mobile-status-bar"
          className="absolute inset-x-0 top-0 flex items-center justify-between bg-neutral-950/85 px-9 text-[13px] font-semibold tabular-nums text-white"
          style={{ height: insets.top }}>
          9:41
          <svg width="72" height="14" viewBox="0 0 72 14" fill="currentColor">
            <path d="M1 12V9h3v3zm5 0V7h3v5zm5 0V4h3v8zm5 0V2h3v10z" />
            <path d="M25 5q8-7 16 0m-13 3q5-4.5 10 0m-7 3q2-2 4 0" stroke="currentColor" strokeWidth="2.3" fill="none" />
            <rect x="47.5" y="1.5" width="21" height="11" rx="3" stroke="currentColor" fill="none" />
            <rect x="49" y="3" width="17" height="8" rx="1.6" />
            <path d="M70 5q4 2 0 4z" />
          </svg>
        </div>
      )}
      {(island || preset?.notch === "punch-hole") && (
        <div data-testid={preset.notch}
          className="absolute flex items-center justify-end rounded-full bg-black shadow-sm ring-1 ring-white/10"
          style={{
            width: landscape ? cutoutThickness : cutoutLength,
            height: landscape ? cutoutLength : cutoutThickness,
            left: landscape ? edge : "50%",
            top: landscape ? "50%" : edge,
            transform: landscape ? "translateY(-50%)" : "translateX(-50%)",
          }}>
          <span className={`size-2 rounded-full bg-slate-900 ring-1 ring-slate-800 ${island ? landscape ? "mx-auto self-start mt-3" : "mr-3" : "mx-auto"}`} />
        </div>
      )}
      <div className="absolute border-dashed border-sky-400/60" style={{
        ...insets,
        borderTopWidth: insets.top && 1,
        borderBottomWidth: insets.bottom && 1,
        borderLeftWidth: insets.left && 1,
        borderRightWidth: insets.right && 1,
      }} />
      {preset?.hasHomeIndicator && (
        <div data-testid="mobile-home-indicator" className="absolute bottom-2 left-1/2 h-1.5 w-32 -translate-x-1/2 rounded-full bg-white shadow-[0_0_2px_1px_#0009]" />
      )}
    </div>
  );
}

function Keyboard({ landscape, dismiss, scale }: {
  landscape: boolean; dismiss?: () => void; scale: number;
}) {
  return (
    <div data-testid="mobile-soft-keyboard"
      className="pointer-events-none absolute inset-x-0 bottom-0 grid select-none grid-cols-[1fr_auto] gap-1.5 border-t border-neutral-500 bg-zinc-800 px-2 pt-2 pb-5 text-sm text-white"
      style={{
        height: landscape ? 160 : 260,
        gridTemplateRows: landscape ? "repeat(4, 1fr)" : "repeat(3, 1fr) auto",
        paddingLeft: "max(8px, var(--uim-safe-area-left, 0px))",
        paddingRight: "max(8px, var(--uim-safe-area-right, 0px))",
        paddingBottom: "max(20px, var(--uim-safe-area-bottom, 0px))",
      }}>
      {["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"].map(row => (
        <div key={row} aria-hidden="true" className={`flex justify-center gap-1 ${landscape && dismiss ? "" : "col-span-2"}`}>
          {[...row].map(letter => (
            <span key={letter} className="grid w-[9%] place-items-center rounded-md bg-zinc-600 shadow-sm shadow-black/60">{letter}</span>
          ))}
        </div>
      ))}
      <div className={`flex gap-2 px-2 text-xs ${dismiss ? "" : "col-span-2"} ${landscape ? "" : "min-h-11"}`}>
        <span aria-hidden="true" className="grid w-1/6 place-items-center rounded-md bg-zinc-700">123</span>
        <span aria-hidden="true" className="grid flex-1 place-items-center rounded-md bg-zinc-600">空白</span>
      </div>
      {dismiss && (
        <button type="button" aria-label="キーボードを閉じる" onClick={dismiss}
          className={`pointer-events-auto min-w-16 cursor-pointer rounded-md bg-zinc-700 font-medium hover:bg-zinc-600 focus-visible:ring-white motion-reduce:transition-none ${landscape ? "col-start-2 row-span-4 row-start-1 self-center" : ""}`}
          style={{ minWidth: 52 / scale, minHeight: 44 / scale, fontSize: 12 / scale }}>
          閉じる
        </button>
      )}
    </div>
  );
}

const rim = 12;

export function DeviceSimulatorFrame({ pane, dims, viewport, stacked, onDismissKeyboard, children }: Props) {
  const cursor = useRef<HTMLDivElement>(null);
  const previewScreen = useRef<HTMLDivElement>(null);
  const active = dims && !stacked;
  const framed = active && isDeviceFrameEnabled(viewport);
  const mobile = active && isMobileOrTabletPreset(viewport.preset);
  const scale = resolveViewportZoom(viewport) / 100;
  const wrapped = active && (framed || scale !== 1);
  const padding = framed ? rim : 0;
  const width = (dims?.width ?? 0) + padding * 2;
  const height = (dims?.height ?? 0) + padding * 2;
  const area = resolveSafeAreaInsets(viewport);
  const radius = resolveViewportPreset(viewport.preset)?.notch === "dynamic-island" ? 44 : 22;
  const screenStyle: CSSProperties = {
    ...dims,
    ...(framed && {
      borderRadius: radius,
      "--uim-safe-area-top": `${area.top}px`,
      "--uim-safe-area-bottom": `${area.bottom}px`,
      "--uim-safe-area-left": `${area.left}px`,
      "--uim-safe-area-right": `${area.right}px`,
    }),
  };

  function dismissKeyboard() {
    const toggle = document.getElementById("uim-viewport-keyboard");
    toggle?.focus();
    if (!toggle || document.activeElement !== toggle) previewScreen.current?.focus();
    onDismissKeyboard?.();
  }

  // Keep the iframe at a stable React position, even in responsive and stacked layouts.
  return (
    <div className={wrapped ? "mx-auto overflow-clip" : "contents"}
      style={wrapped ? { width: Math.round(width * scale), height: Math.round(height * scale) } : undefined}>
      <div data-testid={framed ? "device-bezel" : undefined}
        className={wrapped ? "relative origin-top-left" : "contents"}
        style={wrapped ? {
          width, height, padding, transform: scale === 1 ? undefined : `scale(${scale})`,
          ...(framed && {
            borderRadius: radius + rim,
            background: "linear-gradient(125deg, #66676a, #242529 27%, #48494d 68%, #222326)",
            boxShadow: "inset 0 0 0 1px #929397, inset 0 0 0 4px #393a3d, inset 0 0 0 11px #09090b",
          }),
        } : undefined}>
        {framed && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            <span className="absolute top-1/4 left-0 h-14 w-1 rounded-r bg-zinc-400 shadow-[0_68px_#a1a1aa]" />
            <span className="absolute top-1/3 right-0 h-20 w-1 rounded-l bg-zinc-400" />
          </div>
        )}
        <div ref={previewScreen} tabIndex={mobile ? -1 : undefined}
          data-testid={dims ? `${pane}-device-frame` : undefined}
          style={dims ? screenStyle : undefined}
          className={dims ? "relative mx-auto overflow-hidden bg-white ring-2 ring-neutral-700" : "relative h-full"}
          onPointerMove={event => {
            if (!cursor.current) return;
            const rect = event.currentTarget.getBoundingClientRect();
            cursor.current.hidden = false;
            cursor.current.style.transform = `translate(${(event.clientX - rect.left) / scale - 14}px, ${(event.clientY - rect.top) / scale - 14}px)`;
          }}
          onPointerLeave={() => { if (cursor.current) cursor.current.hidden = true; }}>
          {children}
          {mobile && viewport.showKeyboard && (
            <Keyboard landscape={viewport.orientation === "landscape"}
              dismiss={onDismissKeyboard ? dismissKeyboard : undefined} scale={scale} />
          )}
          {framed && <Hardware viewport={viewport} />}
          {mobile && viewport.touchCursor && (
            <div hidden aria-hidden="true" ref={cursor} data-testid="mobile-touch-cursor"
              className="pointer-events-none absolute top-0 left-0 size-7 rounded-full border border-white bg-slate-700/40 ring-1 ring-black/50" />
          )}
        </div>
      </div>
    </div>
  );
}
