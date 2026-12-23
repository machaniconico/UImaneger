import { useLayoutEffect, useRef, useState } from "react";
import type { Command } from "../lib/shortcuts.ts";

interface Props {
  commands: Command[];
  onClose: () => void;
}

export function CommandPalette({ commands, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const words = query.normalize("NFKC").trim().toLowerCase().split(/\s+/);
  const matches = commands.filter(c => {
    const label = c.label.normalize("NFKC").toLowerCase();
    return words.every(w => label.includes(w));
  });

  useLayoutEffect(() => {
    const previous = document.activeElement;
    const node = dialog.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    input.current?.focus();
    return () => {
      node.close?.();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  useLayoutEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [index, query]);

  function execute(command?: Command) {
    if (!command || command.disabled) return;
    onClose();
    command.run();
  }

  return (
    <dialog ref={dialog} aria-label="コマンドパレット"
      className="mx-auto mt-[12dvh] w-[min(32rem,94vw)] rounded-lg border border-neutral-700 bg-surface text-sm text-neutral-200 shadow-xl backdrop:bg-black/60"
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") onClose();
        else if (e.target === input.current && e.key === "Enter") execute(matches[index]);
        else if (matches.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          input.current?.focus();
          setIndex((index + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
        } else return;
        e.preventDefault();
        e.stopPropagation();
      }}>
      <div className="flex items-center gap-2 border-b border-raised p-2">
        <input ref={input} role="combobox" aria-label="コマンドを検索" placeholder="コマンドを検索"
          aria-expanded aria-controls="command-list" aria-autocomplete="list"
          aria-activedescendant={matches[index] ? "command-" + index : undefined}
          className="min-w-0 flex-1 rounded bg-base px-3 py-2"
          value={query} onChange={e => { setQuery(e.target.value); setIndex(0); }} />
        <button className="rounded px-3 py-2 hover:bg-raised" aria-label="閉じる" onClick={onClose}>Esc</button>
      </div>
      <ul role="listbox" aria-label="コマンド" id="command-list" className="max-h-[60dvh] overflow-auto p-2">
        {matches.map((command, i) => (
          <li key={command.label} id={"command-" + i} role="option"
            aria-selected={i === index} aria-disabled={!!command.disabled}
            className="flex min-h-11 cursor-pointer items-center justify-between rounded px-3 hover:bg-raised aria-selected:bg-accent-950 aria-selected:text-accent-300 aria-disabled:cursor-default aria-disabled:opacity-60 lg:min-h-8"
            onClick={() => execute(command)}>
            {command.label}
            {command.key && <kbd className="font-mono uppercase">{command.key}</kbd>}
          </li>
        ))}
      </ul>
      {!matches.length && <p role="status" className="px-5 pb-4 text-neutral-400">該当するコマンドはありません</p>}
    </dialog>
  );
}
