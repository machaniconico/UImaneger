import type { RefObject } from "react";
import { imageFilesFromTransfer, type AttachedImage } from "../../lib/image-attach.ts";
import type { DomDescriptor, EditContextPreview, EditProposal } from "../../lib/types.ts";
import { FileChips } from "../FilePicker.tsx";
import { ImageAttachmentTray } from "./ImageAttachmentTray.tsx";
import { RecipePicker } from "./RecipePicker.tsx";
import { descriptorLabel } from "./TargetCard.tsx";
import type { useChatAttachments } from "./useChatAttachments.ts";

interface Props {
  root: string;
  disabled: boolean;
  hasKey: boolean;
  providerLabel: string;
  onOpenSettings?: () => void;
  proposal: EditProposal | null;
  sameTarget: boolean;
  continueMulti: boolean;
  setContinueMulti: (enabled: boolean) => void;
  attachments: ReturnType<typeof useChatAttachments>;
  streamConnected: boolean;
  referenceId?: string;
  onReference?: (image: AttachedImage | null) => void;
  selected: DomDescriptor | null;
  descriptors: DomDescriptor[];
  selectionModeActive: boolean;
  onRemoveElement?: (index: number) => void;
  onDeselect?: () => void;
  targetFiles: string[];
  setTargetFiles: (files: string[]) => void;
  preview?: EditContextPreview;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  instruction: string;
  setInstruction: (value: string) => void;
  appendInstruction: (value: string) => void;
  canEdit: boolean;
  send: () => Promise<void>;
}

export function ChatComposer({
  root, disabled, hasKey, providerLabel, onOpenSettings, proposal, sameTarget, continueMulti,
  setContinueMulti, attachments, streamConnected, referenceId, onReference, selected,
  descriptors, selectionModeActive, onRemoveElement, onDeselect, targetFiles, setTargetFiles,
  preview, textareaRef, instruction, setInstruction, appendInstruction, canEdit, send,
}: Props) {
  const {
    images, imageError, dragActive, setDragActive, capturing, attachingCount,
    addImageFiles, removeImage, attachStreamFrame,
  } = attachments;

  return (
    <div className="relative border-t border-neutral-800 p-2">
      {!hasKey && (
        <div className="mb-1 text-xs text-red-400">
          <span>{providerLabel} の API キーが未設定です</span>{" "}
          <button type="button" onClick={onOpenSettings} className="rounded px-1 py-1 text-accent-300 underline underline-offset-2">設定を開く</button>
        </div>
      )}
      {proposal?.diff && (
        <div className="mb-1 text-xs text-neutral-400">
          {proposal.files ? <label className="flex min-h-7 items-center gap-2">
            <input type="checkbox" checked={sameTarget && continueMulti} disabled={!sameTarget || disabled}
              className="accent-accent-400 focus-visible:outline-accent-400"
              onChange={e => setContinueMulti(e.target.checked)} />
            同じ対象の提案に追加修正する
          </label> : "続けて指示すると提案を追い込めます（例: もっと大きく）"}
        </div>
      )}
      <div
        onDragEnter={(e) => {
          if (disabled || !e.dataTransfer?.types?.includes("Files")) return;
          e.preventDefault();
          setDragActive(true);
        }}
        onDragOver={(e) => {
          if (disabled || !e.dataTransfer?.types?.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragActive(false);
          }
        }}
        onDrop={(e) => {
          setDragActive(false);
          if (disabled || !e.dataTransfer?.files?.length) return;
          e.preventDefault();
          addImageFiles(Array.from(e.dataTransfer.files));
        }}
        className={`overflow-hidden rounded-lg border bg-neutral-900 transition-colors duration-150 focus-within:border-accent-500 focus-within:ring-2 focus-within:ring-accent-500/30 ${
          dragActive
            ? "border-accent-500 ring-2 ring-accent-500/40"
            : "border-neutral-700"
        }`}
      >
        <ImageAttachmentTray
          images={images}
          disabled={disabled}
          streamConnected={streamConnected}
          capturing={capturing}
          referenceId={referenceId}
          onReference={onReference}
          onRemove={removeImage}
          onAddFiles={addImageFiles}
          onCapture={attachStreamFrame}
        >
          <div className="flex flex-wrap gap-1 px-2 pt-2">
            <RecipePicker key={root} root={root} instruction={instruction} onPick={appendInstruction}
              disabled={disabled} />
            {selected && ["余白を広げる", "文字を大きく", "角を丸く", "コントラスト改善"].map(action =>
              <button key={action} className="uim-chip" disabled={disabled}
                onClick={() => appendInstruction(action)}>{action}</button>)}
          </div>
          <div role="group" aria-label="送信コンテキスト"
            className="flex max-h-32 flex-wrap items-center gap-1 overflow-auto px-2 pt-1 text-[11px] text-neutral-400 [&_button:focus-visible]:outline-accent-400">
            {descriptors.map((d, i) => (
              <button key={i} className="uim-chip max-w-full truncate font-mono" title={descriptorLabel(d)}
                aria-label={`選択要素 ${i + 1} ${d.tag} を解除`}
                disabled={disabled || selectionModeActive || !(onRemoveElement || onDeselect)}
                onClick={() => onRemoveElement ? onRemoveElement(i) : onDeselect?.()}>
                {d.id ? "#" + d.id : d.tag} ×
              </button>
            ))}
            <FileChips selected={targetFiles} onChange={setTargetFiles} root={root} disabled={disabled} />
            {!!preview?.conventions?.length && <span className="[overflow-wrap:anywhere]">規約 {preview.conventions.join(", ")}</span>}
            {!!preview?.attachedTokens?.length && <span className="[overflow-wrap:anywhere]">トークン {preview.attachedTokens.join(", ")}</span>}
            {(preview || images.length > 0) && <span>画像 {images.length} 枚</span>}
          </div>
          <textarea
            ref={textareaRef}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onPaste={(e) => {
              const files = imageFilesFromTransfer(e.clipboardData);
              if (files.length === 0) return;
              // 画像がある貼り付けだけ奪う。テキストの貼り付けは通常どおり
              e.preventDefault();
              if (!disabled) addImageFiles(files);
            }}
            aria-label="編集指示"
            placeholder={
              selected
                ? "例: この見出しを大きく赤くして / 余白を広げて / 角を丸く"
                : targetFiles.length > 0
                ? "指定したファイルへの変更を入力(画像のペーストも可)"
                : "先に要素を選択、またはファイルを指定"
            }
            disabled={!canEdit || disabled}
            rows={3}
            className="w-full resize-none border-0 bg-transparent px-2.5 py-2 text-sm outline-none placeholder:text-neutral-400 disabled:text-neutral-400"
          />
        </ImageAttachmentTray>
        <button
          onClick={() => void send()}
          disabled={
            !canEdit || disabled || !instruction.trim() || attachingCount > 0
          }
          className="w-full border-t border-accent-500/30 bg-accent-600 py-1.5 text-sm font-medium text-white transition-colors duration-150 enabled:hover:bg-accent-500 disabled:cursor-default disabled:border-neutral-800 disabled:bg-neutral-900 disabled:text-neutral-500"
        >
          差分を生成 (⌘/Ctrl+Enter)
        </button>
      </div>
      {imageError && (
        <div role="alert" className="mt-1 text-xs text-red-400">
          ✗ {imageError}
        </div>
      )}
    </div>
  );
}
