import { checkNewImage, type AttachedImage } from "../../lib/image-attach.ts";
import type { DomDescriptor } from "../../lib/types.ts";

export function sameList(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** 適用・取り消し・やり直しの表示名(複数ファイルは「a, b」)。 */
export function fileLabel(relFile?: string, relFiles?: string[]) {
  return relFiles && relFiles.length > 1 ? relFiles.join(", ") : relFile || "";
}

export function sameDescriptor(a: DomDescriptor, b: DomDescriptor) {
  return (
    a.domPath === b.domPath &&
    a.tag === b.tag &&
    (a.id ?? "") === (b.id ?? "") &&
    (a.textSnippet ?? "") === (b.textSnippet ?? "") &&
    a.source?.fileName === b.source?.fileName &&
    a.source?.lineNumber === b.source?.lineNumber &&
    Boolean(a.source?.approximate) === Boolean(b.source?.approximate)
  );
}

/** 提案に紐づく参考画像へ追加分を足す。同じ内容は除き、添付上限(枚数・合計バイト数)内で古い順に残す。 */
export function mergeImages(chain: AttachedImage[], added: AttachedImage[]) {
  const merged = [...chain];
  for (const image of added) {
    if (merged.some((m) => m.mediaType === image.mediaType && m.data === image.data)) continue;
    const problem = checkNewImage(merged, {
      name: image.name,
      type: image.mediaType,
      bytes: image.bytes,
    });
    if (!problem) merged.push(image);
  }
  return merged;
}

/**
 * 要素が画面に出ているか。jsdom では offsetParent が使えないため祖先をたどって判定する。
 * ignoreHiddenClass: 広域幅では `hidden lg:flex` の祖先が表示されているので、クラス名では判定しない。
 */
export function isShown(el: HTMLElement | null, ignoreHiddenClass: boolean) {
  if (!el || el.closest("[hidden]")) return false;
  if (!ignoreHiddenClass && el.closest(".hidden")) return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
  }
  return true;
}
