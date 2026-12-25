import { useRef, type ReactNode } from "react";
import {
  IMAGE_ACCEPT,
  IMAGE_MAX_COUNT,
  imageDataUrl,
  type AttachedImage,
} from "../../lib/image-attach.ts";

interface Props {
  images: AttachedImage[];
  disabled: boolean;
  streamConnected: boolean;
  capturing: boolean;
  referenceId?: string;
  onReference?: (image: AttachedImage | null) => void;
  onRemove: (id: string) => void;
  onAddFiles: (files: File[]) => void;
  onCapture: () => Promise<void>;
  children: ReactNode;
}

export function ImageAttachmentTray({
  images,
  disabled,
  streamConnected,
  capturing,
  referenceId,
  onReference,
  onRemove,
  onAddFiles,
  onCapture,
  children,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  return (
    <>
      {images.length > 0 && (
        <ul aria-label="添付画像" className="flex flex-wrap gap-2 px-2.5 pt-2.5">
          {images.map((image, i) => (
            <li key={image.id} className="relative">
              <img
                src={imageDataUrl(image)}
                alt={`添付画像 ${i + 1}: ${image.name}`}
                title={`${image.name}(${Math.max(1, Math.round(image.bytes / 1024))} KB)`}
                className="h-14 w-14 rounded-md border border-neutral-700 bg-neutral-950 object-cover"
              />
              <button
                type="button"
                aria-label={`添付画像 ${i + 1}(${image.name})を削除`}
                disabled={disabled}
                onClick={() => onRemove(image.id)}
                className="absolute -right-1.5 -top-1.5 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full border border-neutral-600 bg-raised text-neutral-200 shadow-sm transition-colors duration-150 hover:bg-neutral-600 disabled:cursor-default disabled:opacity-50"
              >
                <svg aria-hidden="true" viewBox="0 0 16 16" className="h-2.5 w-2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
              {onReference && !streamConnected &&
                <button className="uim-chip mt-1" aria-pressed={referenceId === image.id}
                  onClick={() => onReference(referenceId === image.id ? null : image)}>
                  プレビューに重ねる
                </button>}
            </li>
          ))}
        </ul>
      )}
      {children}
      <div className="flex flex-wrap items-center gap-1.5 border-t border-neutral-800 px-2 py-1.5">
        <input
          ref={fileInputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          aria-label="添付する画像ファイル"
          tabIndex={-1}
          className="sr-only"
          onChange={(e) => {
            onAddFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled || images.length >= IMAGE_MAX_COUNT}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700 disabled:cursor-default disabled:opacity-50"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
            <circle cx="5.5" cy="6.25" r="1.1" />
            <path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3" />
          </svg>
          画像を添付
        </button>
        {streamConnected && (
          <button
            type="button"
            onClick={() => void onCapture()}
            disabled={
              capturing || disabled || images.length >= IMAGE_MAX_COUNT
            }
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-neutral-700 bg-neutral-800 px-2 py-1 text-xs text-neutral-300 transition-colors duration-150 hover:border-neutral-600 hover:bg-neutral-700 disabled:cursor-default disabled:opacity-50"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="4.25" y="1.75" width="7.5" height="12.5" rx="1.5" />
              <path d="M7 12.25h2" />
            </svg>
            {capturing ? "取得中…" : "画面スクショを添付"}
          </button>
        )}
        <span className="ml-auto text-[11px] tabular-nums text-neutral-300">
          {images.length}/{IMAGE_MAX_COUNT} 枚・ペースト/ドロップも可
        </span>
      </div>
    </>
  );
}
