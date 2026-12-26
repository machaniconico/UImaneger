import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, getErrorMessage } from "../lib/api.ts";
import { IMAGE_ACCEPT, imageDataUrl, isAllowedImageType, readFileAsBase64 } from "../lib/image-attach.ts";
import { computePixelDiff } from "../lib/pixel-diff.ts";

interface Props {
  streamConnected: boolean;
  onClose: () => void;
}

const MAX_PIXEL_DIFF_PIXELS = 4096 * 4096;

async function readPixels(file?: File) {
  const image = new Image();
  if (file) {
    if (!isAllowedImageType(file.type)) throw new Error("対応していない画像形式です");
    image.src = imageDataUrl({ mediaType: file.type, data: await readFileAsBase64(file) });
  } else {
    const { ok, frame } = await api.streamFrame();
    if (!ok || !frame) throw new Error("フレームを取得できませんでした");
    image.src = imageDataUrl({ mediaType: frame.mimeType, data: frame.dataBase64 });
  }
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  if (width <= 0 || height <= 0) throw new Error("画像の幅と高さは1画素以上必要です。");
  if (width * height > MAX_PIXEL_DIFF_PIXELS)
    throw new Error("画像サイズが大きすぎます（最大 4096×4096 画素まで）。");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas を利用できません");
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

function ImageInput({ side, streamConnected, onChange }: {
  side: "Before" | "After";
  streamConnected: boolean;
  onChange: (image: ImageData | null) => void;
}) {
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function load(file?: File) {
    setLoading(true);
    setError("");
    setStatus("読み込み中…");
    onChange(null);
    try {
      const image = await readPixels(file);
      setStatus(`${file?.name ?? "現在フレーム"}（${image.width}×${image.height}）`);
      onChange(image);
    } catch (err) {
      setStatus("");
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <fieldset disabled={loading} className="min-w-0 space-y-2 rounded-md bg-raised p-3">
      <div className="font-medium">{side}</div>
      <label className="relative flex min-h-11 w-fit cursor-pointer items-center rounded-md border border-neutral-600 bg-surface px-3 text-xs font-medium text-accent-300 has-enabled:hover:border-neutral-400 has-enabled:active:bg-raised has-disabled:cursor-not-allowed has-disabled:opacity-50 focus-within:outline-2 focus-within:outline-accent-400">
        <span>{side} 画像を選択</span>
        <input type="file" accept={IMAGE_ACCEPT} aria-label={side + " 画像を選択"} className="sr-only"
          onChange={e => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) void load(file);
          }} />
      </label>
      {streamConnected && (
        <button type="button" className="rounded bg-accent-600 px-3 py-2 text-xs text-white hover:bg-accent-500"
          onClick={() => load()}>現在フレームを {side} に設定</button>
      )}
      <p role="status" className="break-all text-xs text-neutral-300">{status}</p>
      {error && <p role="alert" className="text-xs text-warning">{error}</p>}
    </fieldset>
  );
}

export function PixelDiffModal({ streamConnected, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const base = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [before, setBefore] = useState<ImageData | null>(null);
  const [after, setAfter] = useState<ImageData | null>(null);
  const [threshold, setThreshold] = useState(24);
  const [transparency, setTransparency] = useState(25);
  const diff = useMemo(() => before && after && computePixelDiff(before, after, { threshold }),
    [before, after, threshold]);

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
    if (after) base.current?.getContext("2d")?.putImageData(after, 0, 0);
  }, [after]);

  useLayoutEffect(() => {
    const ctx = overlay.current?.getContext("2d");
    if (!ctx || !diff) return;
    const pixels = ctx.createImageData(diff.width, diff.height);
    pixels.data.set(diff.heatmap);
    ctx.putImageData(pixels, 0, 0);
  }, [diff]);

  return (
    <dialog ref={dialog} aria-label="差分ヒートマップ"
      className="m-auto max-h-[92dvh] w-[min(60rem,94vw)] overflow-auto rounded-lg border border-neutral-700 bg-surface text-sm text-neutral-200 shadow-xl backdrop:bg-black/60"
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={e => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}>
      <div className="max-h-[80vh] space-y-4 overflow-y-auto p-4">
        <header className="flex items-center justify-between">
          <h2 className="font-semibold">差分ヒートマップ</h2>
          <button type="button" className="rounded-md border border-neutral-600 px-3 py-2 hover:border-neutral-400 hover:bg-raised" onClick={onClose}>閉じる</button>
        </header>
        {!streamConnected && (
          <p className="text-xs leading-relaxed text-neutral-400">
            ブラウザーの同一オリジン制約により、別オリジンの Web プレビュー（iframe）は直接キャプチャできません。
            スクリーンショットを2枚指定するか、比較表示の「透過オーバーレイ」や「ワイプ」を使ってください。
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <ImageInput side="Before" streamConnected={streamConnected} onChange={setBefore} />
          <ImageInput side="After" streamConnected={streamConnected} onChange={setAfter} />
          <label className="grid gap-1 text-xs tabular-nums">
            感度（しきい値） {threshold} ・ 小さいほど敏感
            <input aria-label="感度" type="range" min={0} max={100} value={threshold}
              className="w-full accent-accent-400" onChange={e => setThreshold(e.target.valueAsNumber)} />
          </label>
          <label className="grid gap-1 text-xs tabular-nums">
            ヒートマップ透明度 {transparency}%
            <input aria-label="ヒートマップ透明度" type="range" min={0} max={100} value={transparency}
              className="w-full accent-accent-400" onChange={e => setTransparency(e.target.valueAsNumber)} />
          </label>
        </div>
        {diff && (
          <div aria-live="polite" className="space-y-1 tabular-nums">
            <p>変化率 <strong className="text-accent-300">{diff.changedRatio.toFixed(2)}%</strong>
              {"　"}変化画素数 {diff.changedPixels} / {diff.totalPixels}</p>
            {diff.sizeMismatch && <p className="text-xs text-warning">
              画像サイズが異なるため、左上から共通領域（{diff.width}×{diff.height}）のみ比較しています。
            </p>}
          </div>
        )}
        {diff && (
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-neutral-300">
            <span className="flex items-center gap-1.5">
              <span aria-hidden="true" className="h-3 w-6 rounded-sm bg-linear-to-r from-[#facc15] to-[#ef4444]" />
              黄〜赤 = 変化した画素（赤いほど差が大きい）
            </span>
            <span>色なし = 変化なし・比較範囲外</span>
          </p>
        )}
        {after && (
          <div className="relative bg-base">
            <canvas ref={base} width={after.width} height={after.height} aria-label="After"
              className="block h-[30vh] w-full max-w-full object-contain" />
            {diff && <canvas ref={overlay} width={after.width} height={after.height} aria-label="差分"
              className="absolute inset-0 h-full w-full object-contain" style={{ opacity: 1 - transparency / 100 }} />}
          </div>
        )}
      </div>
    </dialog>
  );
}
