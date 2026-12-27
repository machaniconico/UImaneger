import { useEffect, useRef, useState } from "react";
import {
  VIEWPORT_PRESETS,
  isDeviceFrameEnabled,
  isMobileOrTabletPreset,
  resolveViewportZoom,
  resolveViewportDimensions,
  type ViewportPresetId,
  type ViewportState,
} from "../lib/viewport.ts";
import type { CompareMode } from "../lib/comparison.ts";
import type { TargetPlatform } from "../lib/types.ts";
import { normalizePreviewPath } from "../lib/preview-path.ts";

export interface StreamTargetInfo {
  connected: boolean;
  kind?: "cdp" | "flutter" | "android";
  label?: string;
}

interface ComparisonControls {
  mode: CompareMode;
  reason: string;
  selecting?: boolean;
  ready: boolean;
  value: number;
  onMode: (mode: CompareMode) => void;
  onValue: (value: number) => void;
}

interface Props {
  onOpenPixelDiff?: () => void;
  comparison?: ComparisonControls;
  value: ViewportState;
  onChange: (next: ViewportState) => void;
  platform?: TargetPlatform;
  streamStatus?: StreamTargetInfo;
  onConnectStream?: (params: {
    kind: "cdp" | "flutter" | "android";
    endpoint?: string;
    serial?: string;
  }) => Promise<void>;
  onDisconnectStream?: () => Promise<void>;
  /** プレビューの現在のパス */
  path?: string;
  /** パスバーから移動する。未指定ならパスバーを出さない */
  onNavigate?: (path: string) => void;
  /** プレビューが無い間はパスバーを無効化する */
  navigationDisabled?: boolean;
  syncEnabled?: boolean;
  onSyncChange?: (next: boolean) => void;
}

const PLATFORM_BADGE: Record<TargetPlatform, { label: string; className: string }> = {
  web: { label: "Web", className: "border-sky-800/70 bg-sky-950/70 text-sky-300" },
  desktop: { label: "Desktop", className: "border-violet-800/70 bg-violet-950/70 text-violet-300" },
  mobile: { label: "Mobile", className: "border-emerald-800/70 bg-emerald-950/70 text-emerald-300" },
};

const presetGroups = [
  { label: "自動", presets: VIEWPORT_PRESETS.filter(p => p.id === "responsive") },
  { label: "スマホ端末", presets: VIEWPORT_PRESETS.filter(p => p.deviceClass === "phone" || p.id.startsWith("mobile-")) },
  { label: "タブレット・PC", presets: VIEWPORT_PRESETS.filter(p => p.deviceClass === "tablet" || p.id === "tablet" || p.id === "desktop") },
];

const control = "min-h-11 min-w-11 cursor-pointer rounded-md border border-neutral-500 bg-neutral-900 px-2 py-0.5 text-xs text-neutral-200 hover:bg-raised active:bg-neutral-700 aria-pressed:border-accent-300 aria-pressed:bg-accent-950 aria-pressed:text-white focus-visible:ring-accent-300 motion-reduce:transition-none lg:min-h-7";

