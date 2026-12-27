import {
  useContext,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import type { DomDescriptor, InspectorRuntimeError, ProjectInfo } from "../lib/types.ts";
import {
  DEFAULT_VIEWPORT,
  isMobileOrTabletPreset,
  resolveViewportDimensions,
  type ViewportState,
} from "../lib/viewport.ts";
import { DeviceSimulatorFrame } from "./DeviceSimulatorFrame.tsx";
import { PreviewOverlay } from "./PreviewOverlay.tsx";
import { createPortal } from "react-dom";
import { ComparisonContext, MultiPreview } from "./PreviewComparison.tsx";
import type { FrameStatus } from "../lib/comparison.ts";
import { usePreviewBridge } from "./usePreviewBridge.ts";
import { INITIAL_NAVIGATION, useFramePath, type PreviewNavigation } from "./useFramePath.ts";
import type { PreviewPeer, ScrollPosition } from "../lib/preview-sync.ts";

// Pointer events inside the cross-origin preview never bubble to the frame.
const touchIcon = encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><circle cx="14" cy="14" r="13" fill="#334155" fill-opacity=".4" stroke="white"/><circle cx="14" cy="14" r="13.5" fill="none" stroke="black" stroke-opacity=".5"/></svg>');
const touchCSS = `html, body, body * { cursor: url("data:image/svg+xml,${touchIcon}") 14 14, crosshair !important; }`;

export const LOAD_TIMEOUT_MS = 15000;

export interface PreviewProps {
  onRuntimeError?: (error: InspectorRuntimeError) => void;
  onEditFiles?: () => void;
  onReady?: () => void;
  reference?: { src: string; opacity: number };
  onStatus?: (status: FrameStatus) => void;
  reloadKey?: number;
  info: ProjectInfo | null;
  selectMode?: boolean;
  onSelect?: (d: DomDescriptor) => void;
  /** iframe 内で Esc により選択モードが取り消された */
  onCancel?: () => void;
  viewport?: ViewportState;
  onDismissKeyboard?: () => void;
  /** 選択モード開始時にこのペインへフォーカスを移すか */
  focusOnSelect?: boolean;
  /** このペインにフォーカスを置いて選択モードを始める */
  onRequestSelect?: () => void;
  /** パスバーからの移動要求 */
  navigation?: PreviewNavigation;
  onRouteChange?: (path: string) => void;
  onScrollChange?: (position: ScrollPosition) => void;
  /** 同期の指示を受け取る口 */
  peerRef?: Ref<PreviewPeer>;
}

export function PreviewPane({
  pane,
  onRuntimeError,
  onEditFiles,
  onReady,
  reference,
  onStatus,
  info,
  reloadKey = 0,
  selectMode = false,
  onSelect,
  onCancel,
  viewport = DEFAULT_VIEWPORT,
  onDismissKeyboard,
  focusOnSelect = pane === "before",
  onRequestSelect,
  navigation = INITIAL_NAVIGATION,
  onRouteChange,
  onScrollChange,
  peerRef,
}: PreviewProps & { pane: "before" | "after" }) {
  const before = pane === "before";
  const label = before ? "編集前" : "変更後";
  const comparison = useContext(ComparisonContext);
  const stacked = comparison?.stacked ?? false;
  const headerHost = comparison?.[pane];
  const port = before ? info?.beforeProxyPort : info?.afterProxyPort;
  const multi = !before && !!comparison?.multi;
  const dims = multi ? null : resolveViewportDimensions(viewport);
  const [diagnose, setDiagnose] = useState(false);
  const handshake = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [candidate, setCandidate] = useState("");
  const [manualReload, setManualReload] = useState(0);
  const url = port != null ? `http://localhost:${port}/` : "";
  const [phase, setPhase] = useState<"loading" | "checking" | "ready" | "failed" | "timeout">(
    "loading"
  );
  const [loadId, setLoadId] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { frameKey, framePath, currentPath, trackPath } = useFramePath(
    navigation,
    `${url}-${reloadKey}-${manualReload}-${info?.running}`
  );
  const src = url ? new URL(framePath, url).href : "";
  const beforeError = before && info?.beforeError;
  const errorMessage = beforeError
    ? beforeError
    : phase === "failed"
      ? "対象アプリに接続できません — 起動ログを確認してください"
      : null;
  const idleStopped = info?.running === false && !errorMessage;
  const { iframeRef, navigate, scrollTo, ping, selectPath, highlight } = usePreviewBridge({
    url,
    selectMode,
    acceptSelect: true,
    onRuntimeError,
    onPong: () => {
      if (handshake.current != null) clearTimeout(handshake.current);
      setDiagnose(false);
      if (phase !== "checking" && phase !== "timeout") return;
      clearTimer();
      setPhase("ready");
      onReady?.();
    },
    onSelect,
    onCancel,
    onCandidate: (c) => {
      // 選択モード開始時は両ペインが初期候補を通知する。二重の読み上げを避けて操作中の側だけ出す
      if (!focusOnSelect && document.activeElement !== iframeRef.current) return;
      setCandidate(c.text ? `${c.tag} "${c.text}"` : c.tag);
    },
    focusOnSelect,
    onRoute: (path) => {
      trackPath(path);
      onRouteChange?.(path);
    },
    onScroll: onScrollChange,
  });
  useImperativeHandle(peerRef, () => ({ navigate, scrollTo, selectPath, highlight }),
    [navigate, scrollTo, selectPath, highlight]);

  const touch = !!dims && !stacked && isMobileOrTabletPreset(viewport.preset) && viewport.touchCursor;
  useEffect(() => {
    if (!touch || !url || !loadId) return;
    const target = iframeRef.current?.contentWindow;
    const apply = (css: string) => target?.postMessage({ type: "uim:previewCss", css }, new URL(url).origin);
    apply(touchCSS);
    return () => apply("");
  }, [touch, url, loadId, iframeRef]);

  const loaded = phase === "checking" || phase === "ready" || phase === "timeout";
  useEffect(() => {
    setDiagnose(false);
    if (!loaded || !selectMode || !url || idleStopped) return;
    handshake.current = setTimeout(() => setDiagnose(true), 5000);
    ping();
    return () => {
      if (handshake.current != null) clearTimeout(handshake.current);
    };
  }, [loaded, selectMode, frameKey, loadId, ping, url, idleStopped]);

  useEffect(() => {
    if (!selectMode) setCandidate("");
  }, [selectMode]);

  function clearTimer() {
    if (timer.current != null) clearTimeout(timer.current);
    timer.current = null;
  }

  function startTimer() {
    timer.current = setTimeout(() => {
      timer.current = null;
      setPhase((prev) => (prev === "checking" ? "timeout" : "failed"));
    }, LOAD_TIMEOUT_MS);
  }

  // load で起動表示を消す。比較だけは同じ期限内に inspector の応答も待つ。
  useLayoutEffect(() => {
    setPhase("loading");
    if (!url || info?.running === false) return;
    startTimer();
    const iframe = iframeRef.current;
    function fail() {
      clearTimer();
      setPhase("failed");
    }
    iframe?.addEventListener("error", fail);
    return () => {
      iframe?.removeEventListener("error", fail);
      clearTimer();
    };
  }, [frameKey]);

  // 受信ハンドラが checking に切り替わった後に送る。高速な応答も取りこぼさない。
  useEffect(() => {
    if (phase === "checking") ping();
  }, [phase, loadId, ping]);

  const status: FrameStatus =
    !url || idleStopped
      ? "unavailable"
      : errorMessage || phase === "timeout"
        ? "error"
        : phase === "ready"
          ? "ready"
          : "loading";
  useLayoutEffect(() => {
    onStatus?.(status);
    return () => onStatus?.("unavailable");
  }, [onStatus, status]);

  const overlay = reference && (
    <img alt="参考画像" src={reference.src} style={{ opacity: reference.opacity / 100 }}
      className="pointer-events-none absolute inset-0 h-full w-full object-contain object-top" />
  );
  const frame = (
    <iframe
      key={frameKey}
      ref={iframeRef}
      src={src}
      title={`${label}プレビュー`}
      tabIndex={stacked && !multi ? -1 : undefined}
      style={{ pointerEvents: comparison?.blocked[pane] ? "none" : undefined }}
      onLoad={() => {
        if (idleStopped) return;
        setLoadId((id) => id + 1);
        if (!onStatus) {
          clearTimer();
          setPhase("ready");
          return;
        }
        if (timer.current == null) startTimer();
        setPhase("checking");
      }}
      className="block h-full w-full border-0"
    />
  );
  const header = (
    <>
      <div className="flex min-h-11 flex-wrap shrink-0 items-center justify-between border-b border-neutral-800 bg-surface px-2 text-[11px] font-medium text-neutral-300">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              info?.running
                ? "animate-pulse bg-green-400 motion-reduce:animate-none"
                : "bg-neutral-600"
            }`}
          />
          {info?.running && <span className="sr-only">稼働中</span>}
          <span>{before ? "編集前 (HEAD)" : "変更後 (ライブ)"}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {url && info?.running && !selectMode && onRequestSelect && (
            <button
              type="button"
              onClick={onRequestSelect}
              aria-label={`ここから選択(${label})`}
              className="min-h-11 min-w-11 rounded-md px-1 text-xs text-neutral-400 hover:bg-raised hover:text-neutral-200"
            >
              ここから選択
            </button>
          )}
          {url && (
            <button
              onClick={() => setManualReload((n) => n + 1)}
              className="min-h-11 min-w-11 rounded-md px-1 text-xs text-neutral-400 hover:bg-raised hover:text-neutral-200"
            >
              再読込
            </button>
          )}
          {before && info?.gitMode && (
            <span className="cursor-default select-none rounded-full bg-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-300">
              {info.gitMode === "worktree"
                ? "git worktree"
                : info.gitMode === "snapshot"
                  ? "スナップショット"
                  : "git無し(後と同一)"}
            </span>
          )}
        </div>
      </div>
      {before && info?.previewNote && (
        <div
          role="note"
          className="shrink-0 [overflow-wrap:anywhere] border-b border-amber-900/70 bg-amber-950/80 px-3 py-1.5 text-[11px] text-amber-200"
        >
          {info.previewNote}
        </div>
      )}
      {selectMode && diagnose && (
        <div role="status" className="space-y-1 bg-amber-950 px-3 py-2 text-xs leading-relaxed text-warning">
          <strong>Inspector 接続診断（{label}）</strong>
          <p>応答がありません。CSP 制限、読み込みエラー、非対応の描画方式が考えられます。</p>
          <div className="flex flex-wrap gap-2">
            <button className="uim-chip" onClick={() => setManualReload(n => n + 1)}>再接続</button>
            {onEditFiles && <button className="uim-chip" onClick={onEditFiles}>ファイルから編集</button>}
          </div>
        </div>
      )}
      {phase === "timeout" && onStatus && !diagnose && (
        <p className="bg-amber-950 px-3 py-1 text-xs text-amber-200">
          {label}の比較用の接続を確認できません。再読込してください。
        </p>
      )}
    </>
  );

  return (
    <div className="relative flex h-full w-full flex-col bg-white">
      {headerHost ? createPortal(header, headerHost) : header}
      <div
        className={`relative min-h-0 flex-1 ${
          dims && !stacked ? "overflow-auto bg-neutral-950 p-4" : ""
        }`}
      >
        {selectMode && (
          <div className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2 rounded-full bg-accent-600 px-3 py-1 text-xs text-white shadow-lg shadow-accent-950/20">
            {/* キー操作の案内はフォーカスを置く側だけに出す */}
            {focusOnSelect
              ? "選択モード: クリック、または 矢印キーで移動、Enter で選択、Esc で終了"
              : "選択モード: こちらもクリックで選択できます"}
          </div>
        )}
        <div aria-live="polite" className="sr-only">
          {candidate}
        </div>
        {url ? (
          <DeviceSimulatorFrame pane={pane} dims={dims} viewport={viewport} stacked={stacked}
            onDismissKeyboard={selectMode ? undefined : onDismissKeyboard}>
            {before ? frame : (
              <MultiPreview key={frameKey} active={multi} src={multi ? new URL(currentPath, url).href : src}
                overlay={overlay} onRuntimeError={onRuntimeError}>
                {frame}
              </MultiPreview>
            )}
          </DeviceSimulatorFrame>
        ) : (
          <div className="flex h-full items-center justify-center bg-neutral-950 p-6">
            {errorMessage ? null : (
              <div className="flex max-w-sm flex-col items-center rounded-xl border border-neutral-800 bg-neutral-900/80 px-6 py-7 text-center shadow-xl shadow-black/20">
                <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-neutral-700 bg-neutral-800">
                  <div className="h-4 w-6 rounded-sm border border-neutral-500">
                    <div className="mx-auto mt-4 h-px w-3 bg-neutral-500" />
                  </div>
                </div>
                <span className="text-balance text-sm leading-6 text-neutral-300">
                  プロジェクトを開くと{before ? "編集前の画面" : "変更後のプレビュー"}が表示されます
                </span>
              </div>
            )}
          </div>
        )}
        {errorMessage ? (
          <PreviewOverlay tone="error" message={errorMessage} />
        ) : idleStopped ? (
          <PreviewOverlay
            tone="loading"
            message={before ? "停止中です。「開く」で再表示します。" : "停止中です…"}
          />
        ) : url && phase === "loading" ? (
          <PreviewOverlay tone="loading" message="起動中..." />
        ) : null}
      </div>
    </div>
  );
}
