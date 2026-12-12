import type { ImageAttachment } from "./types.ts";

/** サーバ(server/lib/image-attachments.ts)と同じ上限。超過はここで先に日本語で知らせる。 */
export const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export const IMAGE_MAX_COUNT = 3;
export const IMAGE_MAX_BYTES_EACH = 1024 * 1024;
export const IMAGE_MAX_BYTES_TOTAL = 1536 * 1024;

const ALLOWED: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export interface AttachedImage extends ImageAttachment {
  id: string;
  name: string;
  /** デコード後のバイト数 */
  bytes: number;
}

/** base64 文字列のデコード後バイト数。 */
export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

export function isAllowedImageType(type: string): type is ImageAttachment["mediaType"] {
  return ALLOWED.has(type);
}

const mib = (bytes: number) => `${bytes / 1024 / 1024} MiB`;

/** 追加できなければ日本語のエラー文、できれば null。 */
export function checkNewImage(
  existing: readonly AttachedImage[],
  candidate: { name: string; type: string; bytes: number }
): string | null {
  const name = `「${candidate.name || "画像"}」`;
  if (existing.length >= IMAGE_MAX_COUNT) {
    return `画像は ${IMAGE_MAX_COUNT} 枚まで添付できます`;
  }
  if (!isAllowedImageType(candidate.type)) {
    return `${name}は対応していない形式です(PNG / JPEG / WebP / GIF のみ)`;
  }
  if (candidate.bytes > IMAGE_MAX_BYTES_EACH) {
    return `${name}は大きすぎます(1 枚 ${mib(IMAGE_MAX_BYTES_EACH)} まで)`;
  }
  const total = existing.reduce((sum, image) => sum + image.bytes, 0) + candidate.bytes;
  if (total > IMAGE_MAX_BYTES_TOTAL) {
    return `画像の合計が ${mib(IMAGE_MAX_BYTES_TOTAL)} を超えるため追加できません`;
  }
  return null;
}

/** File を base64(`data:` 接頭辞なし)へ読み込む。 */
export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("読み込みに失敗しました"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma < 0) reject(new Error("読み込みに失敗しました"));
      else resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** ペースト/ドロップの DataTransfer から画像ファイルを集める(テキストだけなら空配列)。 */
export function imageFilesFromTransfer(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file && file.type.startsWith("image/")) files.push(file);
    }
    if (files.length > 0) return files;
  }
  return Array.from(data.files ?? []).filter((file) => file.type.startsWith("image/"));
}

let nextId = 0;
export function newImageId(): string {
  nextId += 1;
  return `img-${Date.now().toString(36)}-${nextId}`;
}

export function imageDataUrl(image: ImageAttachment): string {
  return `data:${image.mediaType};base64,${image.data}`;
}

const SHRINK_LOAD_TIMEOUT_MS = 5000;

/**
 * 上限を超えたスクリーンショットを JPEG へ縮小して収める(canvas が使える環境のみ)。
 * 収まらない・縮小できない場合は null。
 */
export async function shrinkToLimit(
  image: ImageAttachment,
  maxBytes: number
): Promise<ImageAttachment | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  const element = new Image();
  // 読み込みイベントが来ない環境でも固まらないよう時間で打ち切る
  const loaded = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), SHRINK_LOAD_TIMEOUT_MS);
    element.onload = () => {
      clearTimeout(timer);
      resolve(true);
    };
    element.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
  });
  element.src = imageDataUrl(image);
  if (!(await loaded) || !element.naturalWidth || !element.naturalHeight) return null;
  for (const scale of [1, 0.75, 0.5, 0.35]) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(element.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(element.naturalHeight * scale));
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return null;
    ctx.drawImage(element, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/jpeg", 0.85);
    const data = url.slice(url.indexOf(",") + 1);
    if (data && base64Bytes(data) <= maxBytes) {
      return { mediaType: "image/jpeg", data };
    }
  }
  return null;
}
