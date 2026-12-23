// 外部依存なしの簡易 unified diff 生成器 (行ベース LCS)。
// GNU diff 互換の unified diff 文字列を返す。

export type DiffLineType = "context" | "remove" | "add";

export interface DiffLine {
  type: DiffLineType;
  text: string;
}

const MAX_LCS_CELLS = 2_000_000;
const MAX_LCS_LINES = 20_000;

/** CRLF/CR を LF に正規化してから行配列へ。空文字列は空配列。末尾の空行は取り除く。 */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/** 末尾改行の有無(空文字列は改行無し扱いしない)。マーカー出力判定に使う。 */
function hasTrailingNewline(text: string): boolean {
  return text.length > 0 && /[\r\n]$/.test(text);
}

function fullReplacementDiff(a: string[], b: string[]): DiffLine[] {
  const out: DiffLine[] = [];
  for (let i = 0; i < a.length; i++) {
    out.push({ type: "remove", text: a[i] });
  }
  for (let i = 0; i < b.length; i++) {
    out.push({ type: "add", text: b[i] });
  }
  return out;
}

function lcsDiff(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;

  // dp[i][j] = a[0..i-1] と b[0..j-1] の LCS 長
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0)
  );
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (a[i - 1] === b[j - 1]) dp[i][j] = dp[i - 1][j - 1] + 1;
      else dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }

  const out: DiffLine[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      out.push({ type: "context", text: a[i - 1] });
      i--;
      j--;
    } else if (dp[i - 1][j] > dp[i][j - 1]) {
      out.push({ type: "remove", text: a[i - 1] });
      i--;
    } else {
      out.push({ type: "add", text: b[j - 1] });
      j--;
    }
  }
  while (i > 0) {
    out.push({ type: "remove", text: a[--i] });
  }
  while (j > 0) {
    out.push({ type: "add", text: b[--j] });
  }
  out.reverse();
  return out;
}

function createTrailingNewlineOnlyDiff(
  originalLines: string[],
  oldNoNL: boolean,
  newNoNL: boolean,
  header: string
): string {
  const lastIdx = originalLines.length - 1;
  const start = Math.max(0, lastIdx - DEFAULT_CONTEXT);
  const body: string[] = [];
  for (let i = start; i < lastIdx; i++) {
    body.push(" " + originalLines[i]);
  }
  const lastLine = originalLines[lastIdx] ?? "";
  body.push("-" + lastLine);
  if (oldNoNL) body.push("\\ No newline at end of file");
  body.push("+" + lastLine);
  if (newNoNL) body.push("\\ No newline at end of file");

  const count = originalLines.length - start;
  const oldRange = formatRange(start, count);
  const newRange = formatRange(start, count);
  return header + `@@ -${oldRange} +${newRange} @@\n${body.join("\n")}\n`;
}

/**
 * 2つのテキストを行単位で比較し、LCS ベースで diff 行列を返す。
 * (context / remove / add の並び)
 */
