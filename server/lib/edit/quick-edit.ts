import { optionalCompiler } from "../output-validator.ts";
import { restoreDominantCrLf, withBom } from "./text-format.ts";

export type QuickEditOperation =
  | { kind: "text"; oldText: string; newText: string }
  | { kind: "class"; add?: string[]; remove?: string[] };

export function isQuickEditOperation(value: unknown): value is QuickEditOperation {
  if (!value || typeof value !== "object") return false;
  const op = value as Record<string, unknown>;
  if (op.kind === "text") return typeof op.oldText === "string" && typeof op.newText === "string";
  return op.kind === "class" && [op.add, op.remove].every(list =>
    list === undefined || (Array.isArray(list) && list.every(token => typeof token === "string")));
}

const safeClass = /^[A-Za-z0-9_:.\/\[\]%!#@+-]+$/;
const needsLlm = (reason: string) => ({ ok: false, code: "NEEDS_LLM", reason } as const);

export function applyQuickEdit(
  content: string,
  lineNumber: number,
  operation: QuickEditOperation,
  { targetTag, filePath, columnNumber }: { targetTag: string; filePath: string; columnNumber?: number },
) {
  if (!/\.[tj]sx$/i.test(filePath)) return needsLlm("即時編集は .tsx と .jsx のみ対応しています。");
  const tag = targetTag.toLowerCase();
  if (!/^[a-z][a-z0-9]*$/.test(tag)) return needsLlm("HTML タグを特定できません。");
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return needsLlm("行番号が不正です。");
  if (operation.kind === "text") {
    if (!operation.oldText || /[<>{}]/.test(operation.oldText + operation.newText))
      return needsLlm("空の検索文字列や < > { } を含む文言は置換できません。");
  } else if ([operation.add, operation.remove].some(list => list?.some(token => !safeClass.test(token)))) {
    return needsLlm("クラス名に使用できない文字があります。");
  }

  const ts = optionalCompiler();
  if (!ts) return needsLlm("静的な編集箇所を解析できません。");
  const source = withBom(content, false);
  const matches: Array<{ start: number; end: number }> = [];
  try {
    const tree = ts.createSourceFile("quick.tsx", source, ts.ScriptTarget.Latest);
    const lines = tree.getLineStarts();
    const from = lines[lineNumber - 1];
    if (from === undefined) return needsLlm("指定行が存在しません。");
    const to = lines[lineNumber] ?? source.length;
    // 静的に編集できるかを判定する前に、開始タグの位置と名前で対象を一意に決める。
    const candidates: Array<{
      node: import("typescript").JsxElement | import("typescript").JsxSelfClosingElement;
      start: number;
      end: number;
    }> = [];
    const stack: import("typescript").Node[] = [tree];
    while (stack.length) {
      const node = stack.pop()!;
      if (node.end <= from || node.pos >= to) continue;
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const start = opening.getStart(tree);
        if (start < to && opening.end > from && opening.tagName.getText(tree) === tag)
          candidates.push({ node, start, end: opening.end });
      }
      ts.forEachChild(node, child => { stack.push(child); });
    }
    if (candidates.length === 0) return needsLlm("指定行に対象の開始タグがありません。");
    let [candidate] = candidates;
    if (candidates.length > 1) {
      if (columnNumber === undefined || !Number.isSafeInteger(columnNumber) || columnNumber < 1 || columnNumber > to - from)
        return needsLlm("指定行に同名の開始タグが複数あります。");
      const offset = from + columnNumber - 1;
      const atColumn = candidates.filter(({ start, end }) => start <= offset && offset < end);
      if (atColumn.length !== 1) return needsLlm("指定列で開始タグを1つに絞れませんでした。");
      [candidate] = atColumn;
    }
    const target = candidate.node;

    if (operation.kind === "text") {
      if (!ts.isJsxElement(target)) return needsLlm("対象にテキストがありません。");
      for (const child of target.children) {
        if (!ts.isJsxText(child) || source[child.pos - 1] !== ">" || source[child.end] !== "<") continue;
        const raw = source.slice(child.pos, child.end);
        if (raw !== operation.oldText && raw.trim() !== operation.oldText) continue;
        const start = child.pos + raw.indexOf(operation.oldText);
        matches.push({ start, end: start + operation.oldText.length });
      }
    } else {
      const opening = ts.isJsxElement(target) ? target.openingElement : target;
      for (const attr of opening.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || !["class", "className"].includes(attr.name.getText(tree)) ||
            !attr.initializer || !ts.isStringLiteral(attr.initializer)) continue;
        const start = attr.initializer.getStart(tree) + 1;
        const end = attr.initializer.end - 1;
        if (source[start - 1] === source[end] && !/[<>{}]/.test(source.slice(start, end)))
          matches.push({ start, end });
      }
    }
  } catch {
    return needsLlm("ソースを安全に解析できません。");
  }
  if (matches.length !== 1) return needsLlm("対象要素内で静的な編集箇所を1つに絞れませんでした。");
  const [{ start, end }] = matches;
  const before = source.slice(start, end);
  let replacement: string;
  if (operation.kind === "text") {
    replacement = restoreDominantCrLf(source, operation.newText);
  } else {
    const remove = new Set(operation.remove);
    const tokens = before.split(/[ \t\r\n\f]+/).filter(Boolean);
    const next = tokens.filter(token => !remove.has(token));
    const present = new Set(next);
    for (const token of operation.add ?? []) {
      if (!present.has(token)) next.push(token);
      present.add(token);
    }
    replacement = next.join(" ") === tokens.join(" ") ? before : next.join(" ");
  }
  if (replacement === before)
    return { ok: false, code: "NO_CHANGE", reason: "変更はありません。" } as const;
  const edited = source.slice(0, start) + replacement + source.slice(end);
  return { ok: true, content: withBom(edited, content.startsWith("\uFEFF")) } as const;
}
