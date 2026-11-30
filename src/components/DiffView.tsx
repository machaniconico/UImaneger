import { memo, useEffect, useId, useMemo, useRef, useState } from "react";

interface Props {
  diff: string;
  relFile?: string;
  confidence?: "high" | "medium" | "low";
  busy?: boolean;
  expanded?: boolean;
  onExpand?: () => void;
  onApply: () => void;
  onReject: () => void;
}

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

/** unified diff を色分け表示し、承認/却下する。 */
export const DiffView = memo(function DiffView({
  diff,
  relFile,
  confidence,
  busy,
  expanded,
  onExpand,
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
  const allLines = useMemo(() => splitDiffLines(diff), [diff]);
  const totalLines = allLines.length;
  const hidden = isExpanded ? 0 : Math.max(0, totalLines - DIFF_LINE_LIMIT);
  const lines = hidden > 0 ? allLines.slice(0, DIFF_LINE_LIMIT) : allLines;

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
        <span title={relFile} className="truncate font-mono text-neutral-300">{relFile}</span>
        <div className="flex shrink-0 items-center gap-2">
          {confidence && (
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ring-1 ring-inset ${confColor[confidence]}`}>
              {confLabel[confidence]}
            </span>
          )}
          <button
            type="button"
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

      <pre
        ref={preRef}
        tabIndex={0}
        aria-label="差分プレビュー"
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
      {hidden > 0 && (
        <>
          <button
            type="button"
            onClick={handleExpand}
            className="rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-300 hover:border-neutral-600 hover:bg-neutral-700"
          >
            残り {hidden} 行を表示
          </button>
          <p id={hiddenNoticeId} className="text-[11px] text-amber-300">
            未表示の {hidden} 行を含め、全 {totalLines} 行の差分が適用されます。
          </p>
        </>
      )}

      <div className="flex gap-2">
        <button
          onClick={onApply}
          disabled={busy}
          aria-describedby={hidden > 0 ? hiddenNoticeId : undefined}
          className="flex-1 rounded-md bg-accent-600 py-1.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-accent-500 disabled:opacity-50"
        >
          {hidden > 0
            ? `全 ${totalLines} 行を承認して適用（うち ${hidden} 行は未表示）`
            : "承認して適用"}
        </button>
        <button
          onClick={onReject}
          disabled={busy}
          className="flex-1 rounded-md border border-neutral-600 bg-transparent py-1.5 text-sm text-neutral-300 transition-colors duration-150 hover:border-neutral-500 hover:bg-neutral-800 disabled:opacity-50"
        >
          却下
        </button>
      </div>
    </div>
  );
});
