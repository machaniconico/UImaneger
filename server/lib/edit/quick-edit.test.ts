import { expect, it } from "vitest";
import { applyQuickEdit, type QuickEditOperation } from "./quick-edit.ts";

const text = { kind: "text", oldText: "変更前", newText: "変更後" } as const;
const classes = { kind: "class", add: ["b", "md:p-2", "md:p-2"], remove: ["a"] } satisfies QuickEditOperation;
const needsLlm = { ok: false, code: "NEEDS_LLM" };

const editParagraph = (content: string, line: number, operation: QuickEditOperation) =>
  applyQuickEdit(content, line, operation, { targetTag: "p", filePath: "Page.tsx" });

it("開始タグの行で静的テキストを置換し、BOM・CRLF・末尾改行を保持する", () => {
  for (const eol of ["", "\r\n"]) {
    const content = '\uFEFF<div>\r\n  <p>変更前</p>' + "\r\n".repeat(11) + "<p>変更前</p>\r\n</div>" + eol;
    for (const line of [7, 8]) expect(editParagraph(content, line, text)).toMatchObject(needsLlm);
    expect(editParagraph(content, 2, text)).toEqual({ ok: true, content: content.replace("変更前", "変更後") });
    expect(editParagraph(content, 13, text)).toEqual({ ok: true, content: content.replace("変更前</p>\r\n</div>", "変更後</p>\r\n</div>") });
  }
});

it("クラスの追加・削除で引用符と既存の順序を保持する", () => {
  for (const content of ['<p className="a b"/>', "<p class='a b'></p>"]) {
    expect(editParagraph(content, 1, classes)).toEqual({ ok: true, content: content.replace("a b", "b md:p-2") });
  }
});

it("クラスは ASCII 空白だけで分割し、既存の非 ASCII 文字を保持する", () => {
  const content = '<p className="a\u00A0b\tremove\r\nkeep 日本語"/>';
  expect(editParagraph(content, 1, { kind: "class", remove: ["a", "b"] })).toMatchObject({
    ok: false, code: "NO_CHANGE",
  });
  expect(editParagraph(content, 1, { kind: "class", add: ["new"], remove: ["remove"] })).toEqual({
    ok: true, content: '<p className="a\u00A0b keep 日本語 new"/>',
  });
  expect(editParagraph(content, 1, { kind: "class", add: ["a\u00A0b"] })).toMatchObject(needsLlm);
});

it("複数一致・動的式・文字列中のタグは編集しない", () => {
  for (const content of ['<><p class="a">変更前</p><p class="a">変更前</p></>',
    '<p className={name}>{label}</p>', '<p className={`a ${x}`}>変更前{x}</p>',
    'const html = \'<p class="a">変更前</p>\';']) {
    expect(editParagraph(content, 1, text)).toMatchObject(needsLlm);
    expect(editParagraph(content, 1, classes)).toMatchObject(needsLlm);
  }
});

it("危険な文字と空の検索文字列を拒否する", () => {
  const content = '<p class="a">変更前</p>';
  for (const token of ["", "a b", "日", "'", '"', "`", "<", ">", "{", "}"])
    expect(editParagraph(content, 1, { kind: "class", add: [token] })).toMatchObject(needsLlm);
  for (const newText of ["<", ">", "{", "}"])
    expect(editParagraph(content, 1, { ...text, newText })).toMatchObject(needsLlm);
  expect(editParagraph(content, 1, { ...text, oldText: "" })).toMatchObject(needsLlm);
});

it("同一文言と既存クラス追加は NO_CHANGE", () => {
  const content = '<p class="a  b">変更前</p>';
  const unchanged = { ok: false, code: "NO_CHANGE" };
  expect(editParagraph(content, 1, { ...text, newText: text.oldText })).toMatchObject(unchanged);
  expect(editParagraph(content, 1, { kind: "class", add: ["b"] })).toMatchObject(unchanged);
});

it("置換で追加する行にも CRLF を使い、周囲の空白を維持する", () => {
  const content = "<p>\r\n  変更前\r\n</p>";
  expect(editParagraph(content, 1, { ...text, newText: "一行目\n二行目" })).toEqual({
    ok: true, content: "<p>\r\n  一行目\r\n二行目\r\n</p>",
  });
});

const button = { targetTag: "BUTTON", filePath: "Button.TSX" };
const save = { kind: "text", oldText: "保存", newText: "登録" } as const;

it("同じ行の同名要素を開始タグの列で特定する", () => {
  const content = "\n  <><button>保存</button><button id=\"second\">保存</button></>";
  const line = content.split("\n")[1];
  const first = line.indexOf("<button") + 1;
  const second = line.lastIndexOf("<button") + 1;
  const edit = (columnNumber?: number) => applyQuickEdit(content, 2, save, { ...button, columnNumber });
  expect(edit(first)).toEqual({ ok: true, content: content.replace("保存", "登録") });
  for (const column of [second, line.indexOf("second") + 1]) {
    expect(edit(column)).toEqual({ ok: true, content: content.replace('">保存', '">登録') });
  }
  for (const column of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, second - 1, second + 20])
    expect(edit(column)).toMatchObject(needsLlm);
});

it("列が同名の入れ子の開始タグに重なると編集しない", () => {
  const content = "<button icon={<button>保存</button>}>保存</button>";
  const columnNumber = content.lastIndexOf("<button") + 1;
  expect(applyQuickEdit(content, 1, save, { ...button, columnNumber })).toMatchObject(needsLlm);
});

it("button の動的 className の代わりに子の span を編集しない", () => {
  const content = '<button className={c}><span className="x">a</span></button>';
  expect(applyQuickEdit(content, 1, classes, button)).toMatchObject(needsLlm);
});

it("動的な button の代わりに前行の h2 や同名要素を編集しない", () => {
  for (const tag of ["h2", "button"]) {
    const content = `<${tag}>保存</${tag}>\n<button>{label}</button>`;
    expect(applyQuickEdit(content, 2, save, button)).toMatchObject(needsLlm);
  }
});

it("子孫の文言・コンポーネント・同じ行の曖昧な対象は編集しない", () => {
  for (const content of ["<button><span>保存</span></button>", "<Button>保存</Button>",
    "<><button>{label}</button><button>保存</button></>"])
    expect(applyQuickEdit(content, 1, save, button)).toMatchObject(needsLlm);
});

it("複数行の開始タグの途中を指定できる", () => {
  const content = '<button\n  className="a"\n>保存</button>';
  for (const filePath of ["Button.TSX", "Button.JSX"]) {
    expect(applyQuickEdit(content, 2, save, { ...button, filePath })).toEqual({
      ok: true, content: content.replace("保存", "登録"),
    });
  }
});

it("HTML の script 内の文字列や JSX/TSX 以外のファイルは編集しない", () => {
  const html = `<script>const html = '<button>保存</button>';</script>`;
  expect(applyQuickEdit(html, 1, save, { ...button, filePath: "index.html" })).toMatchObject(needsLlm);
  for (const ext of ["html", "vue", "svelte", "js", "ts"])
    expect(applyQuickEdit("<button>保存</button>", 1, save, { ...button, filePath: "Page." + ext }))
      .toMatchObject(needsLlm);
});
