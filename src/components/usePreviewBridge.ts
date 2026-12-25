import { useCallback, useEffect, useRef } from "react";
import type { DescriptorAdapter, DomDescriptor, ComputedStyleSnapshot, ElementAncestor, InspectorRuntimeError } from "../lib/types.ts";
import { normalizePreviewPath } from "../lib/preview-path.ts";
import type { ScrollPosition } from "../lib/preview-sync.ts";

interface Options {
  /** プロキシURL (null ならプレビュー無し) */
  url: string;
  /** 選択モードを有効にするか */
  selectMode: boolean;
  /** 選択を受け取れるか (false なら uim:select を無視) */
  acceptSelect: boolean;
  onSelect?: (d: DomDescriptor) => void;
  /** iframe 内で Esc により選択モードが取り消された */
  onCancel?: () => void;
  /** キーボード移動で候補が変わった(スクリーンリーダー向けの短い説明用) */
  onCandidate?: (c: { tag: string; text: string }) => void;
  /** 選択モード開始時にこの iframe へフォーカスを移すか(2 ペインのうち片方だけ true にする) */
  focusOnSelect?: boolean;
  /** iframe 内のルートが変わった */
  onRoute?: (path: string) => void;
  onRuntimeError?: (error: InspectorRuntimeError) => void;
  onPong?: () => void;
  /** iframe 内の文書がスクロールした */
  onScroll?: (position: ScrollPosition) => void;
}

/** プレビュー URL の origin。算出できなければ null(送受信しない) */
function originOf(url: string): string | null {
  try {
    return url ? new URL(url, window.location.origin).origin : null;
  } catch {
    return null;
  }
}

const isScrollValue = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
/** classes の要素数の上限(異常に大きい length での長時間ループを避ける) */
const CLASSES_MAX = 1000;
const ADAPTERS: readonly string[] = ["dom", "cdp", "flutter", "android", "ios", "a11y"];
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** getter・継承ではなく、自身のデータプロパティの値だけを返す(読むたびに値が変わらない) */
function ownValue(o: object, key: string): unknown {
  const desc = Object.getOwnPropertyDescriptor(o, key);
  return desc && "value" in desc ? desc.value : undefined;
}

/** 文字列値だけの辞書。1 つでも文字列でなければ null */
function toStringMap(v: unknown): Record<string, string> | null {
  if (!isRecord(v)) return null;
  const out: Record<string, string> = Object.create(null);
  for (const key of Object.keys(v)) {
    const value = ownValue(v, key);
    if (!isString(value)) return null;
    out[key] = value;
  }
  return out;
}

function toRect(v: unknown): DomDescriptor["rect"] {
  if (!isRecord(v)) return undefined;
  const [x, y, width, height] = ["x", "y", "width", "height"].map((k) => ownValue(v, k));
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    return undefined;
  }
  return { x, y, width, height };
}

function toSource(v: unknown): DomDescriptor["source"] {
  if (!isRecord(v)) return undefined;
  const fileName = ownValue(v, "fileName");
  const lineNumber = ownValue(v, "lineNumber");
  const columnNumber = ownValue(v, "columnNumber");
  const approximate = ownValue(v, "approximate");
  if (!isString(fileName) || !isFiniteNumber(lineNumber)) return undefined;
  if (columnNumber !== undefined && !isFiniteNumber(columnNumber)) return undefined;
  if (approximate !== undefined && typeof approximate !== "boolean") return undefined;
  return {
    fileName, lineNumber,
    ...(columnNumber === undefined ? {} : { columnNumber }),
    ...(approximate === undefined ? {} : { approximate }),
  };
}

function toVue(v: unknown): DomDescriptor["vue"] {
  if (!isRecord(v)) return undefined;
  const framework = ownValue(v, "framework");
  const name = ownValue(v, "name");
  if (!isString(framework) || !isString(name)) return undefined;
  const result: NonNullable<DomDescriptor["vue"]> = { framework, name };
  const rawProps = ownValue(v, "props");
  if (isRecord(rawProps)) {
    const props: Record<string, string | number | boolean | null> = Object.create(null);
    for (const key of Object.keys(rawProps)) {
      const value = ownValue(rawProps, key);
      if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
        props[key] = value as string | number | boolean | null;
      }
    }
    result.props = props;
  }
  return result;
}

