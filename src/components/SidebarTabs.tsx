import { sidebarTabs, type SidebarTab } from "../lib/shortcuts.ts";

interface Props {
  active: SidebarTab;
  onChange: (tab: SidebarTab) => void;
  count: number;
  openPalette: () => void;
}

export function SidebarTabs({ active, onChange, count, openPalette }: Props) {
  return (
    <div className="flex shrink-0 items-center border-b border-raised px-2 text-xs">
      <div role="tablist" aria-label="サイドバー" className="flex flex-1">
        {sidebarTabs.map((tab, i) => (
          <button key={tab} role="tab" id={"tab-" + tab} aria-controls={"panel-" + tab}
            aria-selected={tab === active} tabIndex={tab === active ? 0 : -1}
            className="min-h-11 flex-1 border-b-2 border-transparent text-neutral-400 hover:bg-raised hover:text-white aria-selected:border-accent-500 aria-selected:text-accent-300 lg:min-h-8"
            onClick={() => onChange(tab)}
            onKeyDown={e => {
              const n = sidebarTabs.length;
              const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1
                : e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i + n - 1) % n : -1;
              if (next < 0) return;
              e.preventDefault();
              onChange(sidebarTabs[next]);
              document.getElementById("tab-" + sidebarTabs[next])?.focus();
            }}>
            {tab}
            {tab === "Git" && <span className="ml-1 rounded bg-raised px-1.5 font-mono text-neutral-200">{count}</span>}
          </button>
        ))}
      </div>
      <span aria-hidden="true" className="ml-2 h-4 w-px bg-neutral-700" />
      <button aria-label="コマンドパレットを開く" aria-haspopup="dialog" aria-keyshortcuts="Meta+k Control+k"
        title="コマンドパレット (⌘/Ctrl+K)" onClick={openPalette}
        className="group ml-1 min-h-11 rounded px-1.5 text-neutral-400 hover:text-white lg:min-h-7">
        <kbd className="whitespace-nowrap rounded border border-b-2 border-neutral-700 bg-neutral-900 px-1.5 py-0.5 font-mono text-[10px] group-hover:border-neutral-500">⌘/Ctrl K</kbd>
      </button>
    </div>
  );
}
