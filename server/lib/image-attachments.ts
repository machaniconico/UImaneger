import type { ImageAttachment } from "./claude.ts";

export const IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

/** 1 リクエストで添付できる画像の最大枚数。 */
export const IMAGE_MAX_COUNT = 3;
/** デコード後 1 枚あたりの上限(1 MiB)。 */
export const IMAGE_MAX_BYTES_EACH = 1024 * 1024;
/** デコード後の合計上限(1.5 MiB)。 */
export const IMAGE_MAX_BYTES_TOTAL = 1536 * 1024;

/** 空白・改行・`data:` 接頭辞を含まない、パディング位置が正しい標準 base64。 */
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** base64 文字列のデコード後バイト数(文字列は検証済みである前提)。 */
export function decodedBase64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

export type ImageValidation =
  | { ok: true; images: ImageAttachment[] }
  | { ok: false; error: string };

function isAllowedMediaType(value: unknown): value is ImageAttachment["mediaType"] {
  return (
    typeof value === "string" &&
    (IMAGE_MEDIA_TYPES as readonly string[]).includes(value)
  );
}

/** 添付できる最大の base64 文字数(1 枚上限をわずかに超える入力を正規表現へ渡さないため)。 */
const MAX_BASE64_CHARS = Math.ceil(IMAGE_MAX_BYTES_EACH / 3) * 4;

/**
 * リクエストの images を厳格に検証する。未指定・空配列は「添付なし」。
 * 件数、MIME(許可 4 種)、base64 の形式、1 枚/合計のデコード後サイズを見る。
 */
export function validateImageAttachments(value: unknown): ImageValidation {
  if (value === undefined || value === null) return { ok: true, images: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: "images は配列である必要があります" };
  }
  if (value.length > IMAGE_MAX_COUNT) {
    return {
      ok: false,
      error: `画像は ${IMAGE_MAX_COUNT} 枚まで添付できます`,
    };
  }
  const images: ImageAttachment[] = [];
  let total = 0;
  for (let i = 0; i < value.length; i++) {
    const label = `${i + 1} 枚目の画像`;
    const item = value[i] as unknown;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `${label}の形式が不正です` };
    }
    const { mediaType, data } = item as Record<string, unknown>;
    if (!isAllowedMediaType(mediaType)) {
      return {
        ok: false,
        error: `${label}の形式は PNG / JPEG / WebP / GIF のみ対応しています`,
      };
    }
    if (typeof data !== "string" || data.length === 0) {
      return { ok: false, error: `${label}のデータが空です` };
    }
    if (data.length > MAX_BASE64_CHARS) {
      return {
        ok: false,
        error: `${label}が大きすぎます(1 枚 ${IMAGE_MAX_BYTES_EACH / 1024 / 1024} MiB まで)`,
      };
    }
    if (!BASE64_PATTERN.test(data)) {
      return { ok: false, error: `${label}の base64 が不正です` };
    }
    const bytes = decodedBase64Bytes(data);
    if (bytes > IMAGE_MAX_BYTES_EACH) {
      return {
        ok: false,
        error: `${label}が大きすぎます(1 枚 ${IMAGE_MAX_BYTES_EACH / 1024 / 1024} MiB まで)`,
      };
    }
    total += bytes;
    if (total > IMAGE_MAX_BYTES_TOTAL) {
      return {
        ok: false,
        error: `画像の合計サイズが大きすぎます(合計 ${IMAGE_MAX_BYTES_TOTAL / 1024 / 1024} MiB まで)`,
      };
    }
    images.push({ mediaType, data });
  }
  return { ok: true, images };
}
