import { ResizeHandle } from "./components/ResizeHandle.tsx";
import { SidebarTabs } from "./components/SidebarTabs.tsx";
import { comparisonCommands, shortcut, sidebarTabs, type Command, type SidebarTab } from "./lib/shortcuts.ts";
import {
  readSidebarWidth, saveSidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX, readViewPrefs, saveViewPrefs,
} from "./lib/view-prefs.ts";
import { lazy, useEffect, useRef, useState } from "react";
import { PixelDiffModal } from "./components/PixelDiffModal.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { DeferredFeature } from "./components/DeferredFeature.tsx";
import { imageDataUrl, type AttachedImage } from "./lib/image-attach.ts";
import type { DomDescriptor, InspectorRuntimeError, ProjectInfo } from "./lib/types.ts";
import { api, getErrorMessage, type StatusResp } from "./lib/api.ts";
import { pruneInstructionDrafts } from "./lib/draft.ts";
import { SERVER_UNREACHABLE_MESSAGE, isNetworkError } from "./lib/network.ts";
import {
  DEFAULT_VIEWPORT,
  VIEWPORT_PRESETS,
  type ViewportState,
} from "./lib/viewport.ts";
import { ProjectBar } from "./components/ProjectBar.tsx";
import { DEFAULT_COMPARISON, percent, type FrameStatus } from "./lib/comparison.ts";
import { PreviewComparison } from "./components/PreviewComparison.tsx";
import { BeforePreview } from "./components/BeforePreview.tsx";
import { AfterPreview } from "./components/AfterPreview.tsx";
import { ViewportToolbar, type StreamTargetInfo } from "./components/ViewportToolbar.tsx";
import { Chat } from "./components/Chat.tsx";
import { GitPanel } from "./components/GitPanel.tsx";
import { StatusPanel } from "./components/StatusPanel.tsx";
import { HistoryPanel } from "./components/HistoryPanel.tsx";
import { INITIAL_NAVIGATION } from "./components/useFramePath.ts";
import { createPreviewSync, type PaneId, type PreviewPeer } from "./lib/preview-sync.ts";

const SettingsModal = lazy(() => import("./components/SettingsModal.tsx").then(m => ({ default: m.SettingsModal })));
const StreamPreview = lazy(() => import("./components/StreamPreview.tsx").then(m => ({ default: m.StreamPreview })));

type MobileTab = "controls" | "before" | "after";

const STATUS_RETRY_DELAYS_MS = [500, 1000, 2000];
const STATUS_POLL_MS = 3000;

/** dev server が HMR で変更を反映するフレームワーク(server/lib/runner.ts の plan.framework と一致させる) */
const HMR_FRAMEWORKS = new Set([
  "Vite",
  "Next.js",
  "Nuxt",
  "SvelteKit",
  "Astro",
  "Angular",
  "Vue CLI",
  "Create React App",
  "Remix",
  "React Router",
  "Tauri (Web UI)",
  "Electron (Renderer)",
  "Capacitor",
  "Ionic",
  "Expo (Web)",
]);

/**
 * 適用後の更新を dev server の HMR に任せてよいか。React Router / Remix は `dev` script が無いと
 * `start` script(本番サーバのことが多く HMR が無い)で起動するため、その場合は再読込する。
 */
export function hasDevServerHmr(framework: string | undefined, runCommand = ""): boolean {
  if (framework === undefined || !HMR_FRAMEWORKS.has(framework)) return false;
  return !/(?:^|\s)run\s+start\s*$/.test(runCommand);
}

