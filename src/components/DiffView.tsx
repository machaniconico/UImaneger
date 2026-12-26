import { IdeLink } from "./IdeLink.tsx";
import type { EditSelection } from "../lib/api.ts";
import { diffRows, hunkHeader } from "../lib/diff-rows.ts";
import { estimateUsageCostUsd, formatTokenCount, formatUsdCost } from "../lib/llm-cost.ts";
import type { EditProposal } from "../lib/types.ts";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

type Props = Pick<EditProposal, "validation" | "usage" | "evidence"> & {
  partial?: boolean;
  selections?: EditSelection[];
  onSelections?: (next: EditSelection[] | undefined) => void;
  onDerive?: (next: EditSelection[]) => void;
  diff: string;
  relFile?: string;
  projectRoot?: string;
  /** 複数ファイル提案。2 件以上ならファイルごとのタブで表示し、承認/却下は全ファイル一括。 */
  files?: Array<{ file: string; diff: string }>;
  confidence?: "high" | "medium" | "low";
  busy?: boolean;
  expanded?: boolean;
  onPreview?: () => void;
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

const evidenceLabel = {
  "framework-source": "ソース位置",
  "tag-match": "タグ一致",
  "text-match": "テキスト一致",
  "attribute-match": "属性一致",
  "component-match": "コンポーネント一致",
  "llm-selection": "モデルの選択",
  "source-mismatch": "ソース不一致",
};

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
  partial,
  selections,
  onSelections,
  onDerive,
  relFile,
  projectRoot,
  files,
  confidence,
  validation,
  usage,
  evidence,
  busy,
  expanded,
  onExpand,
  readOnly = false,
  onPreview,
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
  const [local, setLocal] = useState<EditSelection[]>();
  const choices = onSelections ? selections : local;
  const indices = useMemo(() => sections.map(({ lines }) =>
    lines.filter(line => hunkHeader.test(line)).map((_, index) => index)), [sections]);
  const included = (i: number) => choices?.[i]?.include !== false;
  const checked = (i: number) => included(i) ? choices?.[i]?.hunkIndices ?? indices[i] : [];
  const mixed = (i: number) => included(i) && checked(i).length < indices[i].length;
  function toggle(i: number, hunk?: number) {
    const next = sections.map(({ name: file }, index): EditSelection => {
      if (index !== i) return choices?.[index] ?? { file };
      if (hunk == null) return { file, include: !included(i) || mixed(i) };
      const current = new Set(checked(i));
      if (current.has(hunk)) current.delete(hunk);
      else current.add(hunk);
      if (current.size === 0) return { file, include: false };
      if (current.size === indices[i].length) return { file };
      return { file, hunkIndices: indices[i].filter(n => current.has(n)) };
    });
    (onSelections ?? setLocal)(next.some(s => s.include === false || s.hunkIndices) ? next : undefined);
  }
  const active = Math.min(activeIndex, sections.length - 1);
  const allLines = sections[active].lines;
  const activeHunks = new Set(checked(active));
  const totalLines = sections.reduce((sum, section) => sum + section.lines.length, 0);
  // 未表示の行は全ファイル分を数える(承認は全ファイルに効くため)
  const hidden = isExpanded
    ? 0
    : sections.reduce(
        (sum, section) => sum + Math.max(0, section.lines.length - DIFF_LINE_LIMIT),
        0
      );
  const rows = useMemo(() => diffRows(isExpanded ? allLines : allLines.slice(0, DIFF_LINE_LIMIT)),
    [isExpanded, allLines]);
  const hasHiddenInActive = rows.length < allLines.length;

  useEffect(() => {
    setActiveIndex(0);
    setLocal(undefined);
  }, [files, relFile, diff]);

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

  const cost = usage ? estimateUsageCostUsd(usage) : null;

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
          <IdeLink root={projectRoot} file={sections[active].name} />
          {confidence && (
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${confColor[confidence]}`}>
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

      {partial && <span className="self-start rounded bg-accent-950 px-2 py-1 text-xs text-accent-300">部分適用</span>}
      {validation && (
        <div role={validation.blocking ? "alert" : undefined}
          className={`rounded px-2 py-1 text-xs leading-relaxed [overflow-wrap:anywhere] ${
            validation.blocking ? "border border-danger bg-red-950 text-danger"
            : validation.issues.length || !validation.ok ? "bg-amber-950 text-warning" : "bg-green-950 text-success"
          }`}>
          <strong>{validation.blocking ? "事前検証エラー・適用不可"
            : validation.issues.length || !validation.ok ? "事前検証・要確認" : "事前検証済み"}</strong>
          {validation.issues.map((issue, i) => (
            <p key={i}>{issue.severity === "error" ? "エラー" : "警告"}　{issue.file}
              {issue.line != null && `:${issue.line}`} {issue.message}</p>
          ))}
        </div>
      )}
      {!!evidence?.length && (
        <ul aria-label="解決根拠" className="flex flex-wrap gap-1 text-xs">
          {evidence.map(({ kind, detail }, i) => (
            <li key={i} className={`rounded bg-raised px-2 py-1 [overflow-wrap:anywhere] ${kind === "source-mismatch" ? "text-warning" : "text-info"}`}>
              {evidenceLabel[kind]}　<span>{detail}</span>
            </li>
          ))}
        </ul>
      )}
      {usage && (
        <div className="flex flex-wrap gap-x-3 text-xs tabular-nums text-neutral-400">
          {usage.inputTokens != null && <span>入力 {formatTokenCount(usage.inputTokens)} トークン</span>}
          {usage.outputTokens != null && <span>出力 {formatTokenCount(usage.outputTokens)} トークン</span>}
          <span>所要時間 {Number((usage.durationMs / 1000).toFixed(2))} 秒</span>
          {cost !== null && <span title={`${usage.model} の参考見積もり`}>推定 {formatUsdCost(cost)}</span>}
        </div>
      )}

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
              <div key={section.name} className="flex shrink-0 items-center">
                {!readOnly && <label className="flex min-h-8 min-w-7 cursor-pointer justify-center">
                  <input type="checkbox" aria-label={section.name + " を含める"} disabled={busy}
                    className="w-4 accent-accent-400" checked={included(i) && !mixed(i)}
                    ref={node => { if (node) node.indeterminate = mixed(i); }}
                    onChange={() => toggle(i)} />
                </label>}
                <button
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
                  <span className="font-mono text-[11px] tabular-nums">
                    <span className="text-green-400">+{added}</span>{" "}
                    <span className="text-red-400">-{removed}</span>
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      {isMulti && (
        <div className="truncate font-mono text-[11px] text-neutral-400" title={sections[active].name}>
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
        {rows.map(({ text: ln, old, next, parts, hunk }, i) => {
          let cls = "text-neutral-400";
          if (next != null && old == null)
            cls = "bg-green-950 text-green-300";
          else if (old != null && next == null)
            cls = "bg-red-950 text-red-300";
          else if (ln.startsWith("@@")) cls = "text-info";
          else if (ln.startsWith("+++") || ln.startsWith("---"))
            cls = "text-neutral-400";
          return (
            <div
              key={i}
              ref={i === DIFF_LINE_LIMIT ? firstRevealedLineRef : undefined}
              className={`${cls} w-max min-w-full scroll-mb-16 rounded-sm px-1 transition-colors duration-150 hover:bg-neutral-800/80`}
            >
              {!readOnly && hunk != null && (
                <input type="checkbox" aria-label={`ハンク ${hunk + 1} を含める`}
                  className="mr-2 h-7 w-4 scroll-mb-16 align-middle accent-accent-400" disabled={busy}
                  checked={activeHunks.has(hunk)} onChange={() => toggle(active, hunk)} />
              )}
              <span className="diff-gutter" data-old={old ?? ""} data-new={next ?? ""}
                aria-hidden="true" />
              {(old != null || next != null) && (
                <span className="sr-only select-none">
                  {[old != null && `旧 ${old} 行`, next != null && `新 ${next} 行`].filter(Boolean).join("、")}：
                </span>
              )}
              <span className="diff-code">
                {parts ? <>{ln[0]}{parts.map((part, j) => part.changed
                  ? <mark key={j} className={old == null ? "bg-emerald-500/30 text-emerald-100" : "bg-red-500/30 text-red-100"}>{part.text}</mark>
                  : part.text)}</> : ln || " "}
              </span>
            </div>
          );
        })}
      </pre>
      {isMulti && !hasHiddenInActive && hidden > 0 && (
        <p className="text-[11px] text-warning">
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
          {!readOnly && !choices && <p id={hiddenNoticeId} className="text-[11px] text-warning">
            未表示の {hidden} 行を含め、全 {totalLines} 行の差分が適用されます。
          </p>}
        </>
      )}

      {!readOnly && choices && !choices.some(s => s.include !== false) &&
        <p role="status" className="text-xs text-warning">変更を1つ以上選択してください。</p>}
      {!readOnly && <div className="sticky -bottom-2 z-10 -mx-2.5 -mb-2.5 flex flex-wrap gap-2 rounded-b-lg border-t border-neutral-700 bg-neutral-900 px-2.5 py-2">
        {choices ? (
          <button type="button" disabled={busy || !onDerive || !choices.some(s => s.include !== false)}
            onClick={() => onDerive?.(choices)}
            className="flex-1 rounded-md bg-accent-600 px-2 py-1.5 text-sm text-white hover:bg-accent-500 disabled:opacity-50">
            選択部分で派生提案を作成
          </button>
        ) : <button
          onClick={onApply}
          disabled={busy || validation?.blocking}
          aria-describedby={hidden > 0 ? hiddenNoticeId : undefined}
          className="flex-1 rounded-md bg-accent-600 py-1.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-accent-500 disabled:opacity-50"
        >
          {hidden > 0
            ? `${isMulti ? sections.length + " ファイル・" : ""}全 ${totalLines} 行を承認して適用（うち ${hidden} 行は未表示）`
            : isMulti
            ? `全 ${sections.length} ファイルを承認して適用`
            : "承認して適用"}
        </button>}
        {onPreview && <button type="button" disabled={busy}
          onClick={event => { event.currentTarget.focus(); onPreview(); }}
          className="rounded-md border border-neutral-600 px-2 py-1.5 text-xs text-neutral-200 hover:bg-neutral-800 disabled:opacity-50">
          承認前プレビュー
        </button>}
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