/** プレビューの画面サイズ・向き・ネイティブ接続を管理するツールバー */
export function ViewportToolbar({
  value,
  onChange,
  platform,
  streamStatus,
  onConnectStream,
  onDisconnectStream,
  path = "/",
  onNavigate,
  navigationDisabled = false,
  syncEnabled = true,
  onSyncChange,
  comparison,
  onOpenPixelDiff,
}: Props) {
  const dims = resolveViewportDimensions(value);
  const mobile = isMobileOrTabletPreset(value.preset);
  const framed = isDeviceFrameEnabled(value);
  const stacked = comparison?.mode === "wipe" || comparison?.mode === "opacity";
  const badge = platform ? PLATFORM_BADGE[platform] : null;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [kind, setKind] = useState<"cdp" | "flutter" | "android">("cdp");
  const [endpoint, setEndpoint] = useState("http://127.0.0.1:9222");
  const [serial, setSerial] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");

  const [pathDraft, setPathDraft] = useState(path);
  const [pathError, setPathError] = useState("");
  const pathInputFocused = useRef(false);

  // プレビュー内の移動を入力欄へ反映する。入力中は上書きしない
  useEffect(() => {
    if (pathInputFocused.current) return;
    setPathDraft(path);
    setPathError("");
  }, [path]);

  function handleNavigate(e: React.FormEvent) {
    e.preventDefault();
    if (!onNavigate || navigationDisabled) return;
    const result = normalizePreviewPath(pathDraft);
    if (result.error) {
      setPathError(result.error);
      return;
    }
    setPathError("");
    setPathDraft(result.path);
    onNavigate(result.path);
  }

  async function handleConnect(e: React.FormEvent) {
    e.preventDefault();
    if (!onConnectStream) return;
    setConnecting(true);
    setConnectError("");
    try {
      await onConnectStream(
        kind === "android"
          ? { kind, serial: serial.trim() || undefined }
          : { kind, endpoint: endpoint.trim() }
      );
      setDrawerOpen(false);
    } catch (err) {
      setConnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  return (
    <div
      className="[&_button]:min-h-11 [&_input]:min-h-11 [&_select]:min-h-11 lg:[&_button]:min-h-7 lg:[&_input]:min-h-7 lg:[&_select]:min-h-7 shrink-0 border-b border-neutral-800 bg-surface px-3 py-1.5 text-[11px] text-neutral-300"
      aria-label="プレビュー表示設定"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {badge && (
            <span
              className={`inline-flex min-h-11 items-center rounded-md border px-2 text-xs font-medium lg:min-h-7 ${badge.className}`}
            >
              {badge.label}
            </span>
          )}
          <label className="sr-only" htmlFor="uim-viewport-preset">
            ビューポートサイズ
          </label>
          <select
            disabled={comparison?.mode === "multi"}
            id="uim-viewport-preset"
            aria-label="ビューポートサイズ"
            value={value.preset}
            onChange={(e) =>
              onChange({
                ...value,
                preset: e.target.value as ViewportPresetId,
              })
            }
            className={`max-w-full cursor-pointer rounded-md border border-neutral-500 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-200 focus-visible:ring-accent-300 ${dims ? "" : "w-40"}`}
          >
            {presetGroups.map(({ label, presets }) => (
              <optgroup key={label} label={label}>
                {presets.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
              </optgroup>
            ))}
          </select>
          {dims && comparison?.mode !== "multi" && (
            <>
              <button
                type="button"
                onClick={() =>
                  onChange({
                    ...value,
                    orientation:
                      value.orientation === "portrait" ? "landscape" : "portrait",
                  })
                }
                title="縦横を回転"
                className={`${control} inline-flex items-center justify-center gap-1`}
              >
                {value.orientation === "portrait" ? "縦" : "横"}
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path d="M13 6a5.5 5.5 0 1 0 .3 3M13 1v5H8" />
                </svg>
              </button>
              <span className="text-xs text-neutral-400">
                {dims.width}×{dims.height}px
              </span>
              {!stacked && (
                <>
                  <button type="button" className={control} aria-pressed={framed}
                    onClick={() => onChange({ ...value, deviceFrame: !framed })}>
                    端末枠
                  </button>
                  {mobile && (
                    <>
                      <button id="uim-viewport-keyboard" type="button" className={control} aria-pressed={!!value.showKeyboard}
                        onClick={() => onChange({ ...value, showKeyboard: !value.showKeyboard })}>
                        キーボード
                      </button>
                      <button type="button" className={control} aria-pressed={!!value.touchCursor}
                        onClick={() => onChange({ ...value, touchCursor: !value.touchCursor })}>
                        タッチ
                      </button>
                    </>
                  )}
                  <select className={control} aria-label="プレビュー倍率" value={resolveViewportZoom(value)}
                    onChange={e => onChange({ ...value, zoom: Number(e.target.value) as ViewportState["zoom"] })}>
                    {[100, 75, 50].map(zoom => <option key={zoom} value={zoom}>{zoom}%</option>)}
                  </select>
                </>
              )}
            </>
          )}
        </div>

        {comparison && !streamStatus?.connected && <CompareControls {...comparison} />}
        {onOpenPixelDiff && (
          <button type="button" aria-haspopup="dialog" onClick={(e) => {
            e.currentTarget.focus();
            onOpenPixelDiff();
          }}
            className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-xs hover:bg-raised hover:text-white">
            差分ヒートマップ
          </button>
        )}

        {onConnectStream && (
          <div className="ml-auto flex items-center gap-1.5">
            {streamStatus?.connected ? (
              <>
                <span className="rounded-full border border-emerald-800 bg-emerald-950/70 px-2 py-0.5 text-xs text-emerald-300">
                  接続中: {streamStatus.label}
                </span>
                <button
                  type="button"
                  onClick={() => onDisconnectStream?.()}
                  className="rounded-md border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-800"
                >
                  切断
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setDrawerOpen((v) => !v)}
                className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-xs text-neutral-300 hover:bg-raised hover:text-white"
              >
                ネイティブ接続
              </button>
            )}
          </div>
        )}
      </div>

      {onNavigate && !streamStatus?.connected && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <form onSubmit={handleNavigate} className="flex min-w-[200px] flex-1 items-center gap-1.5">
            <label htmlFor="uim-preview-path" className="shrink-0 text-xs text-neutral-400">
              ルートパス
            </label>
            <input
              id="uim-preview-path"
              type="text"
              value={pathDraft}
              onChange={(e) => {
                setPathDraft(e.target.value);
                setPathError("");
              }}
              onFocus={() => {
                pathInputFocused.current = true;
              }}
              onBlur={() => {
                pathInputFocused.current = false;
              }}
              onKeyDown={(e) => {
                // IME 変換の確定 Enter では移動しない
                if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) {
                  e.preventDefault();
                } else if (e.key === "Escape") {
                  setPathDraft(path);
                  setPathError("");
                }
              }}
              disabled={navigationDisabled}
              placeholder="例: /settings"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={pathError ? true : undefined}
              aria-describedby={pathError ? "uim-preview-path-error" : undefined}
              className="min-w-0 flex-1 rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 font-mono text-[11px] text-neutral-200 placeholder:text-neutral-500 focus:border-accent-500 focus:outline-none focus:ring-1 focus:ring-accent-500/40 disabled:opacity-50 aria-invalid:border-red-700"
            />
            <button
              type="submit"
              disabled={navigationDisabled}
              className="shrink-0 rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-xs text-neutral-300 hover:bg-raised hover:text-white disabled:opacity-50"
            >
              移動
            </button>
          </form>
          {onSyncChange && (
            <button
              type="button"
              role="switch"
              aria-checked={syncEnabled}
              aria-label="Before↔After 同期"
              title="移動とスクロールを編集前と変更後で揃えます"
              onClick={() => onSyncChange(!syncEnabled)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs ${
                syncEnabled
                  ? "border-accent-500/50 bg-accent-500/10 text-accent-300 hover:bg-accent-500/20"
                  : "border-neutral-700 bg-neutral-900 text-neutral-400 hover:bg-raised hover:text-white"
              }`}
            >
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${syncEnabled ? "bg-accent-400" : "border border-neutral-500"}`}
              />
              Before↔After 同期 {syncEnabled ? "ON" : "OFF"}
            </button>
          )}
          {pathError && (
            <span id="uim-preview-path-error" role="alert" className="w-full text-[11px] text-red-400">
              {pathError}
            </span>
          )}
        </div>
      )}

      {drawerOpen && !streamStatus?.connected && (
        <form
          onSubmit={handleConnect}
          className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-neutral-800 pt-2"
        >
          <select
            aria-label="ネイティブアダプタ種別"
            value={kind}
            onChange={(e) => {
              const next = e.target.value as "cdp" | "flutter" | "android";
              setKind(next);
              if (next === "cdp") setEndpoint("http://127.0.0.1:9222");
              if (next === "flutter") setEndpoint("http://127.0.0.1:54321/");
            }}
            className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-200"
          >
            <option value="cdp">Electron / Browser (CDP)</option>
            <option value="flutter">Flutter VM Service</option>
            <option value="android">Android (ADB)</option>
          </select>

          {kind === "android" ? (
            <input
              type="text"
              value={serial}
              onChange={(e) => setSerial(e.target.value)}
              placeholder="デバイスシリアル (空欄で自動)"
              className="min-w-[180px] flex-1 rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-200"
            />
          ) : (
            <input
              type="text"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={
                kind === "cdp"
                  ? "http://127.0.0.1:9222"
                  : "http://127.0.0.1:54321/token=/"
              }
              className="min-w-[200px] flex-1 rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-200"
            />
          )}

          <button
            type="submit"
            disabled={connecting}
            className="rounded-md bg-accent-600 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-accent-500 disabled:opacity-50"
          >
            {connecting ? "接続中..." : "接続"}
          </button>
          {connectError && (
            <span className="w-full text-[11px] text-red-400">{connectError}</span>
          )}
        </form>
      )}
    </div>
  );
}

