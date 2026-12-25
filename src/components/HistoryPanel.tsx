import { DiffView } from "./DiffView.tsx";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, getErrorMessage } from "../lib/api.ts";
import type { EditCheckpoint, HistoryEntry } from "../lib/types.ts";

const kindIcon: Record<HistoryEntry["kind"], string> = {
  apply: "✓",
  undo: "↩",
  redo: "↪",
};

const kindLabel: Record<HistoryEntry["kind"], string> = {
  apply: "適用",
  undo: "元に戻す",
  redo: "やり直し",
};

const kindColor: Record<HistoryEntry["kind"], string> = {
  apply: "text-green-400",
  undo: "text-amber-400",
  redo: "text-cyan-400",
};

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

function formatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--";
  return `${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes()
  ).padStart(2, "0")}`;
}

function Checkpoints({ root }: { root?: string }) {
  const [items, setItems] = useState<EditCheckpoint[]>([]);
  const [label, setLabel] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    api.editCheckpoints(root)
      .then(res => { if (active) setItems(res.checkpoints); })
      .catch(e => { if (active) setError(getErrorMessage(e)); })
      .finally(() => { if (active) setBusy(false); });
    const cancel = () => setConfirm(undefined);
    window.addEventListener("uim:applied", cancel);
    return () => {
      active = false;
      window.removeEventListener("uim:applied", cancel);
    };
  }, [root]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setConfirm(undefined);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (e) {
      setError(getErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="チェックポイント" className="space-y-1 border-b border-neutral-800 py-2 [&_button]:h-7 [&_button]:rounded [&_button]:px-2 [&_button:hover]:bg-raised [&_button:disabled]:opacity-50">
      <h3 className="font-semibold text-neutral-300">チェックポイント</h3>
      <form className="flex gap-1" onSubmit={e => {
        e.preventDefault();
        if (!label.trim()) return;
        void run(async () => {
          const { checkpoint } = await api.createCheckpoint(label.trim(), root);
          setItems(prev => [checkpoint, ...prev]);
          setLabel("");
        });
      }}>
        <input aria-label="チェックポイント名" placeholder="例：配色変更前" maxLength={80}
          disabled={busy} value={label} onChange={e => setLabel(e.target.value)}
          className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-100" />
        <button disabled={busy || !label.trim()} className="text-accent-300">作成</button>
      </form>
      <ul className="max-h-40 overflow-y-auto">
        {items.map(cp => (
          <li key={cp.id} className="flex flex-wrap items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-neutral-200" title={cp.label}>{cp.label}</span>
            <time dateTime={cp.createdAt}>{formatTime(cp.createdAt)}</time>
            {confirm === cp.id ? (
              <div className="my-1 w-full space-y-2 rounded-md border border-amber-700 bg-amber-950/40 p-2">
                <p className="leading-relaxed text-amber-200 [overflow-wrap:anywhere]">
                  「{cp.label}」以降の編集をまとめて取り消しますか？
                </p>
                <div className="flex flex-wrap justify-between gap-3">
                  <button className="border border-amber-500 font-semibold text-amber-300" onClick={() => run(async () => {
                    const result = await api.restoreCheckpoint(cp.id, root);
                    setMessage(`${result.restoredSteps} 手戻しました。`);
                    window.dispatchEvent(new CustomEvent("uim:applied", { detail: { ...result, root } }));
                  })}>復元を確定</button>
                  <button className="border border-neutral-600" onClick={() => setConfirm(undefined)}>キャンセル</button>
                </div>
              </div>
            ) : <>
              <button className="text-accent-300" disabled={busy} onClick={() => setConfirm(cp.id)}>復元</button>
              <button disabled={busy} onClick={() => run(async () => {
                await api.deleteCheckpoint(cp.id, root);
                setItems(prev => prev.filter(item => item.id !== cp.id));
              })}>削除</button>
            </>}
          </li>
        ))}
      </ul>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
    </section>
  );
}

interface Props {
  onReuseInstruction?: (instruction: string) => void;
  standalone?: boolean;
  /** 開いているプロジェクトの root。変わったら前の履歴を捨てて取得し直す */
  root?: string;
}

