import { createRequire } from "node:module";
import { extname } from "node:path";
import { splitLines } from "./diff.ts";
import type { OutputValidationIssue, OutputValidationResult } from "./types.ts";

const JS_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx"]);

type Compiler = typeof import("typescript");
let compiler: Compiler | null | undefined;
export function optionalCompiler() {
  if (compiler === undefined) {
    try {
      compiler = createRequire(import.meta.url)("typescript") as Compiler;
    } catch {
      // 本番の devDependencies 省略時にも検証を続ける。
      compiler = null;
    }
  }
  return compiler;
}

interface Problem {
  message: string;
  line?: number;
}

// 行の移動には反応せず、同じ問題の追加は検出する。
function added<T>(before: T[], after: T[], key: (item: T) => string): T[] {
  const counts = new Map<string, number>();
  for (const item of before) {
    const name = key(item);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return after.filter(item => {
    const name = key(item);
    const count = counts.get(name) ?? 0;
    if (!count) return true;
    counts.set(name, count - 1);
    return false;
  });
}

function balanceErrors(code: string, jsx: boolean): Problem[] {
  const stack: string[] = [];
  const close: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  for (const ch of code) {
    if (close[ch]) stack.push(close[ch]);
    else if (")]}".includes(ch) && stack.pop() !== ch)
      return [{ message: "対応する開き括弧がありません" }];
  }
  if (stack.length) return [{ message: "閉じ括弧が不足しています" }];
  if (jsx) {
    for (const [tag, name] of code.matchAll(/<\/?([\w.:-]*)\b[^<>]*>|<\/?>(?!>)/g)) {
      if (tag.endsWith("/>")) continue;
      if (!tag.startsWith("</")) stack.push(name ?? "");
      else if (stack.pop() !== (name ?? "")) return [{ message: "JSX タグが一致しません" }];
    }
    if (stack.length) return [{ message: "JSX の閉じタグが不足しています" }];
  }
  return [];
}

function inspect(file: string, source: string) {
  const ext = extname(file).toLowerCase();
  const js = JS_EXTENSIONS.has(ext);
  const omissions: Problem[] = [];
  const imports: string[] = [];
  let errors: Problem[] = [];
  // CSS では url(https://...) の // はコメントの開始ではない。
  const stringsAndBlocks = /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|\/\*[\s\S]*?\*\//g;
  const tokens = ext === ".css" ? stringsAndBlocks
    : new RegExp(stringsAndBlocks.source + "|" + /`(?:\\[\s\S]|[^`\\])*`|\/\/[^\r\n]*/.source, "g");
  let line = 1;
  let previous = 0;
  const code = source.replace(tokens, (token: string, offset: number) => {
    if (token.startsWith("/")) {
      const body = token.slice(2).replace(/\*\/$/, "").trim();
      if (/^(?:\.{3,}|…|(?:existing|remaining|unchanged) code\b|rest of\b|中略|省略)/i.test(body)) {
        line += source.slice(previous, offset).match(/\r\n?|\n/g)?.length ?? 0;
        previous = offset;
        omissions.push({ message: body, line });
      }
    }
    return " ";
  });

  const ts = js && optionalCompiler();
  if (ext === ".json") {
    try {
      JSON.parse(source);
    } catch {
      errors.push({ message: "JSON の構文が不正です" });
    }
  } else if (ext === ".css") {
    errors = balanceErrors(code.replace(/[^{}]/g, ""), false);
  } else if (ts) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    // parseDiagnostics は実行時の SourceFile にあり、公開型には含まれない。
    const { parseDiagnostics } = tree as typeof tree & {
      parseDiagnostics: readonly import("typescript").DiagnosticWithLocation[];
    };
    errors = parseDiagnostics.map(d => ({
      message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
      line: tree.getLineAndCharacterOfPosition(d.start).line + 1,
    }));
    for (const statement of tree.statements) {
      if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
        const mod = statement.moduleSpecifier;
        if (mod && ts.isStringLiteral(mod)) imports.push(statement.kind + ":" + mod.text);
      }
    }
  } else if (js) {
    errors = balanceErrors(code, ext.endsWith("x"));
    for (const m of source.matchAll(/^\s*(import|export)\s+(?:[^;"']*?\bfrom\s*)?["']([^"']+)["']/gm))
      imports.push(m[1] + ":" + m[2]);
  }
  return { errors, omissions, imports };
}

export function validationResult(issues: OutputValidationIssue[]): OutputValidationResult {
  const blocking = issues.some(i => i.severity === "error");
  return { ok: !blocking, blocking, issues };
}

export function validateEditOutput(file: string, original: string, proposed: string): OutputValidationResult {
  if (original === proposed) return validationResult([]);
  const before = inspect(file, original);
  const after = inspect(file, proposed);
  const issues: OutputValidationIssue[] = [];
  for (const problem of added(before.errors, after.errors, p => p.message))
    issues.push({ file, severity: "error", code: "SYNTAX_ERROR", ...problem });
  for (const { line } of added(before.omissions, after.omissions, p => p.message))
    issues.push({ file, line, severity: "warning", code: "OMISSION_COMMENT", message: "コードの省略を示すコメントがあります" });
  const lines = splitLines(original).length;
  if (lines >= 30 && splitLines(proposed).length * 2 <= lines)
    issues.push({ file, severity: "warning", code: "MASS_DELETION", message: "行数が半分以下になっています" });
  if (added(after.imports, before.imports, name => name).length >= 2)
    issues.push({ file, severity: "warning", code: "IMPORT_REMOVED", message: "複数の import または再エクスポートが削除されています" });
  return validationResult(issues);
}
