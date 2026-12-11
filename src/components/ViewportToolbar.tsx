import { useState } from "react";
import {
  VIEWPORT_PRESETS,
  resolveViewportDimensions,
  type ViewportPresetId,
  type ViewportState,
} from "../lib/viewport.ts";
import type { TargetPlatform } from "../lib/types.ts";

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
}: Props) {
  const dims = resolveViewportDimensions(value);
  const badge = platform ? PLATFORM_BADGE[platform] : null;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [kind, setKind] = useState<"cdp" | "flutter" | "android">("cdp");
  const [endpoint, setEndpoint] = useState("http://127.0.0.1:9222");
  const [serial, setSerial] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");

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
