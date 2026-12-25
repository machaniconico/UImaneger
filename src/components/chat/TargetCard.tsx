import type { DomDescriptor } from "../../lib/types.ts";
import { toRelativePath } from "../Candidates.tsx";
import { IdeLink } from "../IdeLink.tsx";

export function descriptorLabel(d: DomDescriptor) {
  return `<${d.tag}${d.id ? ` #${d.id}` : ""}>${
    d.textSnippet ? ` "${d.textSnippet}"` : ""
  }`;
}

interface Props {
  selected: DomDescriptor | null;
  selectedFrom?: "before" | "after" | null;
  descriptorCount: number;
  root: string;
  projectBusy: boolean;
  selectionModeActive: boolean;
  onSelectPath?: (path: string) => void;
  onAddElement?: () => void;
}

export function TargetCard({
  selected,
  selectedFrom,
  descriptorCount,
  root,
  projectBusy,
  selectionModeActive,
  onSelectPath,
  onAddElement,
}: Props) {
  const source = selected?.source;

  return (
    <div className="border-b border-neutral-800 px-3 py-2 text-xs">
      {selected ? (
        <div className="space-y-1.5 rounded-lg border border-neutral-800 bg-neutral-900 p-2.5 shadow-sm">
          {!!selected.ancestors?.length && (
            <nav aria-label="選択要素の階層" className="flex flex-wrap items-center gap-1 font-mono">
              {[...selected.ancestors].reverse().map((a, i) => (
                <span key={i} className="flex min-w-0 items-center gap-1">
                  <button className="uim-chip truncate" title={a.domPath}
                    disabled={!onSelectPath || projectBusy || selectionModeActive}
                    onClick={() => onSelectPath?.(a.domPath)}>
                    {a.componentName || a.tag}{a.id && "#" + a.id}
                  </button>
                  <span aria-hidden="true">›</span>
                </span>
              ))}
              <span aria-current="true" className="truncate text-accent-300">{selected.tag}</span>
            </nav>
          )}
          <div className="flex items-center justify-between gap-2">
            <div className="truncate font-mono text-accent-300" title={descriptorLabel(selected)}>
              &lt;{selected.tag}
              {selected.id ? ` #${selected.id}` : ""}&gt;
            </div>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                source?.approximate
                  ? "bg-amber-500/10 text-amber-300 ring-1 ring-inset ring-amber-500/20"
                  : source
                    ? "bg-green-500/10 text-green-400 ring-1 ring-inset ring-green-500/20"
                    : "bg-cyan-500/10 text-cyan-400 ring-1 ring-inset ring-cyan-500/20"
              }`}
            >
              {source?.approximate ? "ソース候補（概算）" : source ? "ソース特定済み" : "推定候補"}
            </span>
          </div>
          {selectedFrom && (
            <div className="text-[11px] font-medium text-accent-300">
              {selectedFrom === "after" ? "変更後" : "編集前"}のプレビューから選択
            </div>
          )}
          {selected.textSnippet && (
            <div className="truncate text-neutral-300" title={selected.textSnippet}>
              “{selected.textSnippet}”
            </div>
          )}
          {selected.classes.length > 0 && (
            <div className="truncate text-neutral-300" title={`.${selected.classes.join(" .")}`}>
              .{selected.classes.join(" .")}
            </div>
          )}
          <div className="text-[11px] text-neutral-300">
            {source
              ? `${source.fileName.split(/[\\/]/).at(-1)}${source.approximate ? "（概算）" : `:${source.lineNumber}`}`
              : "要素の特徴からソースを検索します"}
          </div>
          {selected.styles && <div className="flex flex-wrap gap-1 font-mono [overflow-wrap:anywhere]">
            {(["fontSize", "color", "backgroundColor", "padding", "borderRadius", "gap"] as const).map(key =>
              selected.styles?.[key] && <span key={key} className="rounded bg-raised px-1.5 py-1">
                <span className="text-neutral-400">{key}</span> {selected.styles[key]}
              </span>)}
            {selected.styles.contrastPassAA === false &&
              <strong className="rounded bg-amber-950 px-2 py-1 text-warning">
                AA 未達 {selected.styles.contrastRatio != null && selected.styles.contrastRatio + ":1"}
              </strong>}
          </div>}
          <div className="flex flex-wrap items-center gap-1">
            {source && <IdeLink root={root} file={toRelativePath(source.fileName, root)}
              line={source.approximate ? undefined : source.lineNumber} />}
            {onAddElement && <button className="uim-chip" onClick={onAddElement}
              disabled={descriptorCount >= 5 || projectBusy || selectionModeActive}>＋要素を追加</button>}
            {onAddElement && <span className="tabular-nums text-neutral-400">{descriptorCount}/5</span>}
          </div>
        </div>
      ) : (
        <div className="text-neutral-400">
          「要素を選択」で対象をクリックするか、下でファイルを直接指定してください
        </div>
      )}
    </div>
  );
}
