import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

type Props = {
  diff: string;
  relFile?: string;
  /** 複数ファイル提案。2 件以上ならファイルごとのタブで表示し、承認/却下は全ファイル一括。 */
  files?: Array<{ file: string; diff: string }>;
  confidence?: "high" | "medium" | "low";
  busy?: boolean;
  expanded?: boolean;
  onExpand?: () => void;
} & (
  | { readOnly: true; onApply?: never; onReject?: never }
  | { readOnly?: boolean; onApply: () => void; onReject: () => void }
);

export const DIFF_LINE_LIMIT = 400;

/** unified diff の末尾改行による余分な空要素を除いて行配列へ分割する。 */
export function splitDiffLines(diff: string): string[] {
  const lines = diff.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const confLabel: Record<string, string> = {
  high: "確度: 高",
  medium: "確度: 中",
  low: "確度: 低",
};
const confColor: Record<string, string> = {
  high: "bg-green-500/10 text-green-400 ring-green-500/20",
  medium: "bg-amber-500/10 text-amber-400 ring-amber-500/20",
  low: "bg-red-500/10 text-red-400 ring-red-500/20",
};

/** unified diff の追加・削除行数(ヘッダ行の +++ / --- は除く)。 */
function countChanges(lines: string[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const ln of lines) {
    if (ln.startsWith("+") && !ln.startsWith("+++")) added++;
    else if (ln.startsWith("-") && !ln.startsWith("---")) removed++;
  }
  return { added, removed };
}

function fileBaseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** unified diff を色分け表示し、承認/却下する。複数ファイルはタブで切り替える。 */
export const DiffView = memo(function DiffView({
  diff,
  relFile,
  files,
  confidence,
  busy,
  expanded,
  onExpand,
  readOnly = false,
  onApply,
  onReject,
}: Props) {
  const [copied, setCopied] = useState(false);
  const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const firstRevealedLineRef = useRef<HTMLDivElement>(null);
  const [localExpanded, setLocalExpanded] = useState(false);
  const isExpanded = expanded ?? localExpanded;
  const prevExpandedRef = useRef(isExpanded);
  const hiddenNoticeId = useId();
  const tabsId = useId();
  const [activeIndex, setActiveIndex] = useState(0);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isMulti = Boolean(files && files.length > 1);
  // 単一ファイルは従来どおり diff 全体を 1 セクションとして扱う
  const sections = useMemo(
    () =>
      isMulti
        ? files!.map((f) => ({ name: f.file, lines: splitDiffLines(f.diff) }))
        : [{ name: relFile ?? "", lines: splitDiffLines(diff) }],
    [isMulti, files, relFile, diff]
  );
  const active = Math.min(activeIndex, sections.length - 1);
  const allLines = sections[active].lines;
  const totalLines = sections.reduce((sum, section) => sum + section.lines.length, 0);
  // 未表示の行は全ファイル分を数える(承認は全ファイルに効くため)
  const hidden = isExpanded
    ? 0
    : sections.reduce(
        (sum, section) => sum + Math.max(0, section.lines.length - DIFF_LINE_LIMIT),
        0
      );
  const lines =
    !isExpanded && allLines.length > DIFF_LINE_LIMIT
      ? allLines.slice(0, DIFF_LINE_LIMIT)
      : allLines;
  const hasHiddenInActive = lines.length < allLines.length;

  useEffect(() => {
    setActiveIndex(0);
  }, [files]);

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = sections.length - 1;
    let next = -1;
    if (event.key === "ArrowRight") next = index === last ? 0 : index + 1;
    else if (event.key === "ArrowLeft") next = index === 0 ? last : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    if (next < 0) return;
    event.preventDefault();
    setActiveIndex(next);
    tabRefs.current[next]?.focus();
  }

  function handleExpand() {
    setLocalExpanded(true);
    onExpand?.();
  }

  useEffect(() => {
    if (isExpanded && !prevExpandedRef.current) {
      preRef.current?.focus();
      firstRevealedLineRef.current?.scrollIntoView?.({ block: "nearest" });
    }
    prevExpandedRef.current = isExpanded;
  }, [isExpanded]);

  useEffect(() => {
    return () => {
      if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
    };
  }, []);

  function copyDiff() {
    const writeText =
      typeof navigator !== "undefined" ? navigator.clipboard?.writeText : null;
    if (!writeText) return;
    writeText
      .call(navigator.clipboard, diff)
      .then(() => {
        setCopied(true);
        if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
        copiedTimeoutRef.current = setTimeout(() => {
          setCopied(false);
          copiedTimeoutRef.current = null;
        }, 1500);
      })
      .catch(() => {});
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-neutral-700 bg-neutral-900 p-2.5 shadow-sm">
      <div className="flex items-center justify-between text-xs">
        <span
          title={isMulti ? sections.map((section) => section.name).join("\n") : relFile}
          className="truncate font-mono text-neutral-300"
        >
          {isMulti ? `${sections.length} ファイルの変更` : relFile}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          {confidence && (
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ring-1 ring-inset ${confColor[confidence]}`}>
              {confLabel[confidence]}
            </span>
          )}
          <button
            type="button"
            disabled={readOnly && busy}
            onClick={copyDiff}
            className="rounded-md border border-neutral-700 bg-neutral-800 px-2 py-0.5 text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700"
          >
            {copied ? "コピー済" : "コピー"}
          </button>
          <span aria-live="polite" className="sr-only">
            {copied ? "コピーしました" : ""}
          </span>
        </div>
      </div>

      {isMulti && (
        <div
          role="tablist"
          aria-label="変更ファイル"
          className="-mb-1 flex gap-1 overflow-x-auto pb-1"
        >
          {sections.map((section, i) => {
            const { added, removed } = countChanges(section.lines);
            const selected = i === active;
            return (
              <button
                key={section.name}
                ref={(el) => {
                  tabRefs.current[i] = el;
                }}
                type="button"
                role="tab"
                id={`${tabsId}-tab-${i}`}
                aria-selected={selected}
                aria-controls={`${tabsId}-panel`}
                tabIndex={selected ? 0 : -1}
                title={section.name}
                onClick={() => setActiveIndex(i)}
                onKeyDown={(event) => onTabKeyDown(event, i)}
                className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors duration-150 ${
                  selected
                    ? "border-accent-500 bg-accent-950 font-semibold text-accent-300"
                    : "border-neutral-700 bg-neutral-800 text-neutral-300 hover:border-neutral-600 hover:bg-neutral-700"
                }`}
              >
                <span className="max-w-32 truncate font-mono">{fileBaseName(section.name)}</span>
                <span className="font-mono text-[10px] tabular-nums">
                  <span className="text-green-400">+{added}</span>{" "}
                  <span className="text-red-400">-{removed}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      {isMulti && (
        <div className="truncate font-mono text-[11px] text-neutral-500" title={sections[active].name}>
          {sections[active].name}
        </div>
      )}

      <pre
        ref={preRef}
        tabIndex={0}
        {...(isMulti
          ? {
              id: `${tabsId}-panel`,
              role: "tabpanel",
              "aria-labelledby": `${tabsId}-tab-${active}`,
            }
          : {})}
        aria-label={isMulti ? `差分プレビュー: ${sections[active].name}` : "差分プレビュー"}
        className="max-h-72 overflow-auto rounded-md border border-neutral-800 bg-neutral-950 p-1.5 text-[11px] leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500"
      >
        {lines.map((ln, i) => {
          let cls = "text-neutral-400";
          if (ln.startsWith("+") && !ln.startsWith("+++"))
            cls = "bg-green-950 text-green-300";
          else if (ln.startsWith("-") && !ln.startsWith("---"))
            cls = "bg-red-950 text-red-300";
          else if (ln.startsWith("@@")) cls = "text-cyan-400";
          else if (ln.startsWith("+++") || ln.startsWith("---"))
            cls = "text-neutral-500";
          return (
            <div
              key={i}
              ref={i === DIFF_LINE_LIMIT ? firstRevealedLineRef : undefined}
              className={`${cls} rounded-sm px-1 transition-colors duration-150 hover:bg-neutral-800/80`}
            >
              {ln || " "}
            </div>
          );
        })}
      </pre>
      {isMulti && !hasHiddenInActive && hidden > 0 && (
        <p className="text-[11px] text-amber-300">
          他のファイルに未表示の差分があります。
        </p>
      )}
      {hidden > 0 && (
        <>
          <button
            type="button"
            disabled={readOnly && busy}
            onClick={handleExpand}
            className="rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-300 hover:border-neutral-600 hover:bg-neutral-700"
          >
            残り {hidden} 行を表示
          </button>
          {!readOnly && <p id={hiddenNoticeId} className="text-[11px] text-amber-300">
            未表示の {hidden} 行を含め、全 {totalLines} 行の差分が適用されます。
          </p>}
        </>
      )}

      {!readOnly && <div className="flex gap-2">
        <button
          onClick={onApply}
          disabled={busy}
          aria-describedby={hidden > 0 ? hiddenNoticeId : undefined}
          className="flex-1 rounded-md bg-accent-600 py-1.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-accent-500 disabled:opacity-50"
        >
          {hidden > 0
            ? `全 ${totalLines} 行を承認して適用（うち ${hidden} 行は未表示）`
            : isMulti
            ? `全 ${sections.length} ファイルを承認して適用`
            : "承認して適用"}
        </button>
        <button
          onClick={onReject}
          disabled={busy}
          className="flex-1 rounded-md border border-neutral-600 bg-transparent py-1.5 text-sm text-neutral-300 transition-colors duration-150 hover:border-neutral-500 hover:bg-neutral-800 disabled:opacity-50"
        >
          {isMulti ? "すべて却下" : "却下"}
        </button>
      </div>}
    </div>
  );
});
