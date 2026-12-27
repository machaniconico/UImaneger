import { useCallback, useEffect, useRef, useState } from "react";
import { api, getErrorMessage, type CdpEmulationOptions, type StreamStatus, type StreamInputAction } from "../lib/api.ts";
import type { DomDescriptor } from "../lib/types.ts";
import { VIEWPORT_PRESETS, resolveViewportDimensions } from "../lib/viewport.ts";

interface Props {
  streamStatus?: StreamStatus;
  onStatusChange?: (status: StreamStatus) => void;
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

const keyLabels = { back: "戻る", home: "ホーム", recents: "アプリ切替", enter: "決定" };
const devices = VIEWPORT_PRESETS.filter(p => p.deviceClass);
const control = "min-h-9 rounded-md border border-neutral-500 bg-neutral-900 px-2 text-neutral-100 pointer-coarse:min-h-11";

function EmulationControls({ active, apply }: {
  active?: CdpEmulationOptions | null;
  apply: (options: CdpEmulationOptions | { reset: true }) => void;
}) {
  const [device, setDevice] = useState(() =>
    devices.find(p => active && p.width === Math.min(active.width, active.height) &&
      p.height === Math.max(active.width, active.height)) ?? devices.find(p => p.id === "iphone-16")!
  );
  const [landscape, setLandscape] = useState(!!active && active.width > active.height);
  const [touch, setTouch] = useState(active?.hasTouch ?? active?.mobile ?? true);
  const [scheme, setScheme] = useState(active?.colorScheme ?? "auto");

  function submit() {
    const dimensions = resolveViewportDimensions({
      preset: device.id, orientation: landscape ? "landscape" : "portrait",
    });
    if (!dimensions) return;
    apply({
      ...dimensions, deviceScaleFactor: device.dpr ?? 1, mobile: true,
      hasTouch: touch, userAgent: device.userAgent,
      ...(scheme === "light" || scheme === "dark" ? { colorScheme: scheme } : {}),
    });
  }

  return (
    <div role="group" aria-label="CDP モバイルエミュレーション" className="flex flex-wrap items-center gap-2">
      <span className="font-medium">CDP モバイルエミュレーション</span>
      <span role="status" className="text-accent-300">
        {active ? `適用中 ${active.width}×${active.height}` : "未適用"}
      </span>
      <select aria-label="端末" className={control} value={device.id}
        onChange={e => setDevice(devices.find(p => p.id === e.target.value)!)}>
        {devices.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
      </select>
      <button type="button" className={control} aria-label={landscape ? "横向き（縦向きに回転）" : "縦向き（横向きに回転）"} onClick={() => setLandscape(!landscape)}>
        {landscape ? "横向き" : "縦向き"}
      </button>
      <label className="flex min-h-9 items-center gap-1.5 pointer-coarse:min-h-11">
        <input type="checkbox" checked={touch} onChange={e => setTouch(e.target.checked)} />
        タッチ
      </label>
      <label className="flex items-center gap-1.5">
        配色
        <select className={control} value={scheme} onChange={e => setScheme(e.target.value)}>
          <option value="auto">自動</option>
          <option value="light">ライト</option>
          <option value="dark">ダーク</option>
        </select>
      </label>
      <button type="button" onClick={submit}
        className="min-h-9 rounded-md bg-accent-300 px-3 font-semibold text-neutral-950 hover:bg-white pointer-coarse:min-h-11">
        適用
      </button>
      <button type="button" className={control} onClick={() => apply({ reset: true })}>リセット</button>
    </div>
  );
}

/**
 * CDP / Flutter VM Service / Android ADB の画面キャプチャを表示し、
 * クリック座標から hitTest API で要素を選択するストリームプレビュー。
 */
export function StreamPreview({ label, selectMode, onSelect, onDisconnect, streamStatus, onStatusChange }: Props) {
  const [frame, setFrame] = useState<FrameData | null>(null);
  const [error, setError] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [busy, setBusy] = useState(false);
  const [frameError, setFrameError] = useState("");
  const [text, setText] = useState("");
  const [interact, setInteract] = useState(false);
  const capabilities = streamStatus?.connected ? streamStatus.capabilities : undefined;
  const canInteract = capabilities?.input && !selectMode;
  const operating = canInteract && interact;
  const requestId = useRef(0);
  const loading = useRef(false);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    loading.current = true;
    try {
      const res = await api.streamFrame();
      if (id !== requestId.current) return;
      setFrame(res.frame);
      setFrameError("");
    } catch (e) {
      if (id === requestId.current) setFrameError(getErrorMessage(e));
    } finally {
      if (id === requestId.current) loading.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!autoRefresh || busy) return;
    const t = setInterval(() => { if (!loading.current) void refresh(); }, 1500);
    return () => clearInterval(t);
  }, [autoRefresh, busy, refresh]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function apply(options: CdpEmulationOptions | { reset: true }) {
    void run(async () => {
      const { status } = await api.streamEmulate(options).catch(async error => {
        const currentStatus = await api.streamStatus().catch(() => undefined);
        if (currentStatus) onStatusChange?.(currentStatus);
        throw error;
      });
      onStatusChange?.(status);
      setFrame(null);
      await refresh();
    });
  }

  function send(action: StreamInputAction) {
    void run(async () => {
      await api.streamInput(action);
      if (action.type === "text") setText("");
      await refresh();
    });
  }

  function activate(x: number, y: number) {
    if (operating) return send({ type: "tap", x, y });
    void run(async () => {
      const { descriptor } = await api.streamHitTest(x, y);
      if (descriptor) onSelect(descriptor);
      else setError(`(${x}, ${y}) に選択可能な UI 要素が見つかりませんでした`);
    });
  }

  return (
    <div className="relative flex h-full w-full flex-col bg-neutral-950 text-neutral-200">
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-1 border-b border-neutral-800 bg-surface px-3 text-xs font-medium text-neutral-300">
        <div className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          <span>ネイティブプレビュー: {label}</span>
          {frame && (
            <span className="text-xs text-neutral-400">
              {frame.width}×{frame.height}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <label className="flex items-center gap-1 text-xs text-neutral-400">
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
            disabled={busy}
            onClick={refresh}
            className="rounded-md min-h-7 px-2 py-0.5 text-xs pointer-coarse:min-h-11 text-neutral-300 hover:bg-raised"
          >
            更新
          </button>
          <button
            type="button"
            onClick={onDisconnect}
            className="rounded-md border border-neutral-700 min-h-7 px-2 py-0.5 text-xs pointer-coarse:min-h-11 text-neutral-300 hover:bg-neutral-800"
          >
            切断
          </button>
        </div>
      </div>

      {(capabilities?.emulation || canInteract || !!capabilities?.keys?.length) && (
        <fieldset disabled={busy} aria-busy={busy}
          className="flex max-h-[45%] min-w-0 shrink-0 flex-wrap items-center gap-2 overflow-auto border-b border-neutral-700 bg-neutral-900 px-3 py-2 text-xs disabled:opacity-70">
          {capabilities?.emulation && (
            <EmulationControls active={streamStatus?.emulation} apply={apply} />
          )}
          {canInteract && (
            <div role="group" aria-label="操作モード" className="flex gap-2">
              {[false, true].map(input => (
                <button key={String(input)} type="button" aria-pressed={interact === input}
                  className={`${control} aria-pressed:border-accent-300 aria-pressed:bg-accent-950 aria-pressed:font-bold`}
                  onClick={() => setInteract(input)}>
                  {input ? "画面操作" : "要素選択"}
                </button>
              ))}
            </div>
          )}
          {!!capabilities?.keys?.length && (
            <form aria-label="端末操作" className="flex min-w-0 flex-wrap items-center gap-2 [&_button:hover]:bg-neutral-700"
              onSubmit={e => {
                e.preventDefault();
                if (text) send({ type: "text", text });
              }}>
              {capabilities.keys.map(key => (
                <button key={key} className={control} type="button" onClick={() => send({ type: "key", key })}>
                  {keyLabels[key]}
                </button>
              ))}
              <label className="flex min-w-0 items-center gap-2">
                テキスト
                <input className={`${control} min-w-0 w-40`} value={text} maxLength={200}
                  placeholder="半角・最大200文字" onChange={e => setText(e.target.value)} />
              </label>
              <button className={`${control} disabled:opacity-50`} type="submit" disabled={!text}>送信</button>
            </form>
          )}
        </fieldset>
      )}

      {(error || frameError) && (
        <div
          role="alert"
          className="shrink-0 border-b border-red-900 bg-red-950/90 px-3 py-1.5 text-xs text-red-300"
        >
          {error || frameError}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-4 [container-type:size]">
        {selectMode && (
          <div className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2 rounded-full bg-accent-600 px-3 py-1 text-xs text-white shadow-lg">
            画面上の要素をクリックして選択
          </div>
        )}
        {frame ? (
          <InteractiveFrame
            key={`${frame.width}x${frame.height}`}
            frame={frame}
            label={label}
            operating={!!operating}
            activate={activate}
          />
        ) : (
          <div className="text-xs text-neutral-400">画面フレームを取得中...</div>
        )}
      </div>
    </div>
  );
}

function InteractiveFrame({ frame, label, operating, activate }: {
  frame: FrameData;
  label: string;
  operating: boolean;
  activate: (x: number, y: number) => void;
}) {
  const width = Math.max(1, frame.width);
  const height = Math.max(1, frame.height);
  const [point, setPoint] = useState({ x: Math.floor(width / 2), y: Math.floor(height / 2) });

  function clamp(x: number, y: number) {
    return {
      x: Math.max(0, Math.min(width - 1, Math.round(x))),
      y: Math.max(0, Math.min(height - 1, Math.round(y))),
    };
  }

  function move(e: React.KeyboardEvent<HTMLButtonElement>) {
    const dx = Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft");
    const dy = Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp");
    if (!dx && !dy) return;
    e.preventDefault();
    const step = e.shiftKey ? 1 : Math.max(1, Math.round(Math.min(width, height) / 40));
    setPoint(clamp(point.x + dx * step, point.y + dy * step));
  }

  return (
    <button
      type="button"
      className={`group relative rounded-lg shadow-2xl ${operating ? "cursor-pointer" : "cursor-crosshair"}`}
      style={{ width: `min(100%, ${100 * width / height}cqh)` }}
      aria-label={operating ? "画面をタップ" : "画面の要素を選択"}
      aria-description="矢印キーで移動、Shift と矢印キーで微調整、Enter で決定"
      onKeyDown={move}
      onClick={e => {
        if (!(e.target instanceof HTMLImageElement)) {
          activate(point.x, point.y);
          return;
        }
        const rect = e.target.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const next = clamp((e.clientX - rect.left) * width / rect.width, (e.clientY - rect.top) * height / rect.height);
        setPoint(next);
        activate(next.x, next.y);
      }}
    >
      <img
        src={`data:${frame.mimeType};base64,${frame.dataBase64}`}
        alt={`ネイティブ画面 (${label})`}
        className="block w-full rounded-lg"
      />
      <span aria-hidden="true"
        className="pointer-events-none absolute hidden size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white ring-2 ring-black group-focus-visible:block"
        style={{ left: `${100 * point.x / width}%`, top: `${100 * point.y / height}%` }}
      />
    </button>
  );
}
