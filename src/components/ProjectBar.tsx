import { useEffect, useRef, useState } from "react";
import type { ProjectInfo, SubApp } from "../lib/types.ts";
import { api, getErrorMessage, type CloneResp } from "../lib/api.ts";
import {
  loadRecentProjects,
  removeRecentProject,
  saveRecentProject,
  type RecentProject,
} from "../lib/recent-projects.ts";
import { isRepoUrl } from "../lib/repo-url.ts";

interface Props {
  info: ProjectInfo | null;
  hasKey: boolean;
  provider?: string;
  onOpenSettings?: () => void;
  settingsRef?: React.Ref<HTMLButtonElement>;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onInfo: (i: ProjectInfo | null) => void;
  /** ユーザが明示的に停止ボタンを押して停止成功したときの通知 */
  onStopped?: () => void;
  onError: (m: string) => void;
  /** clone 後の依存インストール失敗など、続行できる警告(赤いエラーにしない) */
  onWarning: (m: string) => void;
  selectMode: boolean;
  setSelectMode: (b: boolean) => void;
}

export function ProjectBar({
  info,
  hasKey, provider, onOpenSettings, settingsRef,
  busy,
  setBusy,
  onInfo,
  onStopped,
  onError,
  onWarning,
  selectMode,
  setSelectMode,
}: Props) {
  const [value, setValue] = useState("");
  const [runCommand, setRunCommand] = useState("");
  // 「起動中…」は開く/clone 操作中だけ。停止など他操作の busy では出さない
  const [opening, setOpening] = useState(false);

  const isRepo = isRepoUrl(value);

  const inputRef = useRef<HTMLInputElement>(null);
  // 履歴・候補から選んだ生パス。入力欄が未編集のうちは再実行でも trim しない
  const exactPathRef = useRef<string | null>(null);
  const [recents, setRecents] = useState<RecentProject[]>(loadRecentProjects);
  const [recentOpen, setRecentOpen] = useState(false);
  const showRecents = recentOpen && recents.length > 0;

  // 直近に調べた monorepo。サブアプリを開いた後も、切り替えられるよう保持する
  const [monorepo, setMonorepo] = useState<{ root: string; apps: SubApp[] } | null>(null);
  const monorepoRef = useRef(monorepo);
  monorepoRef.current = monorepo;
  const subAppsRequestRef = useRef(0);

  async function refreshSubApps(root: string) {
    const known = monorepoRef.current;
    if (known && (known.root === root || known.apps.some((a) => a.path === root))) return;
    const request = ++subAppsRequestRef.current;
    setMonorepo(null);
    try {
      const res = await api.subApps(root);
      if (request !== subAppsRequestRef.current) return;
      setMonorepo(res.apps.length ? { root: res.root, apps: res.apps } : null);
    } catch {
      // 候補は補助情報なので、取得できなければ表示しないだけにする
    }
  }

  useEffect(() => {
    if (info?.root) void refreshSubApps(info.root);
  }, [info?.root]);

  /** 一覧を閉じる。一覧内のボタンが消えるのでフォーカスは入力欄へ戻す */
  function closeRecents() {
    inputRef.current?.focus();
    setRecentOpen(false);
  }

  async function reconcileInfo() {
    try {
      const s = await api.status();
      onInfo(s.info);
    } catch {
      // 元のエラー表示を優先するため、再同期失敗は握りつぶす
    }
  }

  // target 省略 = 手入力(trim する)。履歴・候補のパスは別名の実在し得るので加工せず渡す
  async function openOrClone(target?: string, commandInput = runCommand) {
    const v = target ?? (exactPathRef.current === value ? value : value.trim());
    if (!v || busy) return;
    const asRepo = isRepoUrl(v);
    setRecentOpen(false);
    setBusy(true);
    setOpening(true);
    onError("");
    onWarning("");
    try {
      const command = commandInput.trim() || undefined;
      const res: CloneResp = asRepo
        ? await api.clone(v, command)
        : await api.open(v, command);
      if (res.error) {
        onError(res.error);
        await reconcileInfo();
        // monorepo のルートは起動できないことが多いので、失敗時も候補を探す。
        // URL の場合は clone 先が返ってきた(clone 自体は成功した)ときだけ調べる
        const candidateRoot = asRepo ? res.cloneRoot : v;
        if (candidateRoot) void refreshSubApps(candidateRoot);
      } else {
        if (res.info?.running) {
          // URL(認証情報を含み得る)ではなく開いたローカルパスを残す。
          // 起動コマンドは解決後のもの(ポート入り)ではなくユーザの指定を残す
          setRecents(
            saveRecentProject({
              path: res.info.root,
              framework: res.info.framework,
              runCommand: command ?? "",
            })
          );
        }
        onInfo(res.info ?? null);
        if (res.warning) onWarning(res.warning);
      }
    } catch (e) {
      onError(getErrorMessage(e));
      await reconcileInfo();
      if (!asRepo) void refreshSubApps(v);
    } finally {
      setOpening(false);
      setBusy(false);
    }
  }

  /** 履歴・サブアプリ候補から、入力欄を復元して開く */
  function openSaved(path: string, command: string) {
    if (busy) return;
    exactPathRef.current = path;
    setValue(path);
    setRunCommand(command);
    closeRecents();
    void openOrClone(path, command);
  }

  async function stop() {
    if (busy) return;
    setBusy(true);
    onError("");
    try {
      const res = await api.stop();
      onStopped?.();
      onInfo(res.info);
    } catch (e) {
      onError(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2.5 border-b border-neutral-800 bg-surface px-3 py-3 text-sm text-neutral-200">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="grid h-4 w-4 grid-cols-2 gap-0.5">
            <span className="rounded-[2px] bg-accent-400" />
            <span className="rounded-[2px] bg-accent-600" />
            <span className="rounded-[2px] bg-accent-600" />
            <span className="rounded-[2px] bg-accent-400" />
          </div>
          <span className="font-semibold tracking-tight text-neutral-100">UImaneger</span>
        </div>
        <span className="flex items-center gap-1.5 text-[10px] font-medium">
          <span className="text-xs text-neutral-300">{provider}</span>
          {hasKey ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-green-500/10 px-2 py-0.5 text-green-400 ring-1 ring-inset ring-green-500/20">
              <span className="h-1.5 w-1.5 rounded-full bg-green-400" /> API key OK
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-red-400 ring-1 ring-inset ring-red-500/20">
              <span className="h-1.5 w-1.5 rounded-full bg-red-400" /> key 未設定
            </span>
          )}
          <button ref={settingsRef} type="button" aria-label="LLM 設定を開く" aria-haspopup="dialog"
            className="grid size-8 place-items-center rounded-md text-neutral-300 hover:bg-raised hover:text-white"
            onClick={onOpenSettings}>
            <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M3 6h3m6 0h9M3 18h9m6 0h3"/><circle cx="9" cy="6" r="3"/><circle cx="15" cy="18" r="3"/>
            </svg>
          </button>
        </span>
      </div>

      <div
        className="relative flex flex-col gap-1"
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setRecentOpen(false);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || !showRecents) return;
          e.preventDefault();
          // Chat の Esc(選択解除)まで伝えない
          e.stopPropagation();
          closeRecents();
        }}
      >
        <div className="flex overflow-hidden rounded-lg border border-neutral-700 bg-raised focus-within:border-accent-500 focus-within:ring-1 focus-within:ring-accent-500/40">
          <input
            ref={inputRef}
            value={value}
            onChange={(e) => {
              exactPathRef.current = null;
              setValue(e.target.value);
            }}
            onFocus={() => setRecentOpen(true)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") openOrClone();
            }}
            aria-label="ローカルパスまたはGitリポジトリURL"
            placeholder="ローカルパス または GitリポジトリURL"
            className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-xs text-neutral-200 placeholder:text-neutral-500"
          />
          <button
            onClick={() => openOrClone()}
            disabled={busy}
            className="shrink-0 border-l border-neutral-700 bg-accent-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-500 disabled:opacity-50"
          >
            {opening ? "起動中…" : isRepo ? "Clone & 起動" : "開く"}
          </button>
        </div>
        {recents.length > 0 && (
          <button
            type="button"
            aria-expanded={showRecents}
            aria-controls={showRecents ? "uim-recent-projects" : undefined}
            // クリックでボタンがフォーカスを取らないブラウザでも、先に blur で閉じないようにする
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setRecentOpen((v) => !v)}
            className="self-start rounded-md px-1 py-0.5 text-[11px] text-neutral-400 hover:text-neutral-200"
          >
            最近のプロジェクト ({recents.length}) <span aria-hidden="true">{showRecents ? "▴" : "▾"}</span>
          </button>
        )}
        {showRecents && (
          <ul
            id="uim-recent-projects"
            aria-label="最近のプロジェクト"
            onMouseDown={(e) => e.preventDefault()}
            className="absolute left-0 right-0 top-full z-20 mt-1 max-h-64 overflow-y-auto rounded-lg border border-neutral-700 bg-raised py-1 shadow-xl shadow-black/40"
          >
            {recents.map((p) => (
              <li key={p.path} className="flex items-stretch gap-1 px-1">
                <button
                  type="button"
                  onClick={() => openSaved(p.path, p.runCommand)}
                  disabled={busy}
                  aria-label={`履歴から開く: ${p.path}`}
                  title={p.path}
                  className="flex min-w-0 flex-1 flex-col items-start rounded-md px-1.5 py-1 text-left hover:bg-neutral-700 disabled:opacity-50"
                >
                  <span className="w-full truncate text-xs text-neutral-200">
                    {p.path.split(/[\\/]/).filter(Boolean).pop() ?? p.path}
                    <span className="ml-1.5 text-[10px] text-neutral-400">{p.framework}</span>
                  </span>
                  <span className="w-full truncate text-[10px] text-neutral-400">{p.path}</span>
                  {p.runCommand && (
                    <span className="w-full truncate font-mono text-[10px] text-neutral-400">
                      {p.runCommand}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setRecents(removeRecentProject(p.path));
                    inputRef.current?.focus();
                  }}
                  aria-label={`履歴から削除: ${p.path}`}
                  className="w-7 shrink-0 rounded-md text-neutral-400 hover:bg-neutral-700 hover:text-red-300"
                >
                  <span aria-hidden="true">×</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {monorepo && (
        <section aria-label="サブアプリ候補" className="flex flex-col gap-1">
          <h2 className="text-[11px] text-neutral-400">
            サブアプリ候補 ({monorepo.apps.length})
          </h2>
          <ul className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
            {monorepo.apps.map((app) => {
              const active = Boolean(info?.running) && info?.root === app.path;
              return (
                <li key={app.path} className="max-w-full">
                  <button
                    type="button"
                    onClick={() => openSaved(app.path, "")}
                    disabled={busy}
                    aria-current={active ? "true" : undefined}
                    aria-label={`サブアプリを開く: ${app.relPath} (${app.framework})`}
                    title={app.path}
                    className={`max-w-full truncate rounded-md border px-2 py-1 text-[11px] disabled:opacity-50 ${
                      active
                        ? "border-accent-500 bg-raised text-accent-300"
                        : "border-neutral-700 bg-raised text-neutral-300 hover:border-accent-500 hover:text-white"
                    }`}
                  >
                    {app.relPath}
                    <span className="ml-1.5 text-[10px] text-neutral-400">{app.framework}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <details id="project-settings" className="group border-t border-neutral-800 pt-2">
        <summary className="cursor-pointer select-none text-xs text-neutral-400 hover:text-neutral-200">
          起動設定
        </summary>
        <label className="mt-2 flex flex-col gap-1 text-xs text-neutral-400">
          起動コマンド
          <input
            value={runCommand}
            onChange={(e) => setRunCommand(e.target.value)}
            aria-label="起動コマンド"
            autoComplete="off"
            spellCheck={false}
            placeholder="例: npm run dev"
            className="w-full rounded-lg border border-neutral-700 bg-raised px-2.5 py-1.5 font-mono text-xs text-neutral-200 placeholder:text-neutral-500 outline-none focus:border-accent-500"
          />
        </label>
      </details>

      {info?.running && (
        <>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setSelectMode(!selectMode)}
              data-uim-select-button
              aria-pressed={selectMode}
              disabled={busy}
              className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-medium ${
                selectMode
                  ? "animate-pulse bg-accent-600 text-white shadow-sm shadow-accent-500/30 motion-reduce:animate-none"
                  : "bg-raised text-neutral-300 hover:bg-neutral-700 hover:text-white"
              }`}
            >
              {selectMode ? "選択中…" : "要素を選択"}
            </button>
            <button
              onClick={stop}
              disabled={busy}
              className="rounded-md border border-neutral-700 px-2.5 py-1 text-[11px] text-neutral-400 hover:border-neutral-600 hover:bg-raised hover:text-neutral-200"
            >
              停止
            </button>
          </div>
          <span
            title={`${info.name} · ${info.framework}`}
            className="truncate px-0.5 text-[11px] text-neutral-400"
          >
            {info.name} · {info.framework}
          </span>
        </>
      )}
    </div>
  );
}
