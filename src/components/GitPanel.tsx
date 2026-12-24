import { IdeLink } from "./IdeLink.tsx";
import { useEffect, useRef, useState } from "react";
import { api, getErrorMessage, type GitStatusResp } from "../lib/api.ts";
import type { GitDiff, GitEntry, ProjectInfo } from "../lib/types.ts";
import { DiffView } from "./DiffView.tsx";

interface Props {
  active?: boolean;
  onCountChange?: (count: number) => void;
  info: ProjectInfo | null;
  projectBusy?: boolean;
  onBeforeResynced?: (info: ProjectInfo) => void;
}

const MAX_FILES = 200;

function selectablePaths(entries: GitEntry[] = []) {
  return entries.slice(0, MAX_FILES).filter(entry => !entry.protected).map(entry => entry.path);
}

function DiffContent({ data, busy }: { data: GitDiff; busy: boolean }) {
  if (data.binary) return <p>バイナリファイルの差分は表示できません。</p>;
  if (data.tooLarge) return <p>ファイルが大きすぎるため差分を表示できません。</p>;
  return (
    <>
      {data.diff ? (
        <DiffView readOnly busy={busy} diff={data.diff} relFile={data.file} />
      ) : (
        !data.truncated && <p>内容の差分はありません</p>
      )}
      {data.truncated && (
        <p className="text-amber-300">表示上限を超えたため、差分の末尾を省略しました。</p>
      )}
    </>
  );
}

export function GitPanel(props: Props) {
  return <ProjectGitPanel key={JSON.stringify([props.info?.root, props.info?.gitMode])} {...props} />;
}

