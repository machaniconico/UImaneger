import { splitLines } from "../diff.ts";
import { restoreDominantCrLf, withBom } from "./text-format.ts";

export const PATCH_MODE_MIN_LINES = 200;
const SEARCH = "<<<UIM_SEARCH>>>";
const REPLACE = "<<<UIM_REPLACE>>>";
const END = "<<<END_UIM_PATCH>>>";
const hasMarker = (s: string) => [SEARCH, REPLACE, END].some(m => s.includes(m));

export function canPatch(original: string, working = original) {
  return splitLines(original).length >= PATCH_MODE_MIN_LINES &&
    !hasMarker(original) && !hasMarker(working);
}

export const patchInstructions = `Search/Replace 形式で変更箇所だけを返す。説明文・コードフェンスは不要。
以下の形式を変更箇所ごとに繰り返す。区切りは必ず独立した行に置く。
${SEARCH}
元の本文中で一度だけ出現する文字列（空白や改行も正確にコピー）
${REPLACE}
置換後の文字列
${END}
各検索範囲は置換前の本文に対して指定し、互いに重複させない。`;

export function applySearchReplacePatches(original: string, raw: string): string {
  const source = withBom(original, false).replace(/\r\n?/g, "\n");
  const edits: { start: number; end: number; text: string }[] = [];
  let state: "outside" | "search" | "replace" = "outside";
  let lines: string[] = [];
  let search = "";
  for (const line of raw.replace(/\r\n?/g, "\n").split("\n")) {
    const marker = line.trim();
    if (marker === SEARCH && state === "outside") {
      state = "search";
    } else if (marker === REPLACE && state === "search") {
      search = lines.join("\n");
      if (!search.trim()) throw new Error("Empty SEARCH");
      lines = [];
      state = "replace";
    } else if (marker === END && state === "replace") {
      const start = source.indexOf(search);
      if (start < 0 || source.indexOf(search, start + 1) >= 0)
        throw new Error("SEARCH must match exactly once");
      edits.push({ start, end: start + search.length, text: lines.join("\n") });
      state = "outside";
      lines = [];
    } else if (hasMarker(line)) {
      throw new Error("Unexpected patch marker");
    } else if (state !== "outside") {
      lines.push(line);
    } else if (edits.length && marker && !/^`{3,}[\w-]*$/.test(marker)) {
      throw new Error("Unexpected text after patch");
    }
  }
  if (state !== "outside" || !edits.length) throw new Error("Incomplete patch");
  let cursor = 0;
  let result = "";
  for (const { start, end, text } of edits.sort((a,b) => a.start - b.start)) {
    if (start < cursor) throw new Error("Overlapping patches");
    result += source.slice(cursor, start) + text;
    cursor = end;
  }
  result += source.slice(cursor);
  if (source.endsWith("\n")) {
    if (!result.endsWith("\n")) result += "\n";
  } else {
    let end = result.length;
    while (end && result[end - 1] === "\n") end--;
    result = result.slice(0, end);
  }
  return withBom(restoreDominantCrLf(original, result), original.startsWith("\uFEFF"));
}
