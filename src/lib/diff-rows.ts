export const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface Row {
  hunk?: number;
  text: string;
  old?: number;
  next?: number;
  parts?: { text: string; changed: boolean }[];
}

// 長い生成行で二次コストが膨らむ場合は行単位の色だけを使う。
function highlight(before: Row, after: Row) {
  if (before.text.length + after.text.length > 4096) return;
  const tokens = (row: Row) => row.text.slice(1).match(/[\p{L}\p{N}_-]+|\s+|./gu) ?? [];
  const a = tokens(before);
  const b = tokens(after);
  if (!a.length || !b.length || a.length * b.length > 16384) return;
  const width = b.length + 1;
  const lengths = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const k = i * width + j;
      lengths[k] = a[i] === b[j] ? lengths[k + width + 1] + 1
        : Math.max(lengths[k + width], lengths[k + 1]);
    }
  }
  if (!lengths[0]) return;
  const left = a.map(text => ({ text, changed: true }));
  const right = b.map(text => ({ text, changed: true }));
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const k = i * width + j;
    if (a[i] === b[j]) {
      left[i++].changed = false;
      right[j++].changed = false;
    } else if (lengths[k + width] >= lengths[k + 1]) i++;
    else j++;
  }
  before.parts = left;
  after.parts = right;
}

export function diffRows(lines: string[]): Row[] {
  let old = 1, next = 1;
  let hunk = -1;
  let removed: Row[] = [];
  let paired = 0;
  return lines.map(text => {
    const row: Row = { text };
    const header = hunkHeader.exec(text);
    if (header) {
      old = Number(header[1]);
      next = Number(header[2]);
      row.hunk = ++hunk;
    } else if (text.startsWith("\\")) {
      return row;
    } else if (text.startsWith("-") && (hunk >= 0 || !text.startsWith("---"))) {
      if (paired) { removed = []; paired = 0; }
      row.old = old++;
      removed.push(row);
      return row;
    } else if (text.startsWith("+") && (hunk >= 0 || !text.startsWith("+++"))) {
      row.next = next++;
      if (removed[paired]) highlight(removed[paired], row);
      paired++;
      return row;
    } else if (text.startsWith(" ")) {
      row.old = old++;
      row.next = next++;
    }
    removed = [];
    paired = 0;
    return row;
  });
}