function ProjectGitPanel({ active = true, onCountChange, info, projectBusy, onBeforeResynced }: Props) {
  const root = info?.root ?? "";
  const available = Boolean(root && info?.gitMode !== "none");
  const [status, setStatus] = useState<GitStatusResp>({ changes: [] });
  const [checked, setChecked] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [operation, setOperation] = useState<"draft" | "commit" | "discard" | "resync" | null>(null);
  const [committed, setCommitted] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState("");
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [pending, setPending] = useState<GitEntry | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const ownEvent = useRef<Event | null>(null);
  const requestId = useRef(0);
  const diffId = useRef(0);
  const projectGen = useRef(0);
  // 旧サーバーの引用済みパスは表示専用。操作には構造化されたパスだけを使う。
  const entries =
    status.entries ??
    status.changes.map((line): GitEntry => ({
      code: line.slice(0, 2),
      path: line.slice(3),
      protected: true,
    }));
  const selectable = selectablePaths(entries);
  useEffect(() => onCountChange?.(entries.length), [entries.length, onCountChange]);
  const busy = Boolean(projectBusy || loading || operation);
  // 差分取得中も別ファイルの選択は許可し、古い応答は diffId で破棄する。
  const blocked = busy || Boolean(pending);
  const writingDisabled = blocked || Boolean(selected && !diff);
  const canCommit = available && entries.length > 0 && message.trim() && !writingDisabled;
  const canResync =
    info?.gitMode === "worktree" && status.beforeHead != null && (committed || status.head !== status.beforeHead);

  function closeDiff() {
    diffId.current++;
    setSelected("");
    setDiff(null);
  }

  async function loadChanges(preserveNotice = false) {
    if (!available) return;
    const id = ++requestId.current;
    setLoading(true);
    setError("");
    if (!preserveNotice) setNotice("");
    try {
      const result = await api.gitStatus();
      if (id === requestId.current) {
        setStatus(result);
        const remaining = new Set(selectablePaths(result.entries));
        setChecked(paths => paths.filter(path => remaining.has(path)));
      }
    } catch (e) {
      if (id === requestId.current) setError(getErrorMessage(e));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }

  useEffect(() => {
    void loadChanges();
    const onApplied = (event: Event) => {
      if (event === ownEvent.current) return;
      closeDiff();
      setPending(null);
      void loadChanges();
    };
    window.addEventListener("uim:applied", onApplied);
    return () => {
      projectGen.current++;
      requestId.current++;
      diffId.current++;
      window.removeEventListener("uim:applied", onApplied);
    };
  }, [available]);

  useEffect(() => {
    if (!pending && !busy && origin.current) {
      (origin.current.isConnected && !origin.current.disabled ? origin.current : heading.current)?.focus();
      origin.current = null;
    }
  }, [pending, busy]);

  useEffect(() => {
    if (!active) {
      origin.current = null;
      setPending(null);
      return;
    }
    if (!pending) return;
    function onEscape(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]") || event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      if (!busy) setPending(null);
    }
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [active, pending, busy]);

  async function showDiff(path: string) {
    const id = ++diffId.current;
    setSelected(path);
    setDiff(null);
    setError("");
    setNotice("");
    try {
      const result = await api.gitDiff(path, root);
      if (id === diffId.current) setDiff(result);
    } catch (e) {
      if (id === diffId.current) {
        setSelected("");
        setError(getErrorMessage(e));
      }
    }
  }

  async function run(action: NonNullable<typeof operation>) {
    const gen = projectGen.current;
    setOperation(action);
    setError("");
    setNotice("");
    try {
      if (action === "draft") {
        const { history } = await api.editHistory();
        if (gen !== projectGen.current) return;
        // /edit/history は新しい順。入力欄に合わせて改行を畳む。
        const instructions = new Set<string>();
        for (const entry of history) {
          const text = entry.instruction?.trim().replace(/\s+/g, " ");
          if (entry.kind === "apply" && text) instructions.add(text);
          if (instructions.size === 3) break;
        }
        if (instructions.size) {
          setMessage([...instructions].join(" / ").slice(0, 500).replace(/[\uD800-\uDBFF]$/, ""));
        } else setNotice("下書きに使える適用履歴がありません");
      } else if (action === "commit") {
        if (checked.length) {
          const selectedSet = new Set(checked);
          const entryPaths = new Set(entries.map(entry => entry.path));
          const files = new Set(selectedSet);
          for (const entry of entries) {
            if (selectedSet.has(entry.path) && entry.origPath && entry.code.includes("R") && !entry.code.includes("C")) {
              if (entryPaths.has(entry.origPath) && !selectedSet.has(entry.origPath)) {
                setError(`リネーム元に別の変更があります。${entry.path} をコミットするには ${entry.origPath} も選択してください。`);
                return;
              }
              files.add(entry.origPath);
            }
          }
          await api.gitCommit(message.trim(), root, [...files]);
        } else await api.gitCommit(message.trim(), root);
        if (gen !== projectGen.current) return;
        closeDiff();
        setChecked([]);
        setMessage("");
        setCommitted(true);
        setNotice("コミットしました");
        await loadChanges(true);
      } else if (action === "discard" && pending) {
        await api.gitDiscard(pending.path, root);
        if (gen !== projectGen.current) return;
        if (selected === pending.path) closeDiff();
        setNotice(pending.path + " の変更を破棄しました");
        ownEvent.current = new CustomEvent("uim:applied");
        window.dispatchEvent(ownEvent.current);
        ownEvent.current = null;
        await loadChanges(true);
      } else if (action === "resync") {
        const result = await api.gitResyncBefore(root);
        if (gen !== projectGen.current) return;
        if (!result.resynced) {
          setNotice("このプレビューモードでは最新化できません。プレビューを再起動してください。");
          return;
        }
        setCommitted(false);
        setStatus((prev) => ({ ...prev, head: result.head, beforeHead: result.head }));
        setNotice("編集前を最新化しました");
        onBeforeResynced?.(result.info);
      }
    } catch (e) {
      if (gen === projectGen.current) setError(getErrorMessage(e));
    } finally {
      if (gen === projectGen.current) {
        setOperation(null);
        setPending(null);
      }
    }
  }

  return (
    <section className="border-t border-neutral-800 bg-neutral-950 text-xs text-neutral-300 [overflow-wrap:anywhere] [&_button:focus-visible]:outline-2 [&_button:focus-visible]:-outline-offset-2 [&_button:focus-visible]:outline-accent-400 [&_button:disabled]:opacity-50">
      <div className="flex items-center justify-between border-b border-neutral-900 px-3 py-1">
        <div className="flex items-center gap-2">
          <h3 ref={heading} tabIndex={-1} className="font-semibold text-neutral-200">Git</h3>
          {available && (
            <span className="rounded bg-neutral-800 px-1.5 py-0.5 text-neutral-300">
              {loading ? "確認中" : `${entries.length} changes`}
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={!available || writingDisabled}
          onClick={() => {
            closeDiff();
            void loadChanges();
          }}
          className="rounded px-2 py-2 enabled:hover:bg-neutral-800"
        >
          更新
        </button>
      </div>
      <div className="space-y-2 px-3 py-2">
        {!available ? (
          <p>{info ? "Git なし" : "プロジェクト未オープン"}</p>
        ) : (
          <>
            {error && (
              <p role="alert" className="rounded bg-red-950/50 p-2 text-red-300">
                {error}
              </p>
            )}
            {notice && (
              <p role="status" className="rounded bg-green-950/40 p-2 text-green-300">
                {notice}
              </p>
            )}
            {!loading && !error && !entries.length && <p>変更なし</p>}
            {selectable.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 text-[11px] text-neutral-400">
                <button className="h-6 rounded px-2 hover:bg-raised" disabled={blocked || checked.length === selectable.length}
                  onClick={() => setChecked(selectable)}>全選択</button>
                <button className="h-6 rounded px-2 hover:bg-raised" disabled={blocked || !checked.length}
                  onClick={() => setChecked([])}>選択解除</button>
                <span className="ml-auto">{checked.length ? checked.length + " 件選択中" : "未選択時は全変更をコミット"}</span>
              </div>
            )}
            {entries.length > 0 && (
              <div className="max-h-48 overflow-auto rounded border border-neutral-800">
                {entries.slice(0, MAX_FILES).map((entry, i) => {
                  const { code, path, origPath } = entry;
                  const reason = entry.protected
                    ? "保護対象のため差分表示と破棄はできません"
                    : undefined;
                  const disabled = blocked || entry.protected;
                  return (
                    <div
                      key={path + i}
                      className="flex gap-1 border-b border-neutral-800 last:border-0"
                    >
                      {!entry.protected && <label className="flex w-6 shrink-0 cursor-pointer justify-center">
                        <input type="checkbox" className="w-4 accent-accent-400 focus-visible:outline-accent-400"
                          aria-label={path + " をコミット対象に選択"} disabled={blocked}
                          checked={checked.includes(path)}
                          onChange={() => setChecked(paths => paths.includes(path)
                            ? paths.filter(p => p !== path) : [...paths, path])} />
                      </label>}
                      <button
                        type="button"
                        title={status.entries ? (reason ?? path) : path}
                        aria-disabled={disabled}
                        disabled={disabled}
                        aria-label={code.trim() + " " + (origPath ? origPath + " → " : "") + path}
                        aria-pressed={selected === path}
                        onClick={() => showDiff(path)}
                        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-left font-mono enabled:hover:bg-neutral-800 aria-pressed:bg-accent-950"
                      >
                        <span className="whitespace-pre text-amber-300">{code}</span>
                        <span className="truncate">
                          {origPath && origPath + " → "}
                          {path}
                        </span>
                      </button>
                      {!entry.protected && <IdeLink compact root={root} file={path} />}
                      <button
                        type="button"
                        disabled={writingDisabled || entry.protected}
                        aria-disabled={writingDisabled || entry.protected}
                        title={reason}
                        aria-label={path + " の変更を破棄"}
                        onClick={(e) => {
                          origin.current = e.currentTarget;
                          setPending(entry);
                          setError("");
                          setNotice("");
                        }}
                        className="shrink-0 px-3 py-2 text-red-300 enabled:hover:bg-red-950"
                      >
                        破棄
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {entries.length > MAX_FILES && <p>他 {entries.length - MAX_FILES} 件</p>}
            {pending && (
              <div
                role="alertdialog"
                aria-label="変更を破棄しますか？"
                aria-describedby="discard-description"
                className="space-y-2 rounded border border-red-900 bg-red-950/30 p-2"
              >
                <p id="discard-description" className="leading-relaxed">
                  <strong className="block whitespace-pre-wrap font-mono">{pending.path}</strong>
                  {/^[?ARC]|^ A/.test(pending.code)
                    ? "ファイルを削除します。"
                    : "HEAD の内容に戻します。"}
                  元に戻せません。
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    autoFocus
                    disabled={busy}
                    onClick={() => setPending(null)}
                    className="flex-1 rounded border border-neutral-600 py-2 hover:bg-neutral-800"
                  >
                    キャンセル
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => run("discard")}
                    className="flex-1 rounded bg-red-700 py-2 text-white hover:bg-red-600"
                  >
                    {operation === "discard" ? "破棄中…" : "破棄する"}
                  </button>
                </div>
              </div>
            )}
            {selected && (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono" title={selected}>
                    {diff?.diff ? "HEAD との差分" : selected}
                  </span>
                  <IdeLink compact root={root} file={selected} />
                  <button
                    type="button"
                    disabled={blocked}
                    onClick={closeDiff}
                    className="shrink-0 p-2 hover:bg-neutral-800"
                  >
                    差分を閉じる
                  </button>
                </div>
                {diff ? (
                  <DiffContent data={diff} busy={blocked} />
                ) : (
                  <p role="status">差分を読み込み中…</p>
                )}
              </div>
            )}
            {canResync && (
              <button
                type="button"
                disabled={writingDisabled}
                onClick={() => run("resync")}
                className="w-full rounded border border-accent-600 py-2 text-accent-300 enabled:hover:bg-accent-950"
              >
                {operation === "resync" ? "最新化中…" : "編集前(HEAD)を最新化"}
              </button>
            )}
            <div className="flex items-center justify-between gap-1">
              <label className="text-neutral-400" htmlFor="git-message">Commit message</label>
              <button className="h-7 rounded px-2 text-accent-300 hover:bg-raised"
                disabled={!entries.length || writingDisabled} onClick={() => run("draft")}>
                {operation === "draft" ? "取得中…" : "履歴から下書き"}
              </button>
            </div>
            <input
              id="git-message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              disabled={!entries.length || writingDisabled}
              className="w-full rounded border border-neutral-700 bg-neutral-900 px-2 py-2 text-neutral-200 focus:border-accent-500 disabled:opacity-50"
            />
            <button
              type="button"
              onClick={() => run("commit")}
              disabled={!canCommit}
              className="w-full rounded bg-neutral-700 py-2 font-medium text-neutral-100 enabled:hover:bg-neutral-600"
            >
              {operation === "commit" ? "コミット中…" : checked.length ? `選択した ${checked.length} 件をコミット` : "Commit"}
            </button>
          </>
        )}
      </div>
    </section>
  );
}
