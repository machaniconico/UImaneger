import { useEffect, useRef, useState } from "react";
import {
  VIEWPORT_PRESETS,
  resolveViewportDimensions,
  type ViewportPresetId,
  type ViewportState,
} from "../lib/viewport.ts";
import type { TargetPlatform } from "../lib/types.ts";
import { normalizePreviewPath } from "../lib/preview-path.ts";

export interface StreamTargetInfo {
  connected: boolean;
  kind?: "cdp" | "flutter" | "android";
  label?: string;
}

interface Props {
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
}: Props) {
  const dims = resolveViewportDimensions(value);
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
      className="border-b border-neutral-800 bg-surface px-3 py-1.5 text-[11px] text-neutral-300"
      aria-label="プレビュー表示設定"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {badge && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.className}`}
            >
              {badge.label}
            </span>
          )}
          <label className="sr-only" htmlFor="uim-viewport-preset">
            ビューポートサイズ
          </label>
          <select
            id="uim-viewport-preset"
            aria-label="ビューポートサイズ"
            value={value.preset}
            onChange={(e) =>
              onChange({
                ...value,
                preset: e.target.value as ViewportPresetId,
              })
            }
            className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[11px] text-neutral-200 focus:border-accent-500 focus:outline-none"
          >
            {VIEWPORT_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          {dims && (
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
                className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[10px] text-neutral-300 hover:bg-raised hover:text-white"
              >
                {value.orientation === "portrait" ? "縦" : "横"} ↻
              </button>
              <span className="text-[10px] text-neutral-400">
                {dims.width}×{dims.height}px
              </span>
            </>
          )}
        </div>

        {onConnectStream && (
          <div className="flex items-center gap-1.5">
            {streamStatus?.connected ? (
              <>
                <span className="rounded-full border border-emerald-800 bg-emerald-950/70 px-2 py-0.5 text-[10px] text-emerald-300">
                  接続中: {streamStatus.label}
                </span>
                <button
                  type="button"
                  onClick={() => onDisconnectStream?.()}
                  className="rounded-md border border-neutral-700 px-2 py-0.5 text-[10px] text-neutral-300 hover:bg-neutral-800"
                >
                  切断
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => setDrawerOpen((v) => !v)}
                className="rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[10px] text-neutral-300 hover:bg-raised hover:text-white"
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
            <label htmlFor="uim-preview-path" className="shrink-0 text-[10px] text-neutral-400">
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
              className="shrink-0 rounded-md border border-neutral-700 bg-neutral-900 px-2 py-0.5 text-[10px] text-neutral-300 hover:bg-raised hover:text-white disabled:opacity-50"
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
              className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] ${
                syncEnabled
                  ? "border-accent-500 bg-accent-600 text-white hover:bg-accent-500"
                  : "border-neutral-700 bg-neutral-900 text-neutral-400 hover:bg-raised hover:text-white"
              }`}
            >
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