function CompareControls({ mode, reason, selecting, ready, value, onMode, onValue }: ComparisonControls) {
  const label = mode === "wipe" ? "比較の境界位置" : "変更後の不透明度";
  const hint = reason || (!ready ? "比較用の接続を確認中…"
    : mode === "opacity" && value > 0 && value < 100 ? "画面の操作は左右並列で行えます" : "");
  const select = useRef<HTMLSelectElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current || (ready && !reason)) return;
    focused.current = false;
    if (!reason) select.current?.focus();
    else if (!selecting) document.getElementById("uim-viewport-preset")?.focus();
  }, [ready, reason, selecting]);

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
      <label className="flex items-center gap-2">
        比較表示
        <select
          ref={select}
          onFocus={() => { focused.current = true; }}
          onBlur={e => { if (!e.currentTarget.disabled) focused.current = false; }}
          aria-label="比較表示"
          value={mode}
          disabled={!!reason}
          aria-describedby={hint ? "comparison-hint" : undefined}
          className="cursor-pointer rounded-md border border-neutral-700 bg-neutral-900 px-2 disabled:cursor-default disabled:opacity-50"
          onChange={e => onMode(e.target.value as CompareMode)}
        >
          <option value="side-by-side">左右並列</option>
          <option value="wipe">ワイプ（境界スライダー）</option>
          <option value="opacity">透過オーバーレイ</option>
          <option value="multi">マルチ幅 (390/768/1280)</option>
        </select>
      </label>
      {(mode === "wipe" || mode === "opacity") && (
        <label className="flex min-w-0 flex-wrap items-center gap-x-2">
          {label}
          <input
            id="uim-comparison-range"
            type="range" min={0} max={100} step={1}
            aria-label={label}
            aria-valuetext={`${value}%`}
            value={value}
            disabled={!ready}
            onFocus={() => { focused.current = true; }}
            onBlur={e => { if (!e.currentTarget.disabled) focused.current = false; }}
            onChange={e => onValue(e.target.valueAsNumber)}
            className="w-32 cursor-pointer accent-accent-400 disabled:cursor-default disabled:opacity-50"
          />
          <span className="w-9 text-right tabular-nums text-accent-300">{value}%</span>
        </label>
      )}
      <span id="comparison-hint" aria-live="polite" className="text-neutral-400">{hint}</span>
    </div>
  );
}
