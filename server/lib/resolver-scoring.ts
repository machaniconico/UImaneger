import { optionalCompiler } from "./output-validator.ts";
import type { DomDescriptor, ResolutionEvidence } from "./types.ts";

/** タームが CJK 文字を含むか (短い CJK 熟語も検索対象にするため)。
 *  U+3000〜U+9FFF: CJK 記号/ひらがな/カタカナ/CJK 統合漢字 等
 *  U+F900〜U+FAFF: CJK 互換漢字 */
export function hasCJK(s: string): boolean {
  return /[\u3000-\u9fff\uf900-\ufaff]/.test(s);
}

/** 検索層が扱う最小長。ASCII は従来通り 3 文字以上、CJK 含みは 1 文字以上。 */
export function isSearchableTerm(term: string): boolean {
  if (!term) return false;
  return hasCJK(term) || term.length >= 3;
}

// =========================================================================
// 層B 精度向上のための純関数群 (scripts/resolver-selftest.mjs で検証)
// =========================================================================

/**
 * Tailwind 等の汎用ユーティリティクラスを判定する。
 * 汎用クラスは「どのプロジェクトでも頻出するためソース特定のノイズになる」ため
 * スコアを大幅に下げる/候補から外す判断材料に使う。
 */
const GENERIC_CLASS_SET = new Set<string>([
  // レイアウト骨格
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "block",
  "inline-block",
  "inline",
  "hidden",
  "contents",
  "flow-root",
  "container",
  // 位置
  "relative",
  "absolute",
  "fixed",
  "sticky",
  // 変換/遷移/アニメーションの基底
  "transition",
  "transform",
  "animate-none",
  "animate-spin",
  "animate-pulse",
  "animate-bounce",
  // その他出現率が極めて高いもの
  "overflow-hidden",
  "overflow-auto",
  "overflow-scroll",
  "overflow-visible",
  "w-full",
  "h-full",
  "max-w-full",
  "rounded",
  "rounded-full",
  "rounded-none",
  "shadow",
  "shadow-none",
  "font-bold",
  "font-normal",
  "font-medium",
  "font-semibold",
  "font-light",
  "font-thin",
  "font-extrabold",
  "font-black",
  "italic",
  "not-italic",
  "uppercase",
  "lowercase",
  "normal-case",
  "truncate",
  "line-clamp-1",
  "line-clamp-2",
  "line-clamp-3",
  "line-through",
  "no-underline",
  "underline",
]);

// 汎用ユーティリティ (Tailwind 等) のプロパティ名。compound プレフィックスも含む。
const PROPERTY_PREFIXES = new Set<string>([
  "p", "px", "py", "pt", "pr", "pb", "pl",
  "m", "mx", "my", "mt", "mr", "mb", "ml",
  "gap", "space", "w", "h", "size", "min", "max",
  "text", "font", "leading", "tracking",
  "bg", "from", "via", "to", "border", "rounded", "shadow", "outline", "ring",
  "opacity", "z", "top", "left", "right", "bottom", "inset",
  "grid", "col", "row", "flex", "justify", "items", "self", "place", "order",
  "rotate", "scale", "translate", "skew", "duration", "ease", "transition", "transform",
  "overflow", "cursor", "pointer", "select", "divide", "animate", "decoration",
  "align", "list", "placeholder", "accent", "caret", "blur", "grayscale", "invert",
  "saturate", "sepia", "backdrop", "aspect", "filter", "mix", "container", "float",
]);

// 値セグメントとして許容する scale/keyword (色名・サイズ・状態名)
const COLOR_NAMES = new Set<string>([
  "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal",
  "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink",
  "rose", "slate", "gray", "zinc", "neutral", "stone",
  "black", "white", "transparent", "current", "inherit", "warm", "cool",
]);
const SCALE_KEYWORDS = new Set<string>([
  "auto", "full", "none", "screen", "px", "base",
  "sm", "md", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl", "xs",
]);
const LAYOUT_KEYWORDS = new Set<string>([
  "center", "start", "end", "between", "around", "evenly", "stretch",
  "visible", "hidden", "collapse", "nowrap", "wrap", "reverse",
  "columns", "line", "circle", "all", "default", "normal",
  "thin", "extralight", "light", "medium", "semibold", "bold", "extrabold", "black",
  "italic", "deep", "underline", "default", "resize",
]);
const MODIFIER_SEGMENTS = new Set<string>([
  "x", "y", "t", "r", "b", "l",
  "cols", "rows", "row", "col", "reverse", "nowrap", "wrap",
  "grow", "shrink", "auto", "1", "none",
]);

