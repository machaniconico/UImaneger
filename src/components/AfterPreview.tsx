import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { DomDescriptor, ProjectInfo } from "../lib/types.ts";
import {
  DEFAULT_VIEWPORT,
  resolveViewportDimensions,
  type ViewportState,
} from "../lib/viewport.ts";
import { PreviewOverlay } from "./PreviewOverlay.tsx";
import { usePreviewBridge } from "./usePreviewBridge.ts";
import {
  INITIAL_NAVIGATION,
  useFramePath,
  type PreviewNavigation,
} from "./useFramePath.ts";
import type { PreviewPeer, ScrollPosition } from "../lib/preview-sync.ts";

export const LOAD_TIMEOUT_MS = 15000;

interface Props {
  info: ProjectInfo | null;
  /** 編集適用のたびに変えると iframe を強制リロードする */
  reloadKey?: number;
  viewport?: ViewportState;
  selectMode?: boolean;
  onSelect?: (d: DomDescriptor) => void;
  /** iframe 内で Esc により選択モードが取り消された */
  onCancel?: () => void;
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

/** 右ペイン: 変更後(作業ツリー)のライブプレビュー。ここからも要素を選択して続けて編集できる。 */
export function AfterPreview({
  info,
  reloadKey = 0,
  viewport = DEFAULT_VIEWPORT,
  selectMode = false,
  onSelect,
  onCancel,
  focusOnSelect = false,
  onRequestSelect,
  navigation = INITIAL_NAVIGATION,
  onRouteChange,
  onScrollChange,
  peerRef,
}: Props) {
  const dims = resolveViewportDimensions(viewport);
  const [manualReload, setManualReload] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [candidate, setCandidate] = useState("");
  const loadTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const url =
    info?.afterProxyPort != null
      ? `http://localhost:${info.afterProxyPort}/`
      : "";
  const { frameKey, framePath, trackPath } = useFramePath(
    navigation,
    `${reloadKey}-${manualReload}-${dims ? "framed" : "full"}`
  );
  const src = url ? new URL(framePath, url).href : "";
  const errorMessage = loadFailed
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
    // 停止中(running===false)はタイムアウトを張らない。バックエンドの
    // teardown 順序に依存せず「停止中」表示を接続エラーに誤って上書きさせない。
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
          <span>変更後 (ライブ)</span>
        </div>
        <div className="flex items-center gap-2">
        {url && info?.running && !selectMode && onRequestSelect && (
          <button
            type="button"
            onClick={onRequestSelect}
            aria-label="ここから選択(変更後)"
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
        </div>
      </div>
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
                data-testid="after-device-frame"
                style={{ width: `${dims.width}px`, height: `${dims.height}px` }}
                className="shrink-0 overflow-hidden rounded-2xl border-4 border-neutral-700 bg-white shadow-2xl shadow-black/50"
              >
                <iframe
                  key={frameKey}
                  ref={iframeRef}
                  src={src}
                  title="変更後プレビュー"
                  onLoad={() => {
                    clearLoadTimeout();
                    setLoaded(true);
                    setLoadFailed(false);
                  }}
                  className="h-full w-full border-0"
                />
              </div>
            </div>
          ) : (
            <iframe
              key={frameKey}
              ref={iframeRef}
              src={src}
              title="変更後プレビュー"
              onLoad={() => {
                clearLoadTimeout();
                setLoaded(true);
                setLoadFailed(false);
              }}
              className="h-full w-full border-0"
            />
          )
        ) : (
          <div className="flex h-full items-center justify-center bg-neutral-950 p-6">
            <div className="flex max-w-xs flex-col items-center rounded-xl border border-neutral-800 bg-neutral-900/80 px-8 py-7 text-center shadow-xl shadow-black/20">
              <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-neutral-700 bg-neutral-800">
                <div className="h-4 w-6 rounded-sm border border-neutral-500">
                  <div className="mx-auto mt-4 h-px w-3 bg-neutral-500" />
                </div>
              </div>
              <span className="text-sm leading-6 text-neutral-400">
                プロジェクトを開くと変更後のプレビューが表示されます
              </span>
            </div>
          </div>
        )}
        {errorMessage ? (
          <PreviewOverlay tone="error" message={errorMessage} />
        ) : idleStopped ? (
          <PreviewOverlay tone="loading" message="停止中です…" />
        ) : url && !loaded ? (
          <PreviewOverlay tone="loading" message="起動中..." />
        ) : null}
      </div>
    </div>
  );
}