export function App() {
  const [info, setInfo] = useState<ProjectInfo | null>(null);
  const [draftRequest, setDraftRequest] = useState<{ instruction: string }>();
  const [tab, setTab] = useState<SidebarTab>("編集");
  const [count, setCount] = useState(0);
  const [width, setWidth] = useState(readSidebarWidth);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  const [palette, setPalette] = useState(false);
  const [pixelDiffOpen, setPixelDiffOpen] = useState(false);
  const [prefsRoot, setPrefsRoot] = useState<string>();
  useEffect(() => saveSidebarWidth(width), [width]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const openSettings = () => setSettingsOpen(true);
  const focusSettingsOpener = () => settingsRef.current?.focus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  // 起動時のステータス取得に失敗した状態(再試行ボタンを出す)
  const [startupFailed, setStartupFailed] = useState(false);
  const startupFailedRef = useRef(false);
  const [loadNonce, setLoadNonce] = useState(0);
  const [selectMode, setSelectMode] = useState(false);
  // 選択中の要素と、どちらのペインから選んだか(ネイティブ接続からの選択は pane が null)
  const [elements, setElements] = useState<Array<{
    descriptor: DomDescriptor;
    pane: PaneId | null;
  }>>([]);
  const selection = elements.at(-1);
  const [adding, setAdding] = useState(false);
  const [runtimeError, setRuntimeError] = useState<InspectorRuntimeError | null>(null);
  const [openFiles, setOpenFiles] = useState(0);
  const [reference, setReference] = useState<AttachedImage | null>(null);
  const [referenceOpacity, setReferenceOpacity] = useState(50);
  const lastPath = selection?.pane ? selection.descriptor.domPath : "";
  const pendingHighlight = useRef("");
  const selected = selection?.descriptor ?? null;
  // 選択モード開始時にキーボードフォーカスを置くペイン
  const [selectFocusPane, setSelectFocusPane] = useState<PaneId>("before");
  // パスバーの状態はプロジェクト(root)ごと。root が変われば "/" に戻る
  const [route, setRoute] = useState({
    root: undefined as string | undefined,
    navigation: INITIAL_NAVIGATION,
    currentPath: "/",
  });
  const activeRoute =
    route.root === info?.root
      ? route
      : { root: info?.root, navigation: INITIAL_NAVIGATION, currentPath: "/" };
  const [syncEnabled, setSyncEnabled] = useState(true);
  const syncEnabledRef = useRef(syncEnabled);
  syncEnabledRef.current = syncEnabled;
  const beforePeerRef = useRef<PreviewPeer>(null);
  const afterPeerRef = useRef<PreviewPeer>(null);
  const [previewSync] = useState(() =>
    createPreviewSync((pane) =>
      pane === "before" ? beforePeerRef.current : afterPeerRef.current
    )
  );
  const [beforeReloadKey, setBeforeReloadKey] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [viewport, setViewport] = useState<ViewportState>(DEFAULT_VIEWPORT);
  const [streamStatus, setStreamStatus] = useState<StreamTargetInfo>({ connected: false });
  const [mobileView, setMobileView] = useState({ controls: true, pane: "before" as PaneId });
  const mobileTab = mobileView.controls ? "controls" : mobileView.pane;
  function setMobileTab(tab: MobileTab) {
    setMobileView(prev => tab === "controls"
      ? { ...prev, controls: true }
      : { controls: false, pane: tab });
  }
  const [comparison, setComparison] = useState(DEFAULT_COMPARISON);
  const [draftDivider, setDraftDivider] = useState<number | null>(null);
  const [beforeStatus, setBeforeStatus] = useState<FrameStatus>("unavailable");
  const [afterStatus, setAfterStatus] = useState<FrameStatus>("unavailable");
  const ready = beforeStatus === "ready" && afterStatus === "ready";
  const reason = selectMode ? "要素選択中は左右並列で表示します"
    : !info?.running || info.beforeProxyPort == null || info.afterProxyPort == null
      ? "比較には両方のプレビューが必要です"
    : info.beforeError || beforeStatus === "error" || afterStatus === "error"
      ? "比較できません。エラーのあるプレビューを再読込してください"
    : "";
  const mode = reason || streamStatus.connected ? "side-by-side" : comparison.requestedMode;
  const stacked = mode !== "side-by-side";
  const divider = draftDivider ?? comparison.dividerPercent;
  function changePercent(value: number) {
    const key = mode === "wipe" ? "dividerPercent" : "afterOpacityPercent";
    setComparison(prev => ({ ...prev, [key]: percent(value, prev[key]) }));
  }
  // ユーザ操作による明示的な停止ごとに進め、Chat の未送信入力をリセットする
  const [stopGen, setStopGen] = useState(0);
  // ステータス取得はここ 1 か所(StatusPanel は props で受ける)。取得失敗中は offline
  const [status, setStatus] = useState<StatusResp | null>(null);
  const provider = status?.provider ?? "anthropic";
  const providerLabel = { anthropic: "Anthropic", openai: "OpenAI", gemini: "Gemini" }[provider];
  const hasKey = status?.hasKey ?? false;
  const [offline, setOffline] = useState(false);
  // 開く/clone/停止の最中は、開始前に取得した古い status で info を巻き戻さない
  const busyRef = useRef(false);
  busyRef.current = busy;
  // プロジェクト切替(開く/clone/停止)の完了ごとに進める世代番号。
  // 要求発行後に世代が進んでいれば、切替前の古い応答は捨てる
  const statusGenRef = useRef(0);
  // 初回取得と定期取得で共有する発行順・適用済み順。応答順逆転で古い応答を適用しない
  const statusReqSeqRef = useRef(0);
  const statusAppliedSeqRef = useRef(0);
  // 最後に成功応答を適用したシーケンス(定期失敗だけでは初回リトライを打ち切らないため分離)
  const statusAppliedSuccessSeqRef = useRef(0);
  // 定期取得の重複発行を防ぐ
  const pollInFlightRef = useRef(false);

  function handleInfo(next: ProjectInfo | null) {
    statusGenRef.current++;
    pruneInstructionDrafts(next?.root);
    setInfo(next);
  }

  function handleStopped() {
    pruneInstructionDrafts(undefined);
    setComparison(DEFAULT_COMPARISON);
    setStopGen((g) => g + 1);
  }

  function handleProjectError(message: string) {
    if (message) {
      startupFailedRef.current = false;
      setStartupFailed(false);
    }
    setError(message);
  }

  function handleSetBusy(next: boolean) {
    busyRef.current = next;
    if (!next) statusGenRef.current++;
    setBusy(next);
  }

  function applyStatus(
    s: StatusResp,
    reqGen: number,
    reqSeq: number,
    { clearStartupError = false } = {}
  ): boolean {
    if (reqGen !== statusGenRef.current || reqSeq <= statusAppliedSeqRef.current) {
      return false;
    }
    statusAppliedSeqRef.current = reqSeq;
    statusAppliedSuccessSeqRef.current = reqSeq;
    setStatus((prev) => (JSON.stringify(prev) === JSON.stringify(s) ? prev : s));
    setOffline(false);
    if (clearStartupError || startupFailedRef.current) {
      startupFailedRef.current = false;
      setError("");
      setStartupFailed(false);
    }
    if (busyRef.current) return true;
    // 同一 root のクラッシュ(running: false)では下書きを残し、別 root への切替・未オープン時だけ整理する
    pruneInstructionDrafts(s.info?.root);
    // サーバ再起動・別タブでの切替・dev server 停止で root / port が変わったら追従する
    setInfo((prev) =>
      JSON.stringify(prev) === JSON.stringify(s.info) ? prev : s.info
    );
    return true;
  }

  useEffect(() => {
    let alive = true;
    const tick = () => {
      // 前回の取得が未完了(api 側のタイムアウト待ち)の間は次を発行しない。
      // 未完了 GET の積み上がりと、応答順の逆転で古い成功が新しい失敗を消すのを防ぐ
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      const reqGen = statusGenRef.current;
      const reqSeq = ++statusReqSeqRef.current;
      api
        .status()
        .then((s) => {
          if (!alive) return;
          applyStatus(s, reqGen, reqSeq);
        })
        .catch(() => {
          if (!alive) return;
          if (reqGen !== statusGenRef.current || reqSeq <= statusAppliedSeqRef.current) return;
          statusAppliedSeqRef.current = reqSeq;
          setOffline(true);
        })
        .finally(() => {
          pollInFlightRef.current = false;
        });
    };
    // 初回取得は下の loadStatus(リトライ付き)が行うので、ここは 3 秒後から
    const t = setInterval(tick, STATUS_POLL_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          resolve();
        }, ms);
      });

    async function loadStatus() {
      let lastError: unknown = null;
      const startGen = statusGenRef.current;
      const startSuccessSeq = statusAppliedSuccessSeqRef.current;
      let lastReqGen = startGen;
      let lastReqSeq = 0;
      for (let attempt = 0; attempt <= STATUS_RETRY_DELAYS_MS.length; attempt++) {
        if (
          !alive ||
          statusGenRef.current !== startGen ||
          statusAppliedSuccessSeqRef.current > startSuccessSeq
        ) {
          return;
        }
        const reqGen = statusGenRef.current;
        const reqSeq = ++statusReqSeqRef.current;
        lastReqGen = reqGen;
        lastReqSeq = reqSeq;
        try {
          const s = await api.status();
          if (!alive) return;
          applyStatus(s, reqGen, reqSeq, { clearStartupError: true });
          return;
        } catch (e) {
          lastError = e;
          if (!alive) return;
          if (reqGen !== statusGenRef.current || statusAppliedSuccessSeqRef.current > reqSeq) return;
          const delay = STATUS_RETRY_DELAYS_MS[attempt];
          if (delay == null) break;
          await wait(delay);
          if (
            !alive ||
            statusGenRef.current !== startGen ||
            statusAppliedSuccessSeqRef.current > startSuccessSeq
          ) {
            return;
          }
        }
      }
      if (
        alive &&
        lastReqGen === statusGenRef.current &&
        statusAppliedSuccessSeqRef.current < lastReqSeq
      ) {
        if (lastReqSeq > statusAppliedSeqRef.current) {
          statusAppliedSeqRef.current = lastReqSeq;
        }
        setOffline(true);
        setError(
          isNetworkError(lastError)
            ? SERVER_UNREACHABLE_MESSAGE
            : getErrorMessage(lastError)
        );
        startupFailedRef.current = true;
        setStartupFailed(true);
      }
    }

    loadStatus();
    return () => {
      alive = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [loadNonce]);

  useEffect(() => {
    setElements([]);
    setAdding(false);
    setRuntimeError(null);
    setReference(null);
    setOpenFiles(0);
    pendingHighlight.current = "";
    setSelectMode(false);
    setSelectFocusPane("before");
    previewSync.reset();
    const prefs = readViewPrefs(info?.root, info?.platform);
    setPrefsRoot(info?.root);
    setComparison(prefs.comparison);
    setViewport(prefs.viewport);
    setSyncEnabled(prefs.syncEnabled);
    setTab("編集");
    setDraftRequest(undefined);
  }, [info?.root]);

  // 切替直後は前のプロジェクトの表示設定が残るため、復元後だけ保存する。
  useEffect(() => {
    if (prefsRoot && prefsRoot === info?.root) {
      saveViewPrefs(prefsRoot, { viewport, comparison, syncEnabled });
    }
  }, [prefsRoot, info?.root, viewport, comparison, syncEnabled]);

  // 編集適用・undo 時に右(After)を更新するための合図 (US-005 が dispatch)。
  // HMR のある dev server では iframe を作り直さず、既に接続済みの HMR に更新を任せる。
  // 作り直すと、ファイル監視の通知が遅い環境(macOS の fsevents 等)で古いモジュールを受け取り、
  // 新しい iframe の HMR 接続前に来た更新も取りこぼして古い表示のまま残ることがあった。
  // HMR の無い構成(Django、静的 HTML など)は従来どおり再読込する。
  const hmrRef = useRef(false);
  hmrRef.current = hasDevServerHmr(info?.framework, info?.runCommand);
  useEffect(() => {
    pendingHighlight.current = "";
    const onApplied = () => {
      setRuntimeError(null);
      if (lastPath) afterPeerRef.current?.highlight(lastPath);
      if (hmrRef.current) return;
      pendingHighlight.current = lastPath;
      setReloadKey((n) => n + 1);
    };
    window.addEventListener("uim:applied", onApplied);
    return () => window.removeEventListener("uim:applied", onApplied);
  }, [lastPath]);

  function onSelect(d: DomDescriptor, pane: PaneId | null) {
    setTab("編集");
    setElements(prev => {
      const retained = adding ? prev : !selectMode ? prev.slice(0, -1) : [];
      return [...retained.filter(item => item.descriptor.domPath !== d.domPath), { descriptor: d, pane }].slice(-5);
    });
    setAdding(false);
    setSelectMode(false);
    setMobileTab("controls");
  }

  function editFiles() {
    setElements([]);
    setTab("編集");
    handleSetSelectMode(false);
    setOpenFiles(n => n + 1);
  }
  function startSelect(pane: PaneId, append = false) {
    setAdding(append);
    setMobileTab(pane);
    setSelectFocusPane(pane);
    setSelectMode(true);
  }

  function handleSetSelectMode(next: boolean) {
    // 続けて編集するときは、直前に選んだペインから始める
    if (next) startSelect(selection?.pane ?? "before");
    else {
      setAdding(false);
      setSelectMode(false);
      setMobileTab("controls");
    }
  }

  function handleNavigate(path: string) {
    previewSync.expect(path);
    setRoute({
      root: info?.root,
      navigation: { path, nonce: activeRoute.navigation.nonce + 1 },
      currentPath: path,
    });
  }

  function handleRouteChange(pane: PaneId, path: string) {
    previewSync.route(pane, path, syncEnabledRef.current);
    const root = info?.root;
    setRoute((prev) =>
      prev.root === root
        ? { ...prev, currentPath: path }
        : { root, navigation: INITIAL_NAVIGATION, currentPath: path }
    );
  }

  async function handleConnectStream(params: {
    kind: "cdp" | "flutter" | "android";
    endpoint?: string;
    serial?: string;
  }) {
    const res = await api.streamConnect(params);
    if (!res.ok || !res.status?.connected) {
      throw new Error(res.error || "ネイティブプレビューに接続できませんでした");
    }
    setStreamStatus(res.status);
    setMobileTab("before");
  }

  async function handleDisconnectStream() {
    await api.streamDisconnect().catch(() => {});
    setStreamStatus({ connected: false });
  }

  const commands: Command[] = [
    { label: "プロジェクト設定　起動コマンド", run: () => {
      setMobileTab("controls");
      const details = document.querySelector<HTMLDetailsElement>("#project-settings");
      if (details) {
        details.open = true;
        requestAnimationFrame(() => details.querySelector("input")?.focus());
      }
    } },
    { label: "LLM 設定", run: () => { setMobileTab("controls"); openSettings(); } },
    ...sidebarTabs.map(name => ({
      label: "サイドバー　" + name,
      run: () => {
        setMobileTab("controls");
        setTab(name);
        requestAnimationFrame(() => document.getElementById("tab-" + name)?.focus());
      },
    })),
    { label: "要素選択を切り替え", key: "s", disabled: busy || (!info?.running && !streamStatus.connected),
      run: () => handleSetSelectMode(!selectMode) },
    ...comparisonCommands.map(({ label, mode, key }) => ({
      label, key, disabled: !!reason || streamStatus.connected,
      run: () => setComparison(prev => ({ ...prev, requestedMode: mode })),
    })),
    ...VIEWPORT_PRESETS.map(({ label, id }) => ({
      label: "ビューポート　" + label,
      run: () => setViewport(prev => ({ ...prev, preset: id })),
    })),
  ];

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!settingsOpen && !pixelDiffOpen) shortcut(event, commands, () => setPalette(v => !v));
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  return (
    <div className="flex h-full flex-col bg-base text-neutral-200 lg:min-w-[1000px] lg:flex-row">
      {palette && <CommandPalette commands={commands} onClose={() => setPalette(false)} />}
      {pixelDiffOpen && (
        <PixelDiffModal streamConnected={streamStatus.connected} onClose={() => setPixelDiffOpen(false)} />
      )}
      {/* モバイル幅用タブ切替バー (lg 以上では非表示) */}
      <nav
        aria-label="ペイン切替"
        className="flex shrink-0 border-b border-neutral-800 bg-surface text-xs lg:hidden"
      >
        {(
          stacked
            ? [["controls", "操作"], [mobileView.pane, "比較"]] as const
            : [["controls", "操作"], ["before", "編集前"], ["after", "変更後"]] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={mobileTab === id}
            onClick={() => setMobileTab(id)}
            className={`min-h-11 flex-1 py-2 text-center font-medium transition-colors ${
              mobileTab === id
                ? "border-b-2 border-accent-500 text-white"
                : "text-neutral-400 hover:text-neutral-200"
            }`}
          >
            {label}
          </button>
        ))}
      </nav>

      {/* 左: GUI 操作パネル */}
      <aside
        style={{ "--sidebar-width": width + "px" } as React.CSSProperties}
        className={`${
          mobileTab === "controls" ? "flex" : "hidden"
        } min-h-0 flex-1 flex-col overflow-y-auto border-r border-neutral-800 bg-surface lg:flex lg:w-(--sidebar-width) [&>*]:shrink-0 lg:flex-none lg:shrink-0 lg:border-r-0`}
      >
        {settingsOpen && (
          <DeferredFeature onDismiss={() => { setSettingsOpen(false); focusSettingsOpener(); }}>
            <SettingsModal
              open
              onClose={() => setSettingsOpen(false)}
              onOpenerFocus={focusSettingsOpener}
              onSaved={({ activeProvider, providers }) => {
                statusGenRef.current++;
                const { model, hasKey } = providers[activeProvider];
                setStatus(prev => ({ info: null, logs: [], ...prev, provider: activeProvider, model, hasKey }));
              }}
            />
          </DeferredFeature>
        )}
        <ProjectBar
          settingsRef={settingsRef}
          provider={providerLabel}
          onOpenSettings={openSettings}
          info={info}
          hasKey={hasKey}
          busy={busy}
          setBusy={handleSetBusy}
          onInfo={handleInfo}
          onStopped={handleStopped}
          onError={handleProjectError}
          onWarning={setWarning}
          selectMode={selectMode}
          setSelectMode={handleSetSelectMode}
        />
        {error && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 whitespace-pre-wrap border-b border-red-900 bg-red-950 px-3 py-2 text-xs text-red-300"
          >
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">{error}</span>
            {startupFailed && (
              <button
                type="button"
                onClick={() => {
                  startupFailedRef.current = false;
                  setError("");
                  setStartupFailed(false);
                  setLoadNonce((n) => n + 1);
                }}
                className="shrink-0 rounded-md border border-red-800 px-2 py-0.5 text-[11px] text-red-200 hover:bg-red-900"
              >
                再試行
              </button>
            )}
          </div>
        )}
        {warning && (
          <div
            role="status"
            className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-b border-amber-900 bg-amber-950 px-3 py-2 text-xs text-amber-300"
          >
            {warning}
          </div>
        )}
        <SidebarTabs active={tab} onChange={setTab} count={count} openPalette={() => setPalette(true)} />
        <div role="tabpanel" id="panel-編集" aria-labelledby="tab-編集" hidden={tab !== "編集"}
          className={`min-h-[420px] flex-auto flex-col ${tab === "編集" ? "flex" : "hidden"}`}>
          <Chat
            draftRequest={draftRequest}
            active={tab === "編集"}
            dock={dock}
            onShowEdit={() => { setTab("編集"); setMobileTab("controls"); }}
            onShowGit={() => { setTab("Git"); setMobileTab("controls"); }}
            provider={provider}
            providerLabel={providerLabel}
            llmModel={status?.model}
            onOpenSettings={openSettings}
            key={info?.root ?? "none"}
            root={info?.root}
            clearDraftNonce={stopGen}
            projectBusy={busy}
            selected={selected}
            descriptors={elements.map(item => item.descriptor)}
            onAddElement={() => startSelect(selection?.pane ?? "before", true)}
            onRemoveElement={index => {
              const remaining = elements.filter((_, i) => i !== index);
              setElements(remaining);
            }}
            onSelectPath={selection?.pane && !streamStatus.connected ? path =>
              (selection.pane === "before" ? beforePeerRef : afterPeerRef).current?.selectPath(path) : undefined}
            runtimeError={runtimeError}
            onDismissError={() => setRuntimeError(null)}
            openFiles={openFiles}
            referenceId={reference?.id}
            onReference={setReference}
            selectedFrom={selection?.pane}
            hasKey={hasKey}
            selectionModeActive={selectMode}
            webPreview={info?.platform === "web" && info.previewMode === "iframe"}
            streamConnected={streamStatus.connected}
            onDeselect={() => {
              if (!adding) setElements([]);
              handleSetSelectMode(false);
            }}
          />
        </div>
        <div role="tabpanel" id="panel-Git" aria-labelledby="tab-Git" hidden={tab !== "Git"} className="flex-1 bg-base">
          <GitPanel
            active={tab === "Git"}
            onCountChange={setCount}
            info={info}
            projectBusy={busy}
            onBeforeResynced={(next) => {
              if (busyRef.current || next.root !== info?.root) return;
              setBeforeReloadKey((key) => key + 1);
              if (JSON.stringify(next) !== JSON.stringify(info)) handleInfo(next);
            }}
          />
        </div>
        <div role="tabpanel" id="panel-履歴" aria-labelledby="tab-履歴" hidden={tab !== "履歴"} tabIndex={0} className="flex-1 bg-base">
          {tab === "履歴" && <HistoryPanel root={info?.root} standalone
            onReuseInstruction={instruction => {
              setDraftRequest({ instruction });
              setTab("編集");
              setMobileTab("controls");
            }} />}
        </div>
        <StatusPanel status={status} offline={offline} />
      </aside>
      <ResizeHandle vertical label="サイドバーの幅" value={width} min={SIDEBAR_MIN} max={SIDEBAR_MAX} onChange={setWidth} />

      {/* 右側プレビュー領域 (ツールバー + 編集前 / 変更後) */}
      <div
        className={`${
          mobileTab === "controls" ? "hidden" : "flex"
        } min-h-0 min-w-0 flex-1 flex-col overflow-y-auto lg:flex`}
      >
        <ViewportToolbar
          onOpenPixelDiff={() => setPixelDiffOpen(true)}
          value={viewport}
          onChange={setViewport}
          platform={info?.platform}
          streamStatus={streamStatus}
          onConnectStream={handleConnectStream}
          onDisconnectStream={handleDisconnectStream}
          path={activeRoute.currentPath}
          onNavigate={handleNavigate}
          navigationDisabled={info?.afterProxyPort == null && info?.beforeProxyPort == null}
          syncEnabled={syncEnabled}
          onSyncChange={setSyncEnabled}
          comparison={{
            mode, reason, ready, selecting: selectMode,
            value: mode === "wipe" ? divider : comparison.afterOpacityPercent,
            onMode: requestedMode => setComparison(prev => ({ ...prev, requestedMode })),
            onValue: changePercent,
          }}
        />
        {reference && !streamStatus.connected && (
          <div className="flex flex-wrap items-center gap-2 border-b border-raised bg-surface px-3 py-1 text-xs">
            <label className="flex flex-wrap items-center gap-2">
              参考画像の不透明度
              <input type="range" min="0" max="100" aria-label="参考画像の不透明度"
                className="accent-accent-400" value={referenceOpacity}
                onChange={event => setReferenceOpacity(event.currentTarget.valueAsNumber)} />
              <span className="w-10 tabular-nums">{referenceOpacity}%</span>
            </label>
            <button className="uim-chip" aria-label="参考画像を解除" onClick={() => setReference(null)}>×</button>
          </div>
        )}
        {streamStatus.connected ? (
          <div className="min-h-0 flex-1">
            <DeferredFeature>
              <StreamPreview
                streamStatus={streamStatus}
                onStatusChange={setStreamStatus}
                label={streamStatus.label ?? streamStatus.kind ?? "native"}
                selectMode={selectMode}
                onSelect={(d) => onSelect(d, null)}
                onDisconnect={handleDisconnectStream}
              />
            </DeferredFeature>
          </div>
        ) : (
          <PreviewComparison
            mode={mode}
            tab={mobileTab}
            viewport={viewport}
            ready={ready}
            divider={divider}
            dragging={draftDivider !== null}
            opacity={comparison.afterOpacityPercent}
            onDrag={setDraftDivider}
            onCommit={changePercent}
          >
            <BeforePreview
              onEditFiles={editFiles}
              onStatus={setBeforeStatus}
              reloadKey={beforeReloadKey}
              key={info?.root ?? "none"}
              info={info}
              selectMode={selectMode}
              onSelect={(d) => onSelect(d, "before")}
              onCancel={() => handleSetSelectMode(false)}
              viewport={viewport}
              onDismissKeyboard={() => setViewport(prev => ({ ...prev, showKeyboard: false }))}
              focusOnSelect={selectFocusPane === "before"}
              onRequestSelect={() => startSelect("before")}
              navigation={activeRoute.navigation}
              onRouteChange={(path) => handleRouteChange("before", path)}
              onScrollChange={(pos) =>
                previewSync.scroll("before", pos, syncEnabledRef.current)
              }
              peerRef={beforePeerRef}
            />
            <AfterPreview
              onRuntimeError={setRuntimeError}
              onEditFiles={editFiles}
              reference={reference ? { src: imageDataUrl(reference), opacity: referenceOpacity } : undefined}
              onReady={() => {
                if (pendingHighlight.current) afterPeerRef.current?.highlight(pendingHighlight.current);
                pendingHighlight.current = "";
              }}
              onStatus={setAfterStatus}
              key={info?.root ?? "none"}
              info={info}
              reloadKey={reloadKey}
              viewport={viewport}
              onDismissKeyboard={() => setViewport(prev => ({ ...prev, showKeyboard: false }))}
              selectMode={selectMode}
              onSelect={(d) => onSelect(d, "after")}
              onCancel={() => handleSetSelectMode(false)}
              focusOnSelect={selectFocusPane === "after"}
              onRequestSelect={() => startSelect("after")}
              navigation={activeRoute.navigation}
              onRouteChange={(path) => handleRouteChange("after", path)}
              onScrollChange={(pos) =>
                previewSync.scroll("after", pos, syncEnabledRef.current)
              }
              peerRef={afterPeerRef}
            />
          </PreviewComparison>
        )}
        <div ref={setDock} className="contents" />
      </div>
    </div>
  );
}