/** クラス名が Tailwind 等の汎用ユーティリティか (低スコア/除外判定に使用) */
export function isGenericClass(cls: string): boolean {
  if (!cls) return false;
  if (GENERIC_CLASS_SET.has(cls)) return true;
  // PascalCase のコンポーネントクラスは汎用ユーティリティではない
  if (/^[A-Z]/.test(cls)) return false;
  // variant (sm:/hover:/md:.../group-hover:) を除去
  let s = cls;
  while (/^[a-z][\w-]*:/.test(s)) {
    s = s.replace(/^[a-z][\w-]*:/, "");
  }
  if (GENERIC_CLASS_SET.has(s)) return true;
  // 負のユーティリティ (-translate-y-1 等) は先頭の - を無視
  if (s.startsWith("-")) s = s.slice(1);
  const segs = s.split("-");
  if (segs.length === 0) return false;
  const prop = segs[0];
  if (!PROPERTY_PREFIXES.has(prop)) return false;
  const rest = segs.slice(1);
  for (const seg of rest) {
    if (!seg) return false;
    if (/^\d+(?:\.\d+)?(?:\/\d+)?$/.test(seg)) continue; // 数値 scale
    if (/^\[[^\]]+\]$/.test(seg)) continue; // 任意値 [..]
    if (COLOR_NAMES.has(seg)) continue;
    if (SCALE_KEYWORDS.has(seg)) continue;
    if (LAYOUT_KEYWORDS.has(seg)) continue;
    if (MODIFIER_SEGMENTS.has(seg)) continue;
    return false; // 汎用 scale/keyword に合致しない = 固有クラス
  }
  return true;
}

/** DOM ディスクリプタから検索タームを構築 (kind = 重み種別) */
export type TermKind =
  | "textFull"
  | "textPartial"
  | "id"
  | "attribute"
  | "component"
  | "classSpecific"
  | "classGeneric";

export interface ScoredTerm {
  term: string;
  kind: TermKind;
  /** その term がリポジトリ全体で返したヒット数 (rarity 計算用)。未集計なら 0 */
  hits: number;
}