function toSvelte(v: unknown): DomDescriptor["svelte"] {
  if (!isRecord(v)) return undefined;
  const framework = ownValue(v, "framework");
  if (!isString(framework)) return undefined;
  const result: NonNullable<DomDescriptor["svelte"]> = { framework };
  const rawSource = ownValue(v, "source");
  if (isRecord(rawSource)) {
    const source: NonNullable<NonNullable<DomDescriptor["svelte"]>["source"]> = {};
    const fileName = ownValue(rawSource, "fileName");
    const lineNumber = ownValue(rawSource, "lineNumber");
    const columnNumber = ownValue(rawSource, "columnNumber");
    if (isString(fileName)) source.fileName = fileName;
    if (isFiniteNumber(lineNumber)) source.lineNumber = lineNumber;
    if (isFiniteNumber(columnNumber)) source.columnNumber = columnNumber;
    result.source = source;
  }
  return result;
}

const isOptionalString = (v: unknown) => v === undefined || isString(v);

/**
 * uim:select の payload を検証する。対象アプリのスクリプトも同じ origin から送れるので、
 * 画面がそのまま描画する値の型が違えば受け付けない(描画時に例外になる)。
 * source は補助情報で、Svelte では欠けた値が正規に届くため、不完全なら source だけを捨てる。
 */
function parseStyles(v: unknown) {
  if (!isRecord(v)) return;
  const styles: ComputedStyleSnapshot = {};
  for (const key of ["width", "height", "display", "fontSize", "fontWeight", "color",
    "backgroundColor", "padding", "margin", "borderRadius", "gap"] as const) {
    const value = ownValue(v, key);
    if (isString(value) && value.length <= 256) styles[key] = value;
  }
  const ratio = ownValue(v, "contrastRatio");
  const pass = ownValue(v, "contrastPassAA");
  if (isFiniteNumber(ratio) && ratio >= 1 && ratio <= 21) styles.contrastRatio = ratio;
  if (typeof pass === "boolean") styles.contrastPassAA = pass;
  return Object.keys(styles).length ? styles : undefined;
}

function parseAncestors(v: unknown) {
  if (!Array.isArray(v) || v.length > 6) return;
  const ancestors: ElementAncestor[] = [];
  for (let i = 0; i < v.length; i++) {
    const item = ownValue(v, String(i));
    if (!isRecord(item)) return;
    const tag = ownValue(item, "tag");
    const domPath = ownValue(item, "domPath");
    const raw = ownValue(item, "classes");
    if (!isString(tag) || tag.length > 128 || !isString(domPath) || domPath.length > 2048 ||
        !Array.isArray(raw) || raw.length > 5) return;
    const ancestor: ElementAncestor = { tag, domPath, classes: [] };
    for (let j = 0; j < raw.length; j++) {
      const name = ownValue(raw, String(j));
      if (!isString(name) || name.length > 256) return;
      ancestor.classes.push(name);
    }
    for (const key of ["id", "componentName"] as const) {
      const value = ownValue(item, key);
      if (isString(value) && value.length <= 256) ancestor[key] = value;
    }
    ancestors.push(ancestor);
  }
  return ancestors;
}

function parseRuntimeError(v: unknown): InspectorRuntimeError | undefined {
  if (!isRecord(v)) return;
  const kind = ownValue(v, "kind");
  const message = ownValue(v, "message");
  const timestamp = ownValue(v, "timestamp");
  if ((kind !== "error" && kind !== "hmr" && kind !== "unhandledrejection") ||
      !isString(message) || !isScrollValue(timestamp)) return;
  const error: InspectorRuntimeError = { kind, message: stripUnsafeText(message.slice(0, 2048)), timestamp };
  const source = ownValue(v, "source");
  const line = ownValue(v, "line");
  if (isString(source)) error.source = stripUnsafeText(source.slice(0, 512));
  if (isScrollValue(line) && Number.isSafeInteger(line)) error.line = line;
  if (error.message) return error;
}