export function HistoryPanel({ root, standalone, onReuseInstruction }: Props) {
  const diffId = useId();
  const [expanded, setExpanded] = useState<string[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [loading, setLoading] = useState(!!standalone);
  const [offline, setOffline] = useState(false);
  const [open, setOpen] = useState(false);
  // 古いリクエストの遅い応答(切替前プロジェクトの履歴)で上書きしないための世代番号
  const requestIdRef = useRef(0);

  const refresh = useCallback(() => {
    setLoading(true);
    const requestId = ++requestIdRef.current;
    api
      .editHistory()
      .then((res) => {
        if (requestId !== requestIdRef.current) return;
        setLoading(false);
        setHistory(res.history);
        setOffline(false);
      })
      .catch(() => {
        if (requestId !== requestIdRef.current) return;
        setLoading(false);
        // 古い履歴を出し続けない
        setHistory([]);
        setOffline(true);
      });
  }, []);

  useEffect(() => { if (standalone) refresh(); }, [standalone, refresh]);

  const mountedRoot = useRef(root);
  useEffect(() => {
    if (mountedRoot.current === root) return;
    mountedRoot.current = root;
    setExpanded([]);
    requestIdRef.current++;
    setHistory([]);
    setOffline(false);
    if (open || standalone) refresh();
  }, [root, open, standalone, refresh]);

  useEffect(() => {
    window.addEventListener("uim:applied", refresh);
    return () => window.removeEventListener("uim:applied", refresh);
  }, [refresh]);

  const list = (
    <div className={standalone ? "space-y-2" : "mt-2 max-h-36 space-y-1 overflow-y-auto"}>
      {(standalone || open) && <Checkpoints key={root} root={root} />}
      {loading && !history.length ? (
        <p role="status">履歴を読み込み中…</p>
      ) : offline ? (
        <div role="alert" className="text-red-300">
          サーバに接続できません
        </div>
      ) : history.length === 0 ? (
        <div className="text-neutral-400">まだ編集はありません</div>
      ) : (
        history.map((entry) => (
          <div key={entry.id} className="flex items-start gap-2 border-l border-neutral-700 px-2 py-1.5 transition-colors duration-150 hover:bg-neutral-900">
            <span
              role="img"
              aria-label={kindLabel[entry.kind]}
              className={`shrink-0 font-semibold ${kindColor[entry.kind]}`}
            >
              {kindIcon[entry.kind]}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-neutral-300" title={entry.relFile}>
                  {fileName(entry.relFiles?.[0] ?? entry.relFile)}
                </span>
                {entry.relFiles && entry.relFiles.length > 1 &&
                  <span className="shrink-0 text-neutral-400" title={entry.relFiles.join("\n")}>{entry.relFiles.length} ファイル</span>}
                {entry.persisted && <span className="shrink-0 rounded bg-raised px-1.5 text-[11px] text-amber-300"
                  title="過去セッションの履歴のため Undo 対象外">記録のみ</span>}
                <time className="shrink-0 text-neutral-400" dateTime={entry.appliedAt}>
                  {formatTime(entry.appliedAt)}
                </time>
              </div>
              {entry.summary && (
                <div className="truncate text-neutral-400">{entry.summary}</div>
              )}
              {entry.instruction && <p className="mt-1 whitespace-pre-wrap leading-relaxed text-neutral-200 [overflow-wrap:anywhere]">{entry.instruction}</p>}
              <div className="flex flex-wrap gap-2 text-accent-300 [&_button]:h-7 [&_button]:rounded [&_button]:px-1 [&_button:hover]:bg-raised [&_button:focus-visible]:outline-accent-400">
                {entry.instruction && onReuseInstruction &&
                  <button onClick={() => onReuseInstruction(entry.instruction!)}>指示を再利用</button>}
                {entry.diff && <button aria-expanded={expanded.includes(entry.id)}
                  aria-controls={`${diffId}-${entry.id}`}
                  onClick={() => setExpanded(ids => ids.includes(entry.id)
                    ? ids.filter(id => id !== entry.id) : [...ids, entry.id])}>
                  {expanded.includes(entry.id) ? "差分を隠す" : "差分を表示"}
                </button>}
              </div>
              {entry.diff && <div id={`${diffId}-${entry.id}`} hidden={!expanded.includes(entry.id)}>
                {expanded.includes(entry.id) && <DiffView readOnly diff={entry.diff} relFile={entry.relFile}
                  projectRoot={entry.relFiles && entry.relFiles.length > 1 ? undefined : root} />}
              </div>}
            </div>
          </div>
        ))
      )}
    </div>
  );
  if (standalone) return <section aria-label="編集履歴" className="p-3 text-xs">{list}</section>;

  return (
    <details
      className="border-t border-neutral-800 bg-neutral-950 px-3 py-2 text-[11px] text-neutral-400"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) refresh();
      }}
    >
      <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-wide text-neutral-400 transition-colors duration-150 hover:text-neutral-300">
        編集履歴
      </summary>
      {list}
    </details>
  );
}