/** テキストを語単位に分割 (長すぎる textSnippet を部分一致させるフォールバック用) */
export function splitWords(text: string): string[] {
  if (!text) return [];
  const words = text
    .replace(/[`"'*#]/g, " ")
    .split(/[\s.,!?;:()/|<>]+/)
    .map((w) => w.trim())
    // 非ASCII (CJK など) は短くても残す。ASCII は 3〜40 文字で残す。
    .filter(
      (w) => (w.length >= 1 && /[^\x00-\x7F]/.test(w)) || (w.length >= 3 && w.length <= 40)
    );
  // 重複排除しつつ順序維持
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words) {
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

const stableAttributes = new Set([
  "data-testid",
  "data-test",
  "data-cy",
  "data-component",
  "data-source",
  "aria-label",
  "name",
  "title",
]);

function attributeHints(d: DomDescriptor): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(d.attrs ?? {})) {
    if (stableAttributes.has(name.toLowerCase())) values.push(value);
  }
  return values.concat(Object.values(d.hints ?? {}));
}

/** descriptor → kind 付き term 一覧 (検索順序を保つ) */
export function buildTerms(d: DomDescriptor): { term: string; kind: TermKind }[] {
  const out: { term: string; kind: TermKind }[] = [];
  const seen = new Set<string>();
  const add = (value: unknown, kind: TermKind) => {
    if (typeof value !== "string") return;
    const term = value.trim();
    if (!isSearchableTerm(term) || term.length > 200 || seen.has(term)) return;
    seen.add(term);
    out.push({ term, kind });
  };

  const text = d.textSnippet?.trim() ?? "";
  if (text.length >= 4 || hasCJK(text)) add(text, "textFull");
  add(d.id, "id");

  for (const value of attributeHints(d)) add(value, "attribute");
  add(d.accessibilityId, "id");
  add(d.vue?.name, "component");
  add(d.widgetType, "component");

  for (const c of d.classes) {
    add(c, isGenericClass(c) ? "classGeneric" : "classSpecific");
  }
  return out;
}

const KIND_WEIGHT: Record<TermKind, number> = {
  textFull: 100,
  id: 80,
  attribute: 70,
  component: 65,
  textPartial: 40,
  classSpecific: 30,
  classGeneric: 2,
};

/** matchTerm がどれだけ希少かを加味して重みを乗せる */
export function termWeight(kind: TermKind, hits: number): number {
  let w = KIND_WEIGHT[kind];
  // ヒット数が少ないほど希少 → 強い信号
  let rarity = 1;
  if (hits <= 0) rarity = 1; // 集計前/未使用なので変動なし
  else if (hits <= 1) rarity = 1.5;
  else if (hits <= 3) rarity = 1.25;
  else if (hits <= 10) rarity = 1.0;
  else if (hits <= 30) rarity = 0.7;
  else rarity = 0.4; // 至る所にある → ノイズ
  return w * rarity;
}

/**
 * 候補 1 件のスコアを、マッチした term 群から算出する純関数。
 * 複数 term に同時マッチすると加算されるので、textSnippet + id + 固有クラス
 * すべてにマッチする行が最も高得点。
 */
export function scoreCandidate(
  matched: ScoredTerm[]
): number {
  let s = 0;
  for (const m of matched) {
    s += termWeight(m.kind, m.hits);
  }
  return s;
}

/** 希少 term (高信号) が 1 つでもマッチしているか */
export function hasRareTerm(matched: ScoredTerm[]): boolean {
  return matched.some(
    (m) =>
      (m.kind === "textFull" ||
        m.kind === "id" ||
        m.kind === "attribute" ||
        m.kind === "component" ||
        m.kind === "textPartial") &&
      m.hits <= 10
  );
}

// =========================================================================
// 候補収集 + スコアリング
// =========================================================================

const AUTHORING_EXT =
  /\.(tsx?|jsx?|vue|svelte|astro|html?|mdx|php|erb|dart|xaml|axaml|qml|xml|slint|swift|kt|hbs|ejs|pug|twig|cshtml|vbhtml|razor|jsp|jspx|tag|ftl|mustache|liquid|njk|nunjucks|heex|leex|haml|slim|jinja2?|j2|tera|askama|tmpl|templ)$/i;

export interface CandidateAgg {
  file: string;
  line: number;
  preview: string;
  matched: ScoredTerm[];
  score: number;
}

export function isAuthoringFile(file: string): boolean {
  return AUTHORING_EXT.test(file);
}

function comparePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareCandidates(a: CandidateAgg, b: CandidateAgg): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.file === b.file) return a.line - b.line;

  const aAuthoring = isAuthoringFile(a.file);
  const bAuthoring = isAuthoringFile(b.file);
  if (aAuthoring !== bAuthoring) return aAuthoring ? -1 : 1;

  return comparePath(a.file, b.file);
}

export function topScoreTiedAcrossFiles(candidates: CandidateAgg[]): boolean {
  if (candidates.length < 2) return false;
  const topScore = candidates[0].score;
  if (topScore <= 1) return false;
  const topFile = candidates[0].file;
  return candidates.some((c) => c.score === topScore && c.file !== topFile);
}

export function matchEvidence(
  d: DomDescriptor, text: string, matched: ReturnType<typeof buildTerms>
): ResolutionEvidence[] {
  const evidence: ResolutionEvidence[] = [];
  const tags = text.matchAll(/<([\w:.-]+)(?=[\s/>])/g);
  if (Array.from(tags).some(([, tag]) => tag.toLowerCase() === d.tag.toLowerCase())) {
    evidence.push({ kind: "tag-match", detail: d.tag });
  }
  for (const { kind, term } of matched) {
    evidence.push({
      kind: kind === "component" ? "component-match"
        : kind === "textFull" || kind === "textPartial" ? "text-match" : "attribute-match",
      detail: term,
    });
  }
  return evidence;
}

// 層Aでは短いテキストや ID も使えるが、タグや汎用クラスだけでは位置を裏付けられない。
export function sourceHints(d: DomDescriptor): ReturnType<typeof buildTerms> {
  const hints = new Map<string, TermKind>();
  const add = (value: string | undefined, kind: TermKind, minLength = 1) => {
    if (typeof value !== "string") return;
    const term = value.trim();
    if (term.length >= minLength && !hints.has(term)) hints.set(term, kind);
  };
  add(d.textSnippet, "textFull");
  add(d.id, "id");
  add(d.accessibilityId, "id");
  for (const value of attributeHints(d)) add(value, "attribute", 2);
  return Array.from(hints, ([term, kind]) => ({ term, kind }));
}

const COMPONENT_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx"]);
const SCRIPT_EXTENSIONS = new Set([...COMPONENT_EXTENSIONS, ".cjs", ".mjs"]);
function scriptExtension(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot < 0 ? "" : file.slice(dot).toLowerCase();
}

// マークアップを持たない言語 (文字列リテラルだけを見る) と、テキストを記号で囲まない言語。
const LITERAL_ONLY_EXT = /\.(css|scss|sass|less|json|ya?ml|rb|py|go|java|kt|rs|c|h|cpp|cs|swift|dart|qml|slint|exs?)$/i;
const BARE_TEXT_EXT = /\.(mdx?|txt|pug|haml|slim)$/i;

const blank = (s: string) => s.replace(/[^\r\n]/g, "\0");

// 直前が文字の引用符は don't のようなアポストロフィ。
const LITERAL = /(?<![\p{L}\p{N}_])(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`)/gsu;

/** 式の中の文字列リテラルだけを残し、識別子や関数呼び出しを潰す。 */
function literalsOnly(code: string): string {
  let out = "";
  let pos = 0;
  for (const m of code.matchAll(LITERAL)) {
    out += blank(code.slice(pos, m.index)) + m[0];
    pos = m.index + m[0].length;
  }
  return out + blank(code.slice(pos));
}

const QUOTED = "\"[^\"]*\"|'[^']*'|`[^`]*`";
const BRACED = String.raw`\{(?:[^{}]|\{[^{}]*\})*\}`;
const PARENS = `\\((?:${QUOTED}|[^()"'\`]|\\((?:${QUOTED}|[^()"'\`])*\\))*\\)`;
// 属性名は HTML と同じく、空白と区切り記号以外なら Unicode でも記号でもよい。
const ATTR_CHAR = "[^\\s=/>\"'`<(){},]";
// @click / v-on: / x-on: / on:click / onClick / (click)。onLabel や only などイベントでない名前は除く。
const EVENT_NAME = String.raw`["']?(?:(?:@|v-on:|x-on:|on:|on-|on(?!(?:e|ly|ce|line|label|text|icon|value|color)(?![\p{L}\p{N}_]))(?=[\p{L}\p{N}_]))${ATTR_CHAR}*|\(${ATTR_CHAR}+\))["']?`;
const EVENT_NAME_ONLY = new RegExp(`^${EVENT_NAME}$`, "iu");
/** 構文木の JSX 属性名用。onLabel などの除外は EVENT_NAME と揃え、onboarding のような小文字続きは含めない。 */
const isJsxEventName = (name: string) => /^on(?:[A-Z]|:)/.test(name) && EVENT_NAME_ONLY.test(name);
// 値が { で始まる場合、終わりは braceEnd で探す。
const EVENT_ATTR = new RegExp(`(?<=^|[\\s"'(,{:])${EVENT_NAME}\\s*=\\s*(?:${QUOTED}|\\{)`, "giu");
// Haml の属性は { onclick: "..." } / { :onclick => "..." } とも書ける。
const HAML_EVENT_ATTR = new RegExp(
  `(?<=^|[\\s"'(,{:])${EVENT_NAME}\\s*(?:=>|=|:)\\s*(?:${QUOTED}|\\{)`, "giu"
);
// 値が式になる束縛属性 (:label / v-if / x-text / [label] / *ngIf)。
const BOUND_ATTR = new RegExp(
  String.raw`(?<=[\s"'(,])(["']?(?::${ATTR_CHAR}+|v-(?!on:)${ATTR_CHAR}+|x-(?:bind:${ATTR_CHAR}+|text|html|show|if|for|data|model|init|effect)|bind:${ATTR_CHAR}+|\[${ATTR_CHAR}+\]|\*ng\w+)["']?\s*=\s*)(${QUOTED})`,
  "gu"
);

const JS_STRING = /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/sy;
const JS_REGEX = /\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\//y;
const BALANCED = new RegExp(BRACED, "y");
const UNCLOSED_SCAN_CAP = 20;
// 直後の / が除算ではなく正規表現の開始になる記号とキーワード (obj.return のようなプロパティ名は除く)。
const BEFORE_REGEX =
  /(?:[(,=:[!&|?{;]|=>|(?<![\p{L}\p{N}_$.])(?:return|throw|case|typeof|void|delete|in|of|instanceof|yield|await|new|else|do))$/u;

/**
 * open にある { や ( と対になる括弧の次の位置。open がプロパティの : なら、その値の直後の区切り (, ; や外側の閉じ括弧) の位置。
 * 文字列・コメント・正規表現の中の括弧は数えない。閉じていなければ -1。
 */
function braceEnd(code: string, open: number): number {
  const value = code[open] === ":";
  const [opening, closing] = code[open] === "{" ? ["{`", "}"] : ["{([`", "})]"];
  const stack: string[] = [];
  let previous = open; // 空白とコメントを除いた直前の文字の位置
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (stack.at(-1) === "`") {
      if (c === "\\") i++;
      else if (c === "`") stack.pop();
      else if (c === "$" && code[i + 1] === "{") {
        stack.push("{");
        i++;
      }
      previous = i;
      continue;
    }
    if (value && !stack.length && (c === "," || c === ";" || closing.includes(c))) return i;
    if (opening.includes(c)) stack.push(c);
    else if (closing.includes(c)) {
      stack.pop();
      if (!stack.length && !value) return i + 1;
    } else if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const line = code[i + 1] === "/";
      const end = code.indexOf(line ? "\n" : "*/", i + 2);
      if (end < 0) break;
      i = line ? end : end + 1;
      continue;
    } else {
      // 文字の直後の引用符はアポストロフィ、値の直後の / は除算とみなす。
      // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 直前の 1 コード単位だけを文字クラスで判定
      const token = (c === '"' || c === "'") && !/[\p{L}\p{N}_]/u.test(code[i - 1]) ? JS_STRING
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 末尾のキーワード照合は最大 12 コード単位
        : c === "/" && BEFORE_REGEX.test(code.slice(Math.max(open, previous - 11), previous + 1)) ? JS_REGEX : null;
      if (token) {
        token.lastIndex = i;
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- sticky で開始位置を固定し、エスケープ・文字クラス・通常文字の先頭が互いに排他
        if (token.test(code)) i = token.lastIndex - 1;
      }
    }
    if (!/\s/.test(c)) previous = i;
  }
  return -1;
}

/** イベントハンドラを、値の末尾まで潰す。 */
function maskEvents(code: string, event = EVENT_ATTR): string {
  let out = "";
  let pos = 0;
  let unclosed = 0;
  event.lastIndex = 0;
  for (let m = event.exec(code); m; m = event.exec(code)) {
    let end = event.lastIndex;
    if (m[0].endsWith("{")) {
      const open = end - 1;
      // 閉じない括弧は毎回末尾まで走査するので、壊れたソースで時間を使い切らないよう回数を限る。
      end = unclosed < UNCLOSED_SCAN_CAP ? braceEnd(code, open) : -1;
      if (end < 0) {
        unclosed++;
        // 字句を読み違えた場合に備え、浅い括弧だけは単純に数えて閉じる。
        BALANCED.lastIndex = open;
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- sticky で開始位置を固定し、内側の括弧は 1 段のみ、通常文字は括弧を含まない
        if (!BALANCED.test(code)) continue;
        end = BALANCED.lastIndex;
      }
      event.lastIndex = end;
    }
    out += code.slice(pos, m.index) + blank(code.slice(m.index, end));
    pos = end;
  }
  return out + code.slice(pos);
}

// 空白とコメント。
const GAP = String.raw`(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n]*[\r\n])*`;
// 算出プロパティ名の [ から文字列の直前まで (括弧で包んだものも含む)。
const COMPUTED_OPEN = String.raw`\[${GAP}(?:\(${GAP})*`;
// { onClick: ... } / { "onClick": ... } / { ["onClick"]: ... } / { async onClick(...) { ... } } のキーと直後の記号。
// 文字列の中をキーと誤認しないよう、キーでない 1 行の文字列は 2 番目以降の選択肢で読み飛ばす。
const EVENT_PROPERTY = new RegExp(
  `(?=["']?on|async|\\*|\\[)(?<=[{,]${GAP})(?:async(?:\\s+|(?=\\[)))?(?:\\*\\s*)?` +
    `(?:(on[\\p{L}\\p{N}_$]*)|"(on[^"\\\\\\r\\n]*)"|'(on[^'\\\\\\r\\n]*)'` +
    `|${COMPUTED_OPEN}(?:"(on[^"\\\\\\r\\n]*)"|'(on[^'\\\\\\r\\n]*)'|\`(on[^\`\\\\$\\r\\n]*)\`)${GAP}(?:\\)${GAP})*\\])${GAP}[:(]` +
    `|(?<![\\p{L}\\p{N}_])(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'(?:\\\\.|[^'\\\\\\r\\n])*')`,
  "gu"
);
const METHOD_BODY = /\s*(?::[^={};,()]*)?\{/y;

/** オブジェクトリテラルのイベントハンドラを、構文木を使わずに値やメソッド本体の末尾まで潰す。 */
function maskEventProperties(code: string): string {
  let out = "";
  let pos = 0;
  let unclosed = 0;
  EVENT_PROPERTY.lastIndex = 0;
  for (let m = EVENT_PROPERTY.exec(code); m; m = EVENT_PROPERTY.exec(code)) {
    const name = m.slice(1).find(Boolean);
    if (!name || !isJsxEventName(name)) continue;
    const next = EVENT_PROPERTY.lastIndex;
    let end = braceEnd(code, next - 1);
    if (end >= 0 && m[0].endsWith("(")) {
      METHOD_BODY.lastIndex = end;
      if (!METHOD_BODY.test(code)) continue; // メソッド定義ではなく、ただの呼び出し
      end = braceEnd(code, METHOD_BODY.lastIndex - 1);
    }
    if (end < 0) {
      // 閉じない括弧は毎回末尾まで走査するので、回数を限る。
      if (++unclosed >= UNCLOSED_SCAN_CAP) break;
      continue;
    }
    out += code.slice(pos, m.index) + blank(code.slice(m.index, end));
    pos = EVENT_PROPERTY.lastIndex = end;
  }
  return out + code.slice(pos);
}

/** イベントハンドラの値を潰し、束縛属性の値は中の文字列リテラルだけにする。 */
function maskAttributes(code: string, event = EVENT_ATTR): string {
  return maskEvents(code, event).replace(BOUND_ATTR, (_, name: string, value: string) =>
    name + "\0" + literalsOnly(value.slice(1, -1)) + "\0");
}

// 式の中にマークアップがある場合は、その表示テキストを残すため対象から外す (フラグメント <>...</> も含む)。
const EXPRESSION = /\{(?![^{}]*<\/?[\p{L}>])[^{}]*\}/gu;
const markupTag = (start: string) =>
  new RegExp(`<\\/?${start}(?:${QUOTED}|${BRACED}|[^<>"'\`{}])*>`, "gu");
const tagName = (start: string) => new RegExp(`<\\/?${start}[\\p{L}\\p{M}\\p{N}_$:.-]*`, "gu");
// HTML のタグ名は ASCII で始まる (<保存> は地の文)。JSX の部品名は Unicode でも始まる。
const HTML_TAG = [markupTag("[A-Za-z]"), tagName("[A-Za-z]")];
const JSX_TAG = [markupTag("[\\p{L}_$]"), tagName("[\\p{L}_$]")];

/** 地の文に混じるタグから、タグ名と属性名を潰す (属性値は残す)。 */
function maskTags(text: string, [tag, name] = HTML_TAG): string {
  return text.replace(tag, literalsOnly).replace(name, blank);
}

function markdownText(content: string, mdx: boolean, ast: boolean): string {
  let code = content.replace(/<!--[\s\S]*?-->/g, blank);
  if (mdx) {
    // ESM ブロックは空行で終わる。
    code = code.replace(
      /^(?:import\s+(?:["'{*]|[\w$]+\s*(?:,|from\b))|export\s+(?:default|const|let|var|function|async|class|\{|\*))[\s\S]*?(?=\r?\n[ \t]*\r?\n|$(?![\s\S]))/gm,
      (block) => textRegions("block.tsx", block, ast)
    );
    code = maskAttributes(code).replace(EXPRESSION, literalsOnly);
  }
  return maskTags(maskAttributes(code), mdx ? JSX_TAG : HTML_TAG);
}

const TEMPLATE_KEYWORD =
  /^(?:if|unless|else|each|for|while|case|when|default|include|extends|block|append|prepend|mixin|doctype)$/;
const INDENTED_TAG = String.raw`[A-Za-z][\w-]*(?::[\w-]+)*`;
const PUG_HEAD = new RegExp(`(${INDENTED_TAG})?(?:[.#][\\w-]+)*(?:${PARENS})?`, "y");
const SLIM_HEAD = new RegExp(
  `(${INDENTED_TAG})?(?:[.#][\\w-]+)*(?:${PARENS}|${BRACED})?(?:[ \\t]+[\\w:@.-]+=(?:${QUOTED}|[^\\s"'\`]+))*`, "y"
);
const HAML_HEAD = new RegExp(`(%${INDENTED_TAG})?(?:[.#][\\w-]+)*(?:${BRACED}|${PARENS})*`, "y");

/** Pug / Slim / Haml。行頭のタグ・属性名・コードを潰し、地の文と文字列リテラルを残す。 */
function indentedText(content: string, lang: string): string {
  const haml = lang === "haml";
  const head = haml ? HAML_HEAD : lang === "slim" ? SLIM_HEAD : PUG_HEAD;
  const inline = (s: string) =>
    maskTags(s.replace(/#\{[^{}]*\}/g, literalsOnly).replace(/#\[[\w-]+/g, blank));
  let out = "";
  let pos = 0;
  // 字下げが続く間、丸ごとテキスト (p. や |) またはコメント・スクリプトとして扱う範囲。
  let block: { indent: number; text: boolean } | null = null;
  const take = (transform: (s: string) => string) => {
    const newline = content.indexOf("\n", pos);
    const end = newline < 0 ? content.length : newline + 1;
    out += transform(content.slice(pos, end));
    pos = end;
  };
  while (pos < content.length) {
    const indent = /^[ \t]*/.exec(content.slice(pos, pos + 1000))![0].length;
    const newline = content.indexOf("\n", pos);
    // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 行頭の固定文字列と文字クラスの単一反復、または固定語の検索のみ
    const line = content.slice(pos + indent, newline < 0 ? content.length : newline).trimEnd();
    if (!line) { take((s) => s); continue; }
    if (block && indent > block.indent) { take(block.text ? inline : blank); continue; }
    block = null;
    out += content.slice(pos, pos + indent);
    pos += indent;

    if (line.startsWith("//") || (lang !== "pug" && line.startsWith("/")) || line.startsWith("-#")) {
      block = { indent, text: false };
      take(blank);
    } else if (line.startsWith("|") || (lang === "slim" && line.startsWith("'"))) {
      block = { indent, text: true };
      take(inline);
    } else if (/^:[\w-]+/.test(line) || /^(?:javascript|css|scss|sass|coffee):$/.test(line)) {
      block = { indent, text: !/script|css|sass|coffee/.test(line) };
      take(blank);
    } else if (/^(?:[-=+]|[!&]=)/.test(line)) {
      take(literalsOnly);
    } else {
      while (true) {
        head.lastIndex = pos;
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- sticky で位置を固定し、タグ・属性の区切りと引用符を各反復の本文から除外
        const m = head.exec(content)!;
        out += literalsOnly(maskAttributes(m[0], haml ? HAML_EVENT_ATTR : EVENT_ATTR));
        pos += m[0].length;
        const end = content.indexOf("\n", pos);
        // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 行頭の空白列は単一反復、タグ名とキーワードは固定語のみ
        const rest = content.slice(pos, end < 0 ? content.length : end).trimEnd();
        if (!haml && rest.startsWith(": ") && m[0]) {
          // li: a Submit のような入れ子の省略記法。
          const gap = /^:[ \t]+/.exec(rest)![0].length;
          out += blank(content.slice(pos, pos + gap));
          pos += gap;
          continue;
        }
        if (rest === "." && lang === "pug") {
          block = { indent, text: !/^(?:script|style)$/.test(m[1] ?? "") };
        }
        const code = /^[!&]?=/.test(rest) || (!haml && TEMPLATE_KEYWORD.test(m[1] ?? ""));
        take(code ? literalsOnly : inline);
        break;
      }
    }
  }
  return out;
}

/** 文字列リテラルの中身の範囲。 */
function literalRanges(code: string): [number, number][] {
  return Array.from(code.matchAll(LITERAL), (m) => [m.index + 1, m.index + m[0].length - 1]);
}

const MODULE_KEYWORD = /(?<![\p{L}\p{N}_$.])(?:from|import|require)(?![\p{L}\p{N}_$])/gu;
const SPACES = /\s*/y;

/** モジュールパスになる文字列リテラルの開始引用符の位置 (import / export ... from / require( / import( の直後)。 */
function modulePathQuotes(code: string): Set<number> {
  const quotes = new Set<number>();
  // 空白とコメントを飛ばす。コメントが閉じていなければ末尾まで。
  const skipGap = (i: number): number => {
    while (true) {
      SPACES.lastIndex = i;
      SPACES.test(code);
      i = SPACES.lastIndex;
      const line = code.startsWith("//", i);
      if (!line && !code.startsWith("/*", i)) return i;
      const end = code.indexOf(line ? "\n" : "*/", i + 2);
      if (end < 0) return code.length;
      i = end + (line ? 1 : 2);
    }
  };
  MODULE_KEYWORD.lastIndex = 0;
  for (let m = MODULE_KEYWORD.exec(code); m; m = MODULE_KEYWORD.exec(code)) {
    let i = skipGap(MODULE_KEYWORD.lastIndex);
    if (m[0] !== "from" && code[i] === "(") {
      // import(("./a")) のように、パスをさらに括弧で包んでもよい。
      while (code[i] === "(") i = skipGap(i + 1);
    } else if (m[0] === "require") continue;
    if (/["'`]/.test(code[i] ?? "")) quotes.add(i);
    MODULE_KEYWORD.lastIndex = i;
  }
  return quotes;
}

/** TS/JS のテキスト範囲。コンパイラが無い場合と、構文解析に失敗した場合は null。 */
function compilerTextRanges(file: string, content: string): [number, number][] | null {
  const ts = optionalCompiler();
  if (!ts) return null;
  try {
    const ranges: [number, number][] = [];
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false);
    // 長い式の連結などで木が深くなるので、再帰せずに辿る。
    const stack: import("typescript").Node[] = [source];
    while (stack.length) {
      const node = stack.pop()!;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) continue;
      // イベントハンドラの中の文字列は画面に出ない。
      if (ts.isJsxAttribute(node) && isJsxEventName(node.name.getText(source))) continue;
      // {...{ onClick: () => ... }} や { onClick() { ... } } も同じ。
      if (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) {
        let name: import("typescript").Node = node.name;
        if (ts.isComputedPropertyName(name)) {
          // { ["onClick"]: ... } は文字列の名前と同じ。{ [onClick]: ... } は変数なので名前が分からない。
          name = name.expression;
          while (ts.isParenthesizedExpression(name)) name = name.expression;
          if (!ts.isStringLiteralLike(name)) name = node.name;
        }
        if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && isJsxEventName(name.text)) continue;
      }
      // require() / import() のパスも表示されない (import x = require("...") と型の import("...") を含む)。
      if (ts.isExternalModuleReference(node)) continue;
      const modulePath = ts.isImportTypeNode(node) ? node.argument
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require")) ? node.arguments[0] : null;
      if (ts.isJsxText(node)) ranges.push([node.pos, node.end]);
      else if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        ranges.push([node.getStart(source) + 1, node.end - 1]);
      }
      ts.forEachChild(node, (child) => { if (child !== modulePath) stack.push(child); });
    }
    return ranges;
  } catch {
    // パーサ自体も深い入れ子で RangeError を投げうる。
    return null;
  }
}

// 開始タグの名前・型引数・属性。属性値と式は潰してあるので、演算子や括弧を含むもの (a<b && c >) はタグではない。
const JSX_NAME = String.raw`[\p{L}_$][\p{L}\p{M}\p{N}_$:.-]*`;
const JSX_REST = String.raw`(?:<[^<>{}()]*>)?(?:[\s\0][\p{L}\p{M}\p{N}_$:.=\s\0-]*)?`;
const JSX_SELF_CLOSING = new RegExp(`<${JSX_NAME}${JSX_REST}/>`, "gu");
// 子要素と式を潰し終えた要素。フラグメント <>...</> は名前なしとして対応させる。
const JSX_ELEMENT = new RegExp(`<(?:(${JSX_NAME})${JSX_REST})?>([^<>{}]*)</\\1\\s*>`, "gu");
const JSX_SCAN_BUDGET = 20_000_000; // 走査する総文字数の目安

/** 構文木を使わない JSX テキスト範囲の近似。markup は属性値と式を潰したソース。 */
function jsxTextRanges(markup: string): [number, number][] {
  const ranges: [number, number][] = [];
  // 開始タグと終了タグが対になる要素を内側から順に潰し、その直下の地の文だけを集める。
  // 極端に深い入れ子で時間を使い切らないよう、回数を限る。
  const passes = Math.max(20, JSX_SCAN_BUDGET / (markup.length + 1));
  for (let pass = 0; pass < passes; pass++) {
    let next = markup.replace(JSX_SELF_CLOSING, blank).replace(
      JSX_ELEMENT,
      (element: string, _name: string | undefined, text: string, offset: number) => {
        const start = offset + element.lastIndexOf("</") - text.length;
        for (const part of text.matchAll(/[^\0]+/g)) {
          ranges.push([start + part.index, start + part.index + part[0].length]);
        }
        return blank(element);
      }
    );
    // 潰せる要素が無くなってから、最も内側の式を潰す。
    if (next === markup) next = markup.replace(/\{[^{}]*\}/g, blank);
    if (next === markup) break;
    markup = next;
  }
  return ranges;
}

/**
 * 表示テキストと文字列リテラル/属性値だけを残し、他を NUL で潰したソースを返す。
 * 改行は残すので、行番号は元のソースと一致する。ast が false なら TS/JS も構文解析せず近似する。
 */
export function textRegions(file: string, content: string, ast = true): string {
  const bare = BARE_TEXT_EXT.exec(file)?.[1].toLowerCase();
  if (bare === "txt") return content;
  if (bare === "md" || bare === "mdx") return markdownText(content, bare === "mdx", ast);
  if (bare) return indentedText(content, bare);

  const script = SCRIPT_EXTENSIONS.has(scriptExtension(file));
  let ranges = script && ast ? compilerTextRanges(file, content) : null;
  if (!ranges) {
    // コンパイラが無い環境・解析に失敗したファイル・解析数の上限を超えたファイル・他言語向けの近似。
    ranges = [];
    let code = content.replace(/<!--[\s\S]*?-->/g, blank);
    if (!LITERAL_ONLY_EXT.test(file)) {
      code = maskEvents(code);
      if (script) code = maskEventProperties(code);
      // script/style 内の比較演算子や、属性値・式の中の > をタグ終端と誤認しない。
      const markup = code
        .replace(/(<(script|style)\b[^>]*>)([\s\S]*?)(?=<\/\2\s*>)/gi, (_, open, _tag, body) => open + blank(body))
        .replace(/=\s*(?:"[^"]*"|'[^']*')/g, blank)
        .replace(EXPRESSION, blank);
      if (script) ranges = jsxTextRanges(markup);
      else for (const m of markup.matchAll(/(?<!=)>([^<>]+)(?=<[/\p{L}!%?]|$)/gu)) {
        // 式を潰した跡は残さず、地の文だけを対象にする。
        for (const part of m[1].matchAll(/[^\0]+/g)) {
          const start = m.index + 1 + part.index;
          ranges.push([start, start + part[0].length]);
        }
      }
      code = maskAttributes(code);
    }
    const modulePaths = modulePathQuotes(code);
    for (const range of literalRanges(code)) {
      if (!modulePaths.has(range[0] - 1)) ranges.push(range);
    }
  }

  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  for (const [start, end] of ranges) {
    if (end <= pos) continue;
    out += blank(content.slice(pos, Math.max(pos, start))) + content.slice(Math.max(pos, start), end);
    pos = end;
  }
  return out + blank(content.slice(pos));
}

// inspector は textSnippet の空白を詰めて 120 文字で切る (末尾が空白なら 119 文字になる)。
const TRUNCATED_SNIPPET_LENGTH = 119;

/** textSnippet が単語の一部ではなく、独立したトークンとして現れるか。 */
export function includesTextToken(text: string, snippet: string): boolean {
  // 両方の空白を詰め、snippet 内の記号もそのまま文字列として探す。
  const body = snippet.replace(/\s+/g, " ");
  const source = text.replace(/\s+/g, " ");
  if (!body) return false;
  for (let at = source.indexOf(body); at >= 0; at = source.indexOf(body, at + 1)) {
    const end = at + body.length;
    // サロゲートペアも含め、境界の前後それぞれ 1 文字だけを判定する。
    if (/[\p{L}\p{M}\p{N}_]$/u.test(source.slice(Math.max(0, at - 2), at))) continue;
    // 切り詰められた snippet は単語の途中で終わりうる。
    if (snippet.length >= TRUNCATED_SNIPPET_LENGTH || !/^[\p{L}\p{M}\p{N}_]/u.test(source.slice(end, end + 2))) return true;
  }
  return false;
}

export function isComponentCall(file: string, content: string, line: number, lineText: string): boolean {
  if (!COMPONENT_EXTENSIONS.has(scriptExtension(file)) || !/<[A-Z]/.test(lineText)) return false;
  const ts = optionalCompiler();
  if (!ts) return false;
  try {
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
    const stack: import("typescript").Node[] = [source];
    while (stack.length) {
      const node = stack.pop()!;
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          source.getLineAndCharacterOfPosition(node.getStart(source)).line === line - 1 &&
          /^[A-Z]/.test(node.tagName.getText(source))) return true;
      ts.forEachChild(node, (child) => { stack.push(child); });
    }
  } catch {
    // 解析できないファイルは、コンポーネント呼び出しの根拠にしない。
  }
  return false;
}

export function clampLine(line: number, totalLines: number): number {
  const n = Math.trunc(line);
  if (totalLines <= 0) return Math.max(1, n);
  return Math.min(Math.max(1, n), totalLines);
}

/** textSnippet と同じ値が id や部品名にもある場合の、その種別。 */
export function nonTextKind(d: DomDescriptor, term: string): TermKind | undefined {
  return buildTerms({ ...d, textSnippet: undefined }).find((t) => t.term === term)?.kind;
}
