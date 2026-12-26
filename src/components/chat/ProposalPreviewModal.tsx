import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";

type Props = { proposalId: string; expectedRoot: string; onClose: () => void };

export function ProposalPreviewModal({ proposalId, expectedRoot, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const startedProposal = useRef<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [iframeLoaded, setIframeLoaded] = useState(false);

  useLayoutEffect(() => {
    const previous = document.activeElement;
    const node = dialog.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    node.querySelector("button")?.focus();
    return () => {
      node.close?.();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  useLayoutEffect(() => {
    setIframeLoaded(false);
  }, [url, attempt]);

  useEffect(() => {
    return () => {
      const id = startedProposal.current;
      if (id === undefined) return;
      startedProposal.current = undefined;
      void api.stopProposalPreview(id).catch(() => {});
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    setUrl("");
    setError("");
    // StrictMode の初回マウント検査ではサーバーを二重起動しない。
    queueMicrotask(async () => {
      if (disposed) return;
      startedProposal.current = proposalId;
      try {
        const result = await api.startProposalPreview(proposalId, expectedRoot);
        if (!disposed) setUrl(result.previewUrl);
      } catch (err) {
        if (!disposed) setError(err instanceof Error && err.message || "プレビューを起動できませんでした。");
      }
    });
    return () => {
      disposed = true;
    };
  }, [proposalId, expectedRoot, attempt]);

  return (
    <dialog ref={dialog} aria-label="承認前ライブプレビュー"
      className="m-auto h-[90dvh] w-[94vw] rounded-lg border border-neutral-700 bg-surface text-sm text-neutral-200 shadow-xl backdrop:bg-black/75 backdrop:backdrop-blur-[1px]"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229) onClose();
      }}>
      <div className="flex h-full flex-col">
        <header className="flex items-center justify-between gap-3 border-b border-neutral-700 px-4 py-2">
          <div className="min-w-0 leading-relaxed">
            <h2 className="font-semibold text-warning">承認前ライブプレビュー（PoC）— 実ファイルには書き込みません</h2>
            <p className="text-xs text-neutral-400">提案は一時複製にのみ反映します。開発サーバーはローカルで同じユーザー権限で動作します。</p>
          </div>
          <button type="button" className="shrink-0 rounded-md border border-neutral-600 px-3 py-2 hover:border-neutral-400 hover:bg-raised" onClick={onClose}>閉じる</button>
        </header>
        {error ? <div role="alert" className="m-auto space-y-4 p-6 text-center">
          <p>{error}</p>
          <button type="button" className="rounded bg-neutral-800 px-4 py-2 hover:bg-neutral-700"
            onClick={() => { setError(""); setAttempt(n => n + 1); }}>再試行</button>
        </div> : (
          <div className="relative flex min-h-0 flex-1">
            {url && (
              <iframe className={`w-full bg-white${iframeLoaded ? "" : " invisible"}`}
                src={url} title="承認前ライブプレビュー" onLoad={() => setIframeLoaded(true)} />
            )}
            {!iframeLoaded && (
              <div role="status" className="absolute inset-0 grid place-items-center bg-surface px-4 text-center text-accent-300">
                {url ? "プレビューを読み込んでいます…" : "プレビューを起動しています…"}
              </div>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
