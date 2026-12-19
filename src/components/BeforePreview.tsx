import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { DomDescriptor, ProjectInfo } from "../lib/types.ts";
import {
  DEFAULT_VIEWPORT,
  resolveViewportDimensions,
  type ViewportState,
} from "../lib/viewport.ts";
import { PreviewOverlay } from "./PreviewOverlay.tsx";
import { LOAD_TIMEOUT_MS } from "./AfterPreview.tsx";
import { usePreviewBridge } from "./usePreviewBridge.ts";
import {
  INITIAL_NAVIGATION,
  useFramePath,
  type PreviewNavigation,
} from "./useFramePath.ts";
import type { PreviewPeer, ScrollPosition } from "../lib/preview-sync.ts";

interface Props {
  reloadKey?: number;
  info: ProjectInfo | null;
  selectMode: boolean;
  onSelect: (d: DomDescriptor) => void;
  /** iframe 内で Esc により選択モードが取り消された */
  onCancel?: () => void;
  viewport?: ViewportState;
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

/** 中央ペイン: 編集前(HEAD)。 */
export function BeforePreview({
  info,
  reloadKey = 0,
  selectMode,
  onSelect,
  onCancel,
  viewport = DEFAULT_VIEWPORT,
  focusOnSelect = true,
  onRequestSelect,
  navigation = INITIAL_NAVIGATION,
  onRouteChange,
  onScrollChange,
  peerRef,
}: Props) {
  const dims = resolveViewportDimensions(viewport);
  const [candidate, setCandidate] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [manualReload, setManualReload] = useState(0);
  const loadTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const url =
    info?.beforeProxyPort != null
      ? `http://localhost:${info.beforeProxyPort}/`
      : "";
  const [loadFailed, setLoadFailed] = useState(false);
  const { frameKey, framePath, trackPath } = useFramePath(
    navigation,
    `${reloadKey}-${manualReload}-${dims ? "framed" : "full"}`
  );
  const src = url ? new URL(framePath, url).href : "";
  const beforeError = info?.beforeError || null;
  const errorMessage = beforeError
    ? beforeError
    : loadFailed
    ? "対象アプリに接続できません — 起動ログを確認してください"
    : null;
  const idleStopped = info?.running === false && !errorMessage;
  const { iframeRef, navigate, scrollTo } = usePreviewBridge({
    url,
    selectMode,
    acceptSelect: true,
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
  useImperativeHandle(peerRef, () => ({ navigate, scrollTo }), [navigate, scrollTo]);

  useEffect(() => {
    if (!selectMode) setCandidate("");
  }, [selectMode]);

  const clearLoadTimeout = () => {
    if (loadTimeoutRef.current != null) {
      clearTimeout(loadTimeoutRef.current);
      loadTimeoutRef.current = null;
    }
  };

  useEffect(() => {
    clearLoadTimeout();
    setLoaded(false);
    setLoadFailed(false);
    // 停止中(running===false)はタイムアウトを張らず「停止中」表示を接続エラーで上書きしない
    if (!url || info?.running === false) return;

    loadTimeoutRef.current = setTimeout(() => {
      setLoaded(false);
      setLoadFailed(true);
      loadTimeoutRef.current = null;
    }, LOAD_TIMEOUT_MS);

    return clearLoadTimeout;
  }, [url, reloadKey, manualReload, navigation.nonce, info?.running]);

  return (
    <div className="relative flex h-full w-full flex-col bg-white">
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-neutral-800 bg-surface px-3 text-[11px] font-medium text-neutral-300">
        <div className="flex items-center gap-2">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              info?.running
                ? "animate-pulse bg-green-400 motion-reduce:animate-none"
                : "bg-neutral-600"
            }`}
          />
          {info?.running && <span className="sr-only">稼働中</span>}
          <span>編集前 (HEAD)</span>
        </div>
        <div className="flex items-center gap-2">
        {url && info?.running && !selectMode && onRequestSelect && (
          <button
            type="button"
            onClick={onRequestSelect}
            aria-label="ここから選択(編集前)"
            className="rounded-md px-2 py-1 text-[10px] text-neutral-400 hover:bg-raised hover:text-neutral-200"
          >
            ここから選択
          </button>
        )}
        {url && (
          <button
            onClick={() => {
              setLoaded(false);
              setLoadFailed(false);
              setManualReload((n) => n + 1);
            }}
            className="rounded-md px-2 py-1 text-[10px] text-neutral-400 hover:bg-raised hover:text-neutral-200"
          >
            再読込
          </button>
        )}
        {info?.gitMode && (
          <span className="text-[10px] text-neutral-500">
            {info.gitMode === "worktree"
              ? "git worktree"
              : info.gitMode === "snapshot"
              ? "スナップショット"
              : "git無し(後と同一)"}
          </span>
        )}
        </div>
      </div>
      {info?.previewNote && (
        <div
          role="note"
          className="shrink-0 border-b border-amber-900/70 bg-amber-950/80 px-3 py-1.5 text-[11px] text-amber-200"
        >
          {info.previewNote}
        </div>
      )}
      <div
        className={`relative min-h-0 flex-1 ${
          dims ? "overflow-auto bg-neutral-950 p-4" : ""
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
          dims ? (
            <div className="flex min-h-full items-start justify-center">
              <div
                data-testid="before-device-frame"
                style={{ width: `${dims.width}px`, height: `${dims.height}px` }}
                className="shrink-0 overflow-hidden rounded-2xl border-4 border-neutral-700 bg-white shadow-2xl shadow-black/50"
              >
                <iframe
                  key={frameKey}
                  ref={iframeRef}
                  src={src}
                  title="編集前プレビュー"
                  onLoad={() => {
                    clearLoadTimeout();
                    setLoaded(true);
                    setLoadFailed(false);
                  }}
                  onError={() => setLoadFailed(true)}
                  className="h-full w-full border-0"
                />
              </div>
            </div>
          ) : (
            <iframe
              key={frameKey}
              ref={iframeRef}
              src={src}
              title="編集前プレビュー"
              onLoad={() => {
                clearLoadTimeout();
                setLoaded(true);
                setLoadFailed(false);
              }}
              onError={() => setLoadFailed(true)}
              className="h-full w-full border-0"
            />
          )
        ) : (
          <div className="flex h-full items-center justify-center bg-neutral-950 p-6">
            {errorMessage ? null : (
              <div className="flex max-w-xs flex-col items-center rounded-xl border border-neutral-800 bg-neutral-900/80 px-8 py-7 text-center shadow-xl shadow-black/20">
                <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-neutral-700 bg-neutral-800">
                  <div className="h-4 w-6 rounded-sm border border-neutral-500">
                    <div className="mx-auto mt-4 h-px w-3 bg-neutral-500" />
                  </div>
                </div>
                <span className="text-sm leading-6 text-neutral-400">
                  プロジェクトを開くと編集前の画面が表示されます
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
            message="停止中です。「開く」で再表示します。"
          />
        ) : url && !loaded ? (
          <PreviewOverlay tone="loading" message="起動中..." />
        ) : null}
      </div>
    </div>
  );
}