function parseDescriptor(v: unknown): DomDescriptor | null {
  if (!isRecord(v)) return null;
  const { tag, classes: rawClasses, attrs: rawAttrs, domPath, id, textSnippet } = v;
  if (!isString(tag) || !isString(domPath)) return null;
  if (!Array.isArray(rawClasses) || !isRecord(rawAttrs)) return null;
  if (!isOptionalString(id) || !isOptionalString(textSnippet)) return null;
  // 受信した配列・オブジェクトは自身のプロパティでメソッドを潰せるので、検証しながら詰め替える
  const length = rawClasses.length;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > CLASSES_MAX) {
    return null;
  }
  const classes: string[] = [];
  for (let i = 0; i < length; i++) {
    const c: unknown = rawClasses[i];
    if (!isString(c)) return null;
    classes.push(c);
  }
  const attrs: Record<string, string> = Object.create(null);
  for (const key of Object.keys(rawAttrs)) {
    const value = rawAttrs[key];
    if (!isString(value)) return null;
    attrs[key] = value;
  }
  const descriptor: DomDescriptor = { tag, classes, attrs, domPath };
  if (id !== undefined) descriptor.id = id as string;
  if (textSnippet !== undefined) descriptor.textSnippet = textSnippet as string;
  const styles = parseStyles(ownValue(v, "styles"));
  if (styles) descriptor.styles = styles;
  const ancestors = parseAncestors(ownValue(v, "ancestors"));
  if (ancestors) descriptor.ancestors = ancestors;
  const rect = toRect(ownValue(v, "rect"));
  if (rect) descriptor.rect = rect;
  const source = toSource(ownValue(v, "source"));
  if (source) descriptor.source = source;
  const vue = toVue(ownValue(v, "vue"));
  if (vue) descriptor.vue = vue;
  const svelte = toSvelte(ownValue(v, "svelte"));
  if (svelte) descriptor.svelte = svelte;
  const hints = toStringMap(ownValue(v, "hints"));
  if (hints) descriptor.hints = hints;
  const adapter = ownValue(v, "adapter");
  if (isString(adapter) && ADAPTERS.includes(adapter)) descriptor.adapter = adapter as DescriptorAdapter;
  const widgetType = ownValue(v, "widgetType");
  if (isString(widgetType)) descriptor.widgetType = widgetType;
  const accessibilityId = ownValue(v, "accessibilityId");
  if (isString(accessibilityId)) descriptor.accessibilityId = accessibilityId;
  return descriptor;
}

/** 選択確定/取消後に Chat の指示入力欄へフォーカスを戻す。入力欄が有効になるのを短く待つ。 */
function restoreFocusToChat(): () => void {
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const attempt = () => {
    timer = null;
    const ta = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="編集指示"]'
    );
    if (ta && !ta.disabled) {
      ta.focus();
      return;
    }
    if (++tries < 8) {
      timer = setTimeout(attempt, 50);
      return;
    }
    // 要素未選択のまま取り消した場合は「要素を選択」ボタンへ戻す
    document
      .querySelector<HTMLElement>("[data-uim-select-button]")
      ?.focus();
  };
  timer = setTimeout(attempt, 0);
  return () => {
    if (timer != null) clearTimeout(timer);
    timer = null;
  };
}

