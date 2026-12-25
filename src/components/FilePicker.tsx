import { IdeLink } from "./IdeLink.tsx";
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { api, getErrorMessage } from "../lib/api.ts";

export const FILE_PICKER_MAX = 5;

interface Props {
  hideChips?: boolean;
  openRequest?: number;
  selected: string[];
  onChange: (files: string[]) => void;
  /** 生成・適用中など、変更を受け付けない間 */
  disabled?: boolean;
  /** 要素を選択中は要素編集が優先されるため、ピッカーを閉じて案内だけ出す */
  elementSelected?: boolean;
  root?: string;
}

function splitPath(path: string): { base: string; dir: string } {
  const i = path.lastIndexOf("/");
  return i < 0 ? { base: path, dir: "" } : { base: path.slice(i + 1), dir: path.slice(0, i) };
}

/** 要素を選ばずに編集対象のファイルを直接指定する(インクリメンタル検索・最大 5 件・チップ表示)。 */
export function FilePicker({
  hideChips = false,
  openRequest = 0,
  selected,
  onChange,
  disabled = false,
  elementSelected = false,
  root,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  /** 表示中の files がどのクエリの検索結果か(検索中に旧結果を Enter で選ばないため) */
  const [loadedQuery, setLoadedQuery] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const panelId = useId();
  const atLimit = selected.length >= FILE_PICKER_MAX;
  useEffect(() => {
    if (openRequest) setOpen(true);
  }, [openRequest]);
  const panelOpen = open && !elementSelected && !disabled;

  useEffect(() => {
    if (!panelOpen) return;
    let alive = true;
    setStatus("loading");
    // 入力ごとの再取得を間引く(開いた直後は即時)
    const timer = setTimeout(
      () => {
        api
          .projectFiles(query.trim(), root)
          .then((res) => {
            if (!alive) return;
            setFiles(res.files);
            setLoadedQuery(query);
            setTruncated(res.truncated);
            setActiveIndex(0);
            setStatus("ready");
          })
          .catch((e) => {
            if (!alive) return;
            setError(getErrorMessage(e));
            setStatus("error");
          });
      },
      query ? 150 : 0
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [panelOpen, query, root]);

  useEffect(() => {
    if (panelOpen) inputRef.current?.focus();
  }, [panelOpen]);

  useEffect(() => {
    document
      .getElementById(`${listId}-opt-${activeIndex}`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, listId, files]);

  function toggle(path: string) {
    if (selected.includes(path)) onChange(selected.filter((p) => p !== path));
    else if (!atLimit) onChange([...selected, path]);
  }

  function close() {
    setOpen(false);
    setQuery("");
    toggleRef.current?.focus();
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" && files.length > 0) {
      event.preventDefault();
      setActiveIndex((i) => (i + 1) % files.length);
    } else if (event.key === "ArrowUp" && files.length > 0) {
      event.preventDefault();
      setActiveIndex((i) => (i - 1 + files.length) % files.length);
    } else if (event.key === "Home" && event.ctrlKey && files.length > 0) {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End" && event.ctrlKey && files.length > 0) {
      event.preventDefault();
      setActiveIndex(files.length - 1);
    } else if (event.key === "Enter") {
      // Enter は選択の切替。送信ショートカット(Ctrl/Cmd+Enter)には使わせない
      if (event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      // 検索完了前(debounce / 取得中)は旧クエリの結果が残っているので選択しない
      if (status !== "ready" || loadedQuery !== query) return;
      const path = files[activeIndex];
      if (path) toggle(path);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Backspace" && query === "" && selected.length > 0) {
      onChange(selected.slice(0, -1));
    }
  }

  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={panelOpen}
          aria-controls={panelId}
          disabled={disabled || elementSelected}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700 disabled:cursor-default disabled:opacity-50"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3.5 1.75h5L12.5 5.75v8.5h-9z" />
            <path d="M8.5 1.75v4h4" />
          </svg>
          ファイルを直接指定
          <span className="rounded-full bg-neutral-900 px-1.5 py-px font-mono text-[11px] tabular-nums text-neutral-400">
            {selected.length}/{FILE_PICKER_MAX}
          </span>
        </button>
      </div>

      {elementSelected && (
        <p className="text-[11px] text-neutral-400">
          要素を選択中は、その要素が編集対象になります。選択を解除するとファイルを直接指定できます。
        </p>
      )}

      {!hideChips && <FileChips selected={selected} onChange={onChange} disabled={disabled} elementSelected={elementSelected} />}

      {panelOpen && (
        <div
          id={panelId}
          className="space-y-1.5 rounded-lg border border-neutral-700 bg-surface p-2 shadow-sm"
        >
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label="ファイルを検索"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={files.length > 0 ? `${listId}-opt-${activeIndex}` : undefined}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="ファイル名・パスで検索"
            autoComplete="off"
            spellCheck={false}
            className="w-full rounded-md border border-neutral-700 bg-neutral-900 px-2 py-1.5 text-xs text-neutral-200 outline-none transition-colors duration-150 placeholder:text-neutral-500 focus:border-accent-500 focus:ring-1 focus:ring-accent-500/30"
          />
          <div className="flex items-center justify-between text-[11px] text-neutral-400">
            <span>
              編集するファイルを選択(最大 {FILE_PICKER_MAX} 件)
            </span>
            <span role="status" aria-live="polite">
              {status === "loading"
                ? "読み込み中…"
                : status === "ready"
                ? `${files.length} 件${truncated ? "(上位のみ)" : ""}`
                : ""}
            </span>
          </div>
          {atLimit && (
            <p className="text-[11px] text-amber-300">
              上限の {FILE_PICKER_MAX} ファイルを選択済みです。追加するには外してください。
            </p>
          )}
          {status === "error" ? (
            <p role="alert" className="text-[11px] text-red-400">
              ✗ {error}
            </p>
          ) : (
            <ul
              id={listId}
              role="listbox"
              aria-label="編集できるファイル"
              aria-multiselectable="true"
              className="max-h-44 overflow-y-auto rounded-md border border-neutral-800 bg-neutral-950"
            >
              {status === "ready" && files.length === 0 && (
                <li role="presentation" className="px-2 py-2 text-neutral-400">
                  {query ? "該当するファイルがありません" : "編集できるファイルがありません"}
                </li>
              )}
              {files.map((path, i) => {
                const checked = selected.includes(path);
                const blocked = atLimit && !checked;
                const { base, dir } = splitPath(path);
                return (
                  <li
                    key={path}
                    id={`${listId}-opt-${i}`}
                    role="option"
                    aria-label={path}
                    aria-selected={checked}
                    aria-disabled={blocked || undefined}
                    title={path}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => toggle(path)}
                    className={`flex cursor-pointer items-center gap-2 px-2 py-1 transition-colors duration-150 ${
                      i === activeIndex ? "bg-raised" : "hover:bg-neutral-900"
                    } ${blocked ? "cursor-not-allowed opacity-40" : ""}`}
                  >
                    <span
                      aria-hidden="true"
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border ${
                        checked
                          ? "border-accent-500 bg-accent-600 text-white"
                          : "border-neutral-600"
                      }`}
                    >
                      {checked && (
                        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M2.5 6.25l2.25 2.25L9.5 3.5" />
                        </svg>
                      )}
                    </span>
                    <span className={`truncate font-mono ${checked ? "font-semibold text-accent-300" : "text-neutral-200"}`}>
                      {base}
                    </span>
                    {dir && <span className="truncate font-mono text-[11px] text-neutral-400">{dir}</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {truncated && status === "ready" && (
            <p className="text-[11px] text-neutral-400">
              件数が多いため一部のみ表示しています。検索で絞り込んでください。
            </p>
          )}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={close}
              className="cursor-pointer rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700"
            >
              閉じる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function FileChips({ selected, onChange, disabled, elementSelected, root }: Props) {
  if (!selected.length) return null;
  return (
    <ul aria-label="指定したファイル" className="flex flex-wrap gap-1">
      {selected.map((path) => (
        <li
          key={path}
          className={`flex max-w-full items-center gap-1 rounded-md border border-accent-500/40 bg-accent-950 py-0.5 pl-2 pr-0.5 text-accent-300 ${
            elementSelected ? "opacity-60" : ""
          }`}
        >
          <span className="truncate font-mono" title={path}>
            {path}
          </span>
          <IdeLink compact root={root} file={path} />
          <button
            type="button"
            aria-label={`${path} を指定から外す`}
            disabled={disabled}
            onClick={() => onChange(selected.filter((p) => p !== path))}
            className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-accent-300 focus-visible:outline-accent-400 transition-colors duration-150 hover:bg-accent-600/30 disabled:cursor-default disabled:opacity-50"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </li>
      ))}
    </ul>
  );
}