export function diffLines(original: string, proposed: string): DiffLine[] {
  const a = splitLines(original);
  const b = splitLines(proposed);
  const n = a.length;
  const m = b.length;

  // 共通接頭辞・共通接尾辞を O(n) でトリムし、中央の変更範囲だけ LCS 計算する
  // 末尾改行なしの最終行が、改行ありの行（または最終行でない行）に誤って前方一致しないよう
  // 改行有無も含めて一致する場合のみ共通接頭辞として消費する
  const oldNoNL = !hasTrailingNewline(original);
  const newNoNL = !hasTrailingNewline(proposed);
  const minLen = Math.min(n, m);
  let prefix = 0;
  while (
    prefix < minLen &&
    a[prefix] === b[prefix] &&
    (prefix === n - 1 && oldNoNL) === (prefix === m - 1 && newNoNL)
  ) {
    prefix++;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (suffix < maxSuffix && a[n - 1 - suffix] === b[m - 1 - suffix]) {
    suffix++;
  }

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  const midN = aMid.length;
  const midM = bMid.length;

  let midDiff: DiffLine[];
  if (midN === 0 && midM === 0) {
    midDiff = [];
  } else if (
    midN === 0 ||
    midM === 0 ||
    Math.max(midN, midM) > MAX_LCS_LINES ||
    midN * midM > MAX_LCS_CELLS
  ) {
    midDiff = fullReplacementDiff(aMid, bMid);
  } else {
    midDiff = lcsDiff(aMid, bMid);
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    out.push({ type: "context", text: a[i] });
  }
  for (let i = 0; i < midDiff.length; i++) {
    out.push(midDiff[i]);
  }
  for (let i = n - suffix; i < n; i++) {
    out.push({ type: "context", text: a[i] });
  }
  return out;
}

/** hunk ヘッダの範囲表記 (count=1 は番号のみ、count=0 は前行番号) を組む。 */
function formatRange(startBefore: number, count: number): string {
  if (count === 0) return `${startBefore},0`;
  const begin = startBefore + 1;
  if (count === 1) return `${begin}`;
  return `${begin},${count}`;
}

const DEFAULT_CONTEXT = 3;

/**
 * unified diff 文字列を生成する。差分が無い場合は空文字列を返す。
 * 末尾改行の有無を検出して `\ No newline at end of file` マーカーを出力する。
 * CRLF は LF に正規化して扱う(壊さない)。
 * @param relFile ヘッダに載せる相対パス (省略時は generic ラベル)
 */
export function createUnifiedDiff(
  original: string,
  proposed: string,
  relFile?: string
): string {
  const dlines = diffLines(original, proposed);
  const hasChange = dlines.some((l) => l.type !== "context");

  const oldNoNL = !hasTrailingNewline(original);
  const newNoNL = !hasTrailingNewline(proposed);

  const label = relFile ?? "";
  const header = label
    ? `--- a/${label}\n+++ b/${label}\n`
    : `--- original\n+++ proposed\n`;

  if (!hasChange) {
    if (original !== proposed && oldNoNL !== newNoNL) {
      return createTrailingNewlineOnlyDiff(
        splitLines(original),
        oldNoNL,
        newNoNL,
        header
      );
    }
    return "";
  }

  // old側・new側の最終行(それぞれ context|remove / context|add)の dlines インデックス
  let oldLastIdx = -1;
  let newLastIdx = -1;
  for (let k = 0; k < dlines.length; k++) {
    const t = dlines[k].type;
    if (t === "context" || t === "remove") oldLastIdx = k;
    if (t === "context" || t === "add") newLastIdx = k;
  }
  const finalContextNewlineChanged =
    oldNoNL !== newNoNL &&
    oldLastIdx === newLastIdx &&
    oldLastIdx >= 0 &&
    dlines[oldLastIdx].type === "context";

  // 変更行のインデックスを収集
  const changeIdx: number[] = [];
  dlines.forEach((l, idx) => {
    if (l.type !== "context") changeIdx.push(idx);
  });
  if (finalContextNewlineChanged) {
    changeIdx.push(oldLastIdx);
    changeIdx.sort((a, b) => a - b);
  }

  // 隣接 hunk のマージ (間隔 <= 2*context+1 なら同一 hunk)
  const hunks: number[][] = [];
  let cur: number[] = [];
  for (const idx of changeIdx) {
    if (cur.length === 0) {
      cur.push(idx);
    } else if (idx - cur[cur.length - 1] <= 2 * DEFAULT_CONTEXT + 1) {
      cur.push(idx);
    } else {
      hunks.push(cur);
      cur = [idx];
    }
  }
  if (cur.length) hunks.push(cur);

  const blocks: string[] = [];
  for (const h of hunks) {
    const start = Math.max(0, h[0] - DEFAULT_CONTEXT);
    const end = Math.min(dlines.length - 1, h[h.length - 1] + DEFAULT_CONTEXT);

    let oldStartBefore = 0;
    let newStartBefore = 0;
    for (let k = 0; k < start; k++) {
      const t = dlines[k].type;
      if (t === "context" || t === "remove") oldStartBefore++;
      if (t === "context" || t === "add") newStartBefore++;
    }

    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let k = start; k <= end; k++) {
      const l = dlines[k];
      if (l.type === "context") {
        const oldContextNoNL = k === oldLastIdx && oldNoNL;
        const newContextNoNL = k === newLastIdx && newNoNL;
        if (oldContextNoNL && newContextNoNL) {
          body.push(" " + l.text);
          oldCount++;
          newCount++;
          body.push("\\ No newline at end of file");
        } else if (oldContextNoNL || newContextNoNL) {
          body.push("-" + l.text);
          oldCount++;
          if (oldContextNoNL) {
            body.push("\\ No newline at end of file");
          }
          body.push("+" + l.text);
          newCount++;
          if (newContextNoNL) {
            body.push("\\ No newline at end of file");
          }
        } else {
          body.push(" " + l.text);
          oldCount++;
          newCount++;
        }
      } else if (l.type === "remove") {
        body.push("-" + l.text);
        oldCount++;
        if (k === oldLastIdx && oldNoNL) {
          body.push("\\ No newline at end of file");
        }
      } else {
        body.push("+" + l.text);
        newCount++;
        if (k === newLastIdx && newNoNL) {
          body.push("\\ No newline at end of file");
        }
      }
    }

    const oldRange = formatRange(oldStartBefore, oldCount);
    const newRange = formatRange(newStartBefore, newCount);
    blocks.push(`@@ -${oldRange} +${newRange} @@\n${body.join("\n")}`);
  }

  return header + blocks.join("\n") + "\n";
}