/** 候補テキストから制御文字・双方向制御文字を除く(読み上げ領域・表示の汚染防止) */
function stripUnsafeText(v: string): string {
  return v
    .replace(
      // 制御文字(改行・タブ U+0009-000D は単語区切りとして残す)、ALM(U+061C)、ゼロ幅・方向マーク(U+200B-200F)、
      // 埋め込み/上書き(U+202A-202E)、不可視演算子・方向分離(U+2060-206F)、BOM(U+FEFF)
      /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g,
      ""
    )
    // \s は U+FEFF にも一致するので、不可視文字の除去の後で空白を正規化する
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * iframe(対象プロキシ) との postMessage ブリッジ。
 * - uim:select を受信して onSelect に渡す
 * - 選択モードを iframe に通知 (HMR 再読込後も維持するため定期送信)
 * - ルート・スクロールの通知を受け取り、同期の指示を送る
 * 送信先 origin は常にプレビューの origin に固定する("*" は使わない)。
 */
export function usePreviewBridge({
  url,
  selectMode,
  acceptSelect,
  onSelect,
  onCancel,
  onCandidate,
  focusOnSelect = true,
  onRoute,
  onRuntimeError,
  onPong,
  onScroll,
}: Options) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const pendingSelectPathRef = useRef<string | null>(null);
  const selectPathTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPendingSelectPath = useCallback(() => {
    pendingSelectPathRef.current = null;
    if (selectPathTimer.current !== null) clearTimeout(selectPathTimer.current);
    selectPathTimer.current = null;
  }, []);
  useEffect(() => clearPendingSelectPath, [url, acceptSelect, clearPendingSelectPath]);

  const urlRef = useRef(url);
  urlRef.current = url;
  const onRouteRef = useRef(onRoute);
  onRouteRef.current = onRoute;
  const onScrollRef = useRef(onScroll);
  onScrollRef.current = onScroll;

  // 選択モードに入った瞬間にキーボード操作を続けられるよう iframe へフォーカスを移す
  const wasSelectMode = useRef(false);
  const selectModeRef = useRef(selectMode);
  selectModeRef.current = selectMode;
  const cancelRestoreRef = useRef<(() => void) | null>(null);
  const startRestore = () => {
    cancelRestoreRef.current?.();
    cancelRestoreRef.current = restoreFocusToChat();
  };
  useEffect(
    () => () => {
      cancelRestoreRef.current?.();
      cancelRestoreRef.current = null;
    },
    []
  );
  useEffect(() => {
    if (selectMode && !wasSelectMode.current) {
      // 新しい選択開始: 前回の取消・確定に伴うフォーカス復帰を取り消す
      cancelRestoreRef.current?.();
      cancelRestoreRef.current = null;
      if (focusOnSelect) {
        const iframe = iframeRef.current;
        iframe?.focus();
        iframe?.contentWindow?.focus();
      }
    }
    wasSelectMode.current = selectMode;
  }, [selectMode]);

  useEffect(() => {
    // プレビュー iframe の期待 origin(before/after プロキシの origin) を算出
    const expectedOrigin = originOf(url);
    function handler(e: MessageEvent) {
      // origin 不一致(および origin 不明)のメッセージは無視
      if (!expectedOrigin || e.origin !== expectedOrigin) return;
      // source が現在の iframe.contentWindow と厳密一致するものだけ受理(未マウント・null は拒否)
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || e.source !== frameWindow) return;
      const d = e.data || {};
      if (d.type === "uim:pong") {
        onPong?.();
        return;
      }
      if (d.type === "uim:route") {
        // 対象アプリのスクリプトも同じ origin から送れるので、内容は必ず検証する
        if (typeof d.path !== "string" || !d.path.startsWith("/")) return;
        const route = normalizePreviewPath(d.path);
        if (!route.error) onRouteRef.current?.(route.path);
        return;
      }
      if (d.type === "uim:scroll") {
        if (isScrollValue(d.x) && isScrollValue(d.y)) {
          onScrollRef.current?.({ x: d.x, y: d.y });
        }
        return;
      }
      if (d.type === "uim:runtime-error") {
        const error = parseRuntimeError(d.payload);
        if (error) onRuntimeError?.(error);
        return;
      }
      if (!acceptSelect) return;
      // 選択モードを抜けた後に遅れて届いた選択は確定しない
      if ((d.type === "uim:select" && selectModeRef.current) || d.type === "uim:selected") {
        const descriptor = parseDescriptor(d.payload);
        if (!descriptor) return;
        if (d.type === "uim:selected") {
          const pending = pendingSelectPathRef.current;
          if (pending === null || descriptor.domPath !== pending) return;
          clearPendingSelectPath();
        }
        onSelect?.(descriptor);
        startRestore();
      } else if (d.type === "uim:cancel" && selectModeRef.current) {
        onCancel?.();
        startRestore();
      } else if (
        d.type === "uim:hover-candidate" &&
        selectModeRef.current &&
        typeof d.tag === "string" &&
        typeof d.text === "string"
      ) {
        onCandidate?.({
          tag: stripUnsafeText(d.tag).slice(0, 32),
          text: stripUnsafeText(d.text).slice(0, 80),
        });
      }
    }
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [acceptSelect, onSelect, onCancel, onCandidate, onRuntimeError, onPong, url, clearPendingSelectPath]);

  useEffect(() => {
    const targetOrigin = originOf(url);
    const send = () => {
      if (!targetOrigin) return;
      iframeRef.current?.contentWindow?.postMessage(
        { type: "uim:setEnabled", value: selectMode },
        targetOrigin
      );
    };
    send();
    const t = setInterval(send, 1000);
    return () => clearInterval(t);
  }, [selectMode, url]);

  const post = useCallback((message: Record<string, unknown>) => {
    const targetOrigin = originOf(urlRef.current);
    if (!targetOrigin) return;
    iframeRef.current?.contentWindow?.postMessage(message, targetOrigin);
  }, []);
  const navigate = useCallback(
    (path: string) => {
      const route = normalizePreviewPath(path);
      if (!route.error) post({ type: "uim:navigate", path: route.path });
    },
    [post]
  );
  const scrollTo = useCallback(
    ({ x, y }: ScrollPosition) => post({ type: "uim:scrollTo", x, y }),
    [post]
  );

  const ping = useCallback(() => post({ type: "uim:ping" }), [post]);
  const selectPath = useCallback((domPath: string) => {
    clearPendingSelectPath();
    pendingSelectPathRef.current = domPath;
    selectPathTimer.current = setTimeout(clearPendingSelectPath, 3000);
    post({ type: "uim:select-path", domPath });
  }, [post, clearPendingSelectPath]);
  const highlight = useCallback((domPath: string) => post({ type: "uim:highlight", domPath }), [post]);
  return { iframeRef, navigate, scrollTo, ping, selectPath, highlight };
}
