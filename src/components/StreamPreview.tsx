import { useCallback, useEffect, useRef, useState } from "react";
import { api, getErrorMessage } from "../lib/api.ts";
import type { DomDescriptor } from "../lib/types.ts";

interface Props {
  label: string;
  selectMode: boolean;
  onSelect: (d: DomDescriptor) => void;
  onDisconnect: () => void;
}

interface FrameData {
  mimeType: "image/png" | "image/jpeg";
  dataBase64: string;
  width: number;
  height: number;
  capturedAt: number;
}

/**
 * CDP / Flutter VM Service / Android ADB の画面キャプチャを表示し、
 * クリック座標から hitTest API で要素を選択するストリームプレビュー。
 */
export function StreamPreview({ label, selectMode, onSelect, onDisconnect }: Props) {
  const [frame, setFrame] = useState<FrameData | null>(null);
  const [error, setError] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [picking, setPicking] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await api.streamFrame();
      setFrame(res.frame);
      setError("");
    } catch (e) {
      setError(getErrorMessage(e));
    }
  }, []);

  useEffect(() => {
    refresh();
    if (!autoRefresh) return;
    const t = setInterval(refresh, 1500);
    return () => clearInterval(t);
  }, [autoRefresh, refresh]);

  async function handleImageClick(e: React.MouseEvent<HTMLImageElement>) {
    if (!frame || !imgRef.current || picking) return;
    const rect = imgRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const scaleX = frame.width / rect.width;
    const scaleY = frame.height / rect.height;
    const x = Math.max(0, Math.round((e.clientX - rect.left) * scaleX));
    const y = Math.max(0, Math.round((e.clientY - rect.top) * scaleY));

    setPicking(true);
    try {
      const res = await api.streamHitTest(x, y);
      if (res.descriptor) {
        onSelect(res.descriptor);
        setError("");
      } else {
        setError(`(${x}, ${y}) に選択可能な UI 要素が見つかりませんでした`);
      }
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPicking(false);
    }
  }

  return (
    <div className="relative flex h-full w-full flex-col bg-neutral-950 text-neutral-200">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-neutral-800 bg-surface px-3 text-[11px] font-medium text-neutral-300">
        <div className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          <span>ネイティブプレビュー: {label}</span>
          {frame && (
            <span className="text-[10px] text-neutral-400">
              {frame.width}×{frame.height}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <label className="flex items-center gap-1 text-[10px] text-neutral-400">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              className="accent-accent-500"
            />
            自動更新
          </label>
          <button
            type="button"
            onClick={refresh}
            className="rounded-md px-2 py-0.5 text-[10px] text-neutral-300 hover:bg-raised"
          >
            更新
          </button>
          <button
            type="button"
            onClick={onDisconnect}
            className="rounded-md border border-neutral-700 px-2 py-0.5 text-[10px] text-neutral-300 hover:bg-neutral-800"
          >
            切断
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="shrink-0 border-b border-red-900 bg-red-950/90 px-3 py-1.5 text-xs text-red-300"
        >
          {error}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        {selectMode && (
          <div className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2 rounded-full bg-accent-600 px-3 py-1 text-xs text-white shadow-lg">
            画面上の要素をクリックして選択
          </div>
        )}
        {frame ? (
          <img
            ref={imgRef}
            src={`data:${frame.mimeType};base64,${frame.dataBase64}`}
            alt={`ネイティブ画面 (${label})`}
            onClick={handleImageClick}
            className={`max-h-full max-w-full rounded-lg border border-neutral-800 shadow-2xl ${
              selectMode || picking ? "cursor-crosshair" : "cursor-pointer"
            }`}
          />
        ) : (
          <div className="text-xs text-neutral-400">画面フレームを取得中...</div>
        )}
      </div>
    </div>
  );
}