/** 元の行番号で全ハンクを検証し、採用した変更だけを出力する。 */
export function applySelectedHunks(
  original: string,
  unifiedDiff: string,
  selectedHunkIndices: number[]
): string {
  const selected = new Set(selectedHunkIndices);
  if (selected.size !== selectedHunkIndices.length ||
      selectedHunkIndices.some(i => !Number.isSafeInteger(i) || i < 0))
    throw new Error("Invalid hunk index");
  const lines = splitLines(unifiedDiff);
  let pos = 0;
  if (lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ")) pos = 2;
  if (pos === lines.length) throw new Error("Invalid diff: missing hunk");

  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = original.slice(bom.length);
  const source = splitLines(text);
  const endings = text.match(/\r\n?|\n/g) ?? [];
  const eol = endings[0] ?? "\n";
  const output = [bom];
  let old = 0, next = 0, index = 0;
  let newEnded = false;
  const copyLine = () => output.push(source[old], endings[old] ?? "");
  while (pos < lines.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(lines[pos++]);
    if (!header) throw new Error("Invalid diff: hunk header");
    const oldCount = Number(header[2] ?? 1);
    const newCount = Number(header[4] ?? 1);
    const start = Number(header[1]) - (oldCount ? 1 : 0);
    const dest = Number(header[3]) - (newCount ? 1 : 0);
    if (start < old || start + oldCount > source.length || dest !== next + start - old ||
        newEnded || (start === source.length && start > 0 && !endings[start - 1]))
      throw new Error("Invalid diff: hunk range");
    for (; old < start; old++) copyLine();
    next = dest;
    const take = selected.has(index++);
    let changed = false;
    while (pos < lines.length && !lines[pos].startsWith("@@")) {
      const line = lines[pos++];
      const op = line[0];
      if (op !== "+" && op !== "-" && op !== " ")
        throw new Error("Invalid diff: hunk body");
      if (op !== " ") changed = true;
      const noNL = lines[pos] === "\\ No newline at end of file";
      if (noNL) pos++;
      let value = line.slice(1);
      if (bom && (op === "+" ? next : old) === 0) value = value.replace(/^\uFEFF/, "");
      if (op !== "+") {
        if (source[old] !== value || noNL !== !endings[old])
          throw new Error("Hunk context mismatch");
        if (!take || op === " ") copyLine();
        old++;
      }
      if (op !== "-") {
        if (newEnded) throw new Error("Invalid diff: misplaced newline marker");
        if (take && op === "+") output.push(value, noNL ? "" : eol);
        newEnded = noNL;
        next++;
      }
    }
    if (!changed || old !== start + oldCount || next !== dest + newCount ||
        (newEnded && old !== source.length))
      throw new Error("Invalid diff: hunk counts or newline marker");
  }
  if (selectedHunkIndices.some(i => i >= index)) throw new Error("Hunk index out of range");
  for (; old < source.length; old++) copyLine();
  return output.join("");
}
