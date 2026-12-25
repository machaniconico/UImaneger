import type { ReactNode, Ref } from "react";
import { recoveryHints, type Recovery } from "../../lib/edit-recovery.ts";
import type { DomDescriptor, EditProposal } from "../../lib/types.ts";
import { descriptorLabel } from "./TargetCard.tsx";

export interface Msg {
  role: "user" | "system";
  text: string;
  ok?: boolean;
}

export interface Generation {
  stage: "resolving" | "generating";
  file?: string;
  chars?: number;
  tail?: string;
}

interface Props {
  logRef: Ref<HTMLDivElement>;
  msgs: Msg[];
  generation: Generation | null;
  busy: boolean;
  onCancel?: () => void;
  proposal: EditProposal | null;
  showSummary: boolean;
  editTargets: DomDescriptor[];
  editFiles: string[];
  descriptorMismatch: boolean;
  recovery?: Recovery;
  sameTarget: boolean;
  hasDraft: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onEditInstruction: () => void;
  onShowGit?: () => void;
  children: ReactNode;
}

export function EditMessageLog({
  logRef,
  msgs,
  generation,
  busy,
  onCancel,
  proposal,
  showSummary,
  editTargets,
  editFiles,
  descriptorMismatch,
  recovery,
  sameTarget,
  hasDraft,
  retryDisabled,
  onRetry,
  onEditInstruction,
  onShowGit,
  children,
}: Props) {
  const sent = proposal?.sentContext;
  const canRetry = recovery === "STALE_PROPOSAL" || recovery === "PROPOSAL_EXPIRED" || recovery === "RATE_LIMITED";

  return (
    <div
      ref={logRef}
      className="min-h-28 h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2 text-sm"
    >
      <div
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        className="space-y-2"
      >
        {msgs.map((m, i) => (
          <div
            key={i}
            className={`break-words [overflow-wrap:anywhere] ${
              m.role === "user"
                ? "ml-8 rounded-lg rounded-br-sm bg-neutral-800 px-2.5 py-1.5 text-neutral-200"
                : m.ok === true
                ? "mr-8 rounded-lg rounded-bl-sm bg-green-500/10 px-2.5 py-1.5 text-green-400"
                : m.ok === false
                ? "mr-8 rounded-lg rounded-bl-sm bg-red-500/10 px-2.5 py-1.5 text-red-400"
                : "mr-8 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-1.5 text-neutral-400"
            }`}
          >
            {m.text}
          </div>
        ))}
      </div>
      {generation ? (
        <div
          role="status"
          className="mr-8 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-2 text-neutral-400"
        >
          <div>
            {generation.stage === "resolving"
              ? "解決中…"
              : `生成中: ${generation.file ?? ""}${
                  generation.chars != null
                    ? ` (${generation.chars}文字)`
                    : ""
                }`}
          </div>
          <div className="h-4 truncate font-mono text-xs text-neutral-600">
            {generation.tail ?? ""}
          </div>
        </div>
      ) : busy ? (
        <div
          role="status"
          className="mr-8 flex items-center gap-1 rounded-lg rounded-bl-sm bg-neutral-900 px-2.5 py-2 text-neutral-400"
        >
          <span className="sr-only">処理中…</span>
          {[0, 1, 2].map((index) => (
            <span
              key={index}
              className="h-1.5 w-1.5 animate-bounce rounded-full bg-neutral-500 motion-reduce:animate-none"
              style={{ animationDelay: `${index * 120}ms` }}
            />
          ))}
        </div>
      ) : null}
      {onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className="cursor-pointer rounded-md border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700"
        >
          中止
        </button>
      )}

      {showSummary && (
        <div className="rounded-lg border border-neutral-800 bg-neutral-900 px-2.5 py-2 text-xs text-neutral-400">
          {proposal?.summary && <p className="mb-1 font-medium text-neutral-200 [overflow-wrap:anywhere]">{proposal.summary}</p>}
          <div className="break-words [overflow-wrap:anywhere]">
            提案対象:{" "}
            {[...editTargets.map(descriptorLabel), ...editFiles].join(", ")}
          </div>
          {sent && <div role="group" aria-label="送信済みコンテキスト" className="mt-1 flex flex-wrap gap-1 text-[11px] text-neutral-300 [&_span]:rounded [&_span]:bg-raised [&_span]:px-1.5 [&_span]:py-0.5 [overflow-wrap:anywhere]">
            <span title={sent.targetFiles.join("\n")}>対象 {sent.targetFiles.length} 件</span>
            {!!sent.conventions.length && <span>規約 {sent.conventions.join(", ")}</span>}
            {!!sent.attachedTokens.length && <span>トークン {sent.attachedTokens.join(", ")}</span>}
            {sent.patchMode != null && <span>{sent.patchMode ? "パッチ" : "全文"}</span>}
          </div>}
          {descriptorMismatch && (
            <div className="mt-1 text-amber-300">
              この差分は別の選択要素のものです
            </div>
          )}
        </div>
      )}

      {children}

      {recovery && (
        <div role="alert" className="space-y-2 rounded border border-warning/40 bg-surface p-2 text-xs leading-relaxed text-warning">
          <p>{recoveryHints[recovery]}</p>
          {canRetry && (
            <>
              {!sameTarget && <p>元の編集対象を選び直してください。</p>}
              {hasDraft && <p>新しい下書きや添付があるため、内容を確認してから送信してください。</p>}
              <button disabled={!sameTarget || hasDraft || retryDisabled}
                className="rounded bg-accent-600 px-3 py-2 text-white hover:bg-accent-500 disabled:opacity-50"
                onClick={onRetry}>
                {recovery === "STALE_PROPOSAL" ? "最新の内容から再提案"
                  : recovery === "PROPOSAL_EXPIRED" ? "指示を復元して再生成" : "再試行"}
              </button>
            </>
          )}
          {recovery === "OUTPUT_TRUNCATED" && <button className="underline" onClick={onEditInstruction}>指示を修正</button>}
          {recovery === "ROLLBACK_INCOMPLETE" && onShowGit && <button className="underline" onClick={onShowGit}>Git で確認</button>}
        </div>
      )}
    </div>
  );
}
