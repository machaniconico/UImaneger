/**
 * プレビュー iframe に渡すルートパスの正規化。
 * 許すのは「同じプレビュー origin 内のパス」だけで、外部 URL やスクリプト URL は拒否する。
 */

export const PREVIEW_PATH_MAX_CHARS = 2048;

export const PREVIEW_PATH_ERROR =
  "このプレビュー内のパスだけを指定できます(例: /settings)";

export interface PreviewPathResult {
  /** 正規化後のパス。拒否した場合は "/" */
  path: string;
  /** 拒否した理由。受理した場合は null */
  error: string | null;
}

// URL パーサはタブ・改行を取り除き、`\` を `/` とみなす。
// どちらも「/」始まりの文字列を protocol-relative URL に化けさせるので先に拒否する。
const FORBIDDEN_CHARS = /[\u0000-\u001F\u007F\\]/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const BASE = "http://preview.invalid";

const rejected = (): PreviewPathResult => ({ path: "/", error: PREVIEW_PATH_ERROR });

export function normalizePreviewPath(input: string): PreviewPathResult {
  const value = input.trim();
  if (!value) return { path: "/", error: null };
  if (
    value.length > PREVIEW_PATH_MAX_CHARS ||
    FORBIDDEN_CHARS.test(value) ||
    value.startsWith("//") ||
    HAS_SCHEME.test(value)
  ) {
    return rejected();
  }
  let url: URL;
  try {
    url = new URL(value.startsWith("/") ? value : `/${value}`, BASE);
  } catch {
    return rejected();
  }
  const path = `${url.pathname}${url.search}${url.hash}`;
  // "/..//host" のような入力は解決後に "//host" になるので、結果側でも確認する
  if (url.origin !== BASE || path.startsWith("//") || path.length > PREVIEW_PATH_MAX_CHARS) {
    return rejected();
  }
  return { path, error: null };
}
