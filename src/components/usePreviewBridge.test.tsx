// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, cleanup, act } from "@testing-library/react";
import { usePreviewBridge as useRealBridge } from "./usePreviewBridge";
import type { DomDescriptor } from "../lib/types";

const EXPECTED_ORIGIN = "http://preview.test:5174";
const EVIL_ORIGIN = "http://evil.test";

// 受理には「iframe.contentWindow と source が厳密一致」が必要。既定では共有 iframe を使う。
const sharedIframe = document.createElement("iframe");
document.body.appendChild(sharedIframe);

function usePreviewBridge(opts: Parameters<typeof useRealBridge>[0]) {
  const r = useRealBridge(opts);
  const ref = r.iframeRef as { current: HTMLIFrameElement | null };
  if (!ref.current) ref.current = sharedIframe;
  return r;
}

function dispatchMessage(
  origin: string,
  data: unknown,
  source: MessageEventSource | null = sharedIframe.contentWindow
) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { origin, data, source })
    );
  });
}

const PAYLOAD: DomDescriptor = {
  tag: "div",
  id: "hero",
  classes: ["title"],
  attrs: {},
  textSnippet: "Hello",
  domPath: "html>body>div",
};

describe("usePreviewBridge", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("期待originと異なる postMessage は無視し、onSelect は呼ばれない", () => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({
        url: EXPECTED_ORIGIN,
        selectMode: true,
        acceptSelect: true,
        onSelect,
      })
    );

    dispatchMessage(EVIL_ORIGIN, { type: "uim:select", payload: PAYLOAD });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("期待origin 一致の postMessage は onSelect に payload を渡す", () => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({
        url: EXPECTED_ORIGIN,
        selectMode: true,
        acceptSelect: true,
        onSelect,
      })
    );

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: PAYLOAD });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(PAYLOAD);
  });

  it("acceptSelect=false なら期待origin 一致でも onSelect は呼ばれない", () => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({
        url: EXPECTED_ORIGIN,
        selectMode: true,
        acceptSelect: false,
        onSelect,
      })
    );

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: PAYLOAD });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("type が uim:select 以外のメッセージは無視する", () => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({
        url: EXPECTED_ORIGIN,
        selectMode: true,
        acceptSelect: true,
        onSelect,
      })
    );

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:other", payload: PAYLOAD });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("selectMode 通知は期待 origin 宛に送り wildcard は使わない", () => {
    vi.useFakeTimers();
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessage = vi
      .spyOn(iframe.contentWindow!, "postMessage")
      .mockImplementation(() => {});
    const { result } = renderHook(() =>
      usePreviewBridge({
        url: EXPECTED_ORIGIN,
        selectMode: true,
        acceptSelect: true,
        onSelect: vi.fn(),
      })
    );

    (result.current.iframeRef as { current: HTMLIFrameElement | null }).current =
      iframe;
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(postMessage).toHaveBeenCalledWith(
      { type: "uim:setEnabled", value: true },
      EXPECTED_ORIGIN
    );
    expect(postMessage).not.toHaveBeenCalledWith(expect.anything(), "*");
  });

  it("selectMode 通知は origin を確定できない URL では送らない", () => {
    vi.useFakeTimers();
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    const postMessage = vi
      .spyOn(iframe.contentWindow!, "postMessage")
      .mockImplementation(() => {});
    const { result } = renderHook(() =>
      usePreviewBridge({
        url: "http://[invalid-url",
        selectMode: true,
        acceptSelect: true,
        onSelect: vi.fn(),
      })
    );

    (result.current.iframeRef as { current: HTMLIFrameElement | null }).current =
      iframe;
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(postMessage).not.toHaveBeenCalled();
  });

  describe("keyboard selection", () => {
    function mountWithIframe(initial: { selectMode: boolean }, extra = {}) {
      const iframe = document.createElement("iframe");
      document.body.appendChild(iframe);
      const props = { ...initial, ...extra };
      const hook = renderHook(
        (p: { selectMode: boolean }) =>
          usePreviewBridge({
            url: EXPECTED_ORIGIN,
            selectMode: p.selectMode,
            acceptSelect: true,
            onSelect: vi.fn(),
            ...extra,
          }),
        { initialProps: { selectMode: props.selectMode } }
      );
      (hook.result.current.iframeRef as { current: HTMLIFrameElement | null }).current =
        iframe;
      return { iframe, ...hook };
    }

    it("選択モードに入ると iframe と contentWindow にフォーカスを移す", () => {
      const { iframe, rerender } = mountWithIframe({ selectMode: false });
      const focus = vi.spyOn(iframe, "focus");
      const winFocus = vi.spyOn(iframe.contentWindow!, "focus");
      expect(focus).not.toHaveBeenCalled();
      rerender({ selectMode: true });
      expect(focus).toHaveBeenCalledTimes(1);
      expect(winFocus).toHaveBeenCalledTimes(1);
    });

    it("期待origin の uim:hover-candidate だけ onCandidate に渡す", () => {
      const onCandidate = vi.fn();
      const { iframe } = mountWithIframe({ selectMode: true }, { onCandidate });
      const src = iframe.contentWindow;
      dispatchMessage(EVIL_ORIGIN, { type: "uim:hover-candidate", tag: "h1", text: "x" }, src);
      expect(onCandidate).not.toHaveBeenCalled();
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:hover-candidate", tag: "h1", text: "サンプルアプリ" }, src);
      expect(onCandidate).toHaveBeenCalledWith({ tag: "h1", text: "サンプルアプリ" });
    });

    it("uim:cancel は onCancel を呼び、編集指示欄へフォーカスを戻す", () => {
      vi.useFakeTimers();
      const textarea = document.createElement("textarea");
      textarea.setAttribute("aria-label", "編集指示");
      document.body.appendChild(textarea);
      const onCancel = vi.fn();
      const { iframe } = mountWithIframe({ selectMode: true }, { onCancel });
      dispatchMessage(EVIL_ORIGIN, { type: "uim:cancel" }, iframe.contentWindow);
      expect(onCancel).not.toHaveBeenCalled();
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:cancel" }, iframe.contentWindow);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(textarea);
      textarea.remove();
    });

    it("選択確定後は編集指示欄が有効になるのを待ってフォーカスを戻す", () => {
      vi.useFakeTimers();
      const textarea = document.createElement("textarea");
      textarea.setAttribute("aria-label", "編集指示");
      textarea.disabled = true;
      document.body.appendChild(textarea);
      const { iframe } = mountWithIframe({ selectMode: true });
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: PAYLOAD }, iframe.contentWindow);
      setTimeout(() => {
        textarea.disabled = false;
      }, 60);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(document.activeElement).toBe(textarea);
      textarea.remove();
    });

    it("[1] source が null または別 window のメッセージは期待 origin でも無視する", () => {
      const onSelect = vi.fn();
      const onCancel = vi.fn();
      const onCandidate = vi.fn();
      const { iframe } = mountWithIframe({ selectMode: true }, { onSelect, onCancel, onCandidate });
      const other = document.createElement("iframe");
      document.body.appendChild(other);
      for (const src of [null, other.contentWindow, window]) {
        dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: PAYLOAD }, src);
        dispatchMessage(EXPECTED_ORIGIN, { type: "uim:cancel" }, src);
        dispatchMessage(EXPECTED_ORIGIN, { type: "uim:hover-candidate", tag: "h1", text: "x" }, src);
      }
      expect(onSelect).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
      expect(onCandidate).not.toHaveBeenCalled();
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: PAYLOAD }, iframe.contentWindow);
      expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it("[1] iframe 未マウントなら期待 origin でも受理しない", () => {
      const onSelect = vi.fn();
      const { result } = renderHook(() =>
        useRealBridge({ url: EXPECTED_ORIGIN, selectMode: true, acceptSelect: true, onSelect })
      );
      expect(result.current.iframeRef.current).toBeNull();
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: PAYLOAD }, null);
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: PAYLOAD }, window);
      expect(onSelect).not.toHaveBeenCalled();
    });

    it("[2] 選択モード外の uim:cancel / uim:hover-candidate は無視しフォーカスも動かさない", () => {
      vi.useFakeTimers();
      const textarea = document.createElement("textarea");
      textarea.setAttribute("aria-label", "編集指示");
      document.body.appendChild(textarea);
      const onCancel = vi.fn();
      const onCandidate = vi.fn();
      const { iframe, rerender } = mountWithIframe({ selectMode: true }, { onCancel, onCandidate });
      rerender({ selectMode: false });
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:cancel" }, iframe.contentWindow);
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:hover-candidate", tag: "h1", text: "x" }, iframe.contentWindow);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(onCancel).not.toHaveBeenCalled();
      expect(onCandidate).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(textarea);
      textarea.remove();
    });

    it("受信側でも改行・タブは空白 1 つにし、不可視文字だけを除く", () => {
      const onCandidate = vi.fn();
      const { iframe } = mountWithIframe({ selectMode: true }, { onCandidate });
      dispatchMessage(
        EXPECTED_ORIGIN,
        { type: "uim:hover-candidate", tag: "h1", text: "a\u061Cb\uFEFFc\td\ne" },
        iframe.contentWindow
      );
      expect(onCandidate).toHaveBeenCalledWith({ tag: "h1", text: "abc d e" });
    });

    it("選択モードを抜けた後に遅れて届いた uim:select は確定しない", () => {
      const onSelect = vi.fn();
      const { iframe, rerender } = mountWithIframe({ selectMode: true }, { onSelect });
      rerender({ selectMode: false });
      dispatchMessage(
        EXPECTED_ORIGIN,
        { type: "uim:select", payload: { tag: "h1", classes: [], attrs: {}, domPath: "html>body>h1" } },
        iframe.contentWindow
      );
      expect(onSelect).not.toHaveBeenCalled();
    });

    it("[6] 未選択 Esc 後に再選択すると古いフォーカス復帰タイマーは解除される", () => {
      vi.useFakeTimers();
      const btn = document.createElement("button");
      btn.setAttribute("data-uim-select-button", "");
      document.body.appendChild(btn);
      const ta = document.createElement("textarea");
      ta.setAttribute("aria-label", "編集指示");
      ta.disabled = true;
      document.body.appendChild(ta);
      const { iframe, rerender } = mountWithIframe({ selectMode: true });
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:cancel" }, iframe.contentWindow);
      rerender({ selectMode: false });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      rerender({ selectMode: true }); // 再選択
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(document.activeElement).not.toBe(btn);
      btn.remove();
      ta.remove();
    });

    it("[6] unmount 後はフォーカス復帰タイマーが動かない", () => {
      vi.useFakeTimers();
      const btn = document.createElement("button");
      btn.setAttribute("data-uim-select-button", "");
      document.body.appendChild(btn);
      const ta = document.createElement("textarea");
      ta.setAttribute("aria-label", "編集指示");
      ta.disabled = true;
      document.body.appendChild(ta);
      const { iframe, unmount } = mountWithIframe({ selectMode: true });
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:cancel" }, iframe.contentWindow);
      unmount();
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(document.activeElement).not.toBe(btn);
      btn.remove();
      ta.remove();
    });

    it("[7] 候補テキストの双方向制御文字・制御文字は受信側でも除去する", () => {
      const onCandidate = vi.fn();
      const { iframe } = mountWithIframe({ selectMode: true }, { onCandidate });
      dispatchMessage(
        EXPECTED_ORIGIN,
        { type: "uim:hover-candidate", tag: "h1\u202E", text: "a\u202Eb\u2066c\u200Fd\u0007e\u009Ff\u061Cg\u200Bh\uFEFFi" },
        iframe.contentWindow
      );
      expect(onCandidate).toHaveBeenCalledWith({ tag: "h1", text: "abcdefghi" });
    });
  });
});

describe("usePreviewBridge のルート・スクロール同期", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function setup() {
    const onRoute = vi.fn();
    const onScroll = vi.fn();
    const hook = renderHook(() =>
      usePreviewBridge({
        url: EXPECTED_ORIGIN,
        selectMode: false,
        acceptSelect: false,
        onRoute,
        onScroll,
      })
    );
    return { onRoute, onScroll, hook };
  }

  it("期待 origin からのルートとスクロールを受け取る", () => {
    const { onRoute, onScroll } = setup();

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:route", path: "/settings" });
    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:scroll", x: 0, y: 40 });

    expect(onRoute).toHaveBeenCalledWith("/settings");
    expect(onScroll).toHaveBeenCalledWith({ x: 0, y: 40 });
  });

  it("別 origin・別 source からの通知は無視する", () => {
    const { onRoute, onScroll } = setup();

    dispatchMessage(EVIL_ORIGIN, { type: "uim:route", path: "/x" });
    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:scroll", x: 0, y: 1 }, window);

    expect(onRoute).not.toHaveBeenCalled();
    expect(onScroll).not.toHaveBeenCalled();
  });

  it("外部 URL や不正な値は捨てる", () => {
    const { onRoute, onScroll } = setup();

    for (const path of ["//evil.test", "https://evil.test", "javascript:alert(1)", 1]) {
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:route", path });
    }
    for (const y of [-1, NaN, Infinity, "10"]) {
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:scroll", x: 0, y });
    }

    expect(onRoute).not.toHaveBeenCalled();
    expect(onScroll).not.toHaveBeenCalled();
  });

  it("指示はプレビューの origin を指定して送り、* は使わない", () => {
    const post = vi
      .spyOn(sharedIframe.contentWindow!, "postMessage")
      .mockImplementation(() => {});
    const { hook } = setup();

    hook.result.current.navigate("/a");
    hook.result.current.navigate("//evil.test");
    hook.result.current.scrollTo({ x: 1, y: 2 });

    const sync = post.mock.calls.filter(
      ([message]) => (message as { type: string }).type !== "uim:setEnabled"
    );
    expect(sync).toEqual([
      [{ type: "uim:navigate", path: "/a" }, EXPECTED_ORIGIN],
      [{ type: "uim:scrollTo", x: 1, y: 2 }, EXPECTED_ORIGIN],
    ]);
    expect(post.mock.calls.every((call) => (call[1] as unknown) !== "*")).toBe(true);
  });

  it.each([
    ["tag 以外が欠落", { tag: "div" }],
    ["classes が欠落", { ...PAYLOAD, classes: undefined }],
    ["classes が文字列", { ...PAYLOAD, classes: "title" }],
    ["classes の要素が数値", { ...PAYLOAD, classes: [1] }],
    ["attrs が欠落", { ...PAYLOAD, attrs: undefined }],
    ["attrs が null", { ...PAYLOAD, attrs: null }],
    ["attrs が配列", { ...PAYLOAD, attrs: [] }],
    ["attrs の値がオブジェクト", { ...PAYLOAD, attrs: { a: {} } }],
    ["domPath が欠落", { ...PAYLOAD, domPath: undefined }],
    ["tag が数値", { ...PAYLOAD, tag: 1 }],
    ["id がオブジェクト", { ...PAYLOAD, id: {} }],
    ["textSnippet がオブジェクト", { ...PAYLOAD, textSnippet: {} }],
    ["payload が文字列", "div"],
    ["payload が null", null],
  ])("不正な uim:select (%s) は無視する", (_label, payload) => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({ url: EXPECTED_ORIGIN, selectMode: true, acceptSelect: true, onSelect })
    );

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload });

    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each([
    ["fileName が欠落 (Svelte)", { fileName: undefined, lineNumber: 3 }],
    ["lineNumber が欠落", { fileName: "/a.svelte" }],
    ["approximate が不正", { fileName: "/a.tsx", lineNumber: 3, approximate: "true" }],
    ["source が文字列", "/a.svelte:3"],
  ])("source の%sなら source だけを捨てて選択する", (_label, source) => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({ url: EXPECTED_ORIGIN, selectMode: true, acceptSelect: true, onSelect })
    );

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: { ...PAYLOAD, source } });

    expect(onSelect).toHaveBeenCalledWith(PAYLOAD);
    expect(onSelect.mock.calls[0][0]).not.toHaveProperty("source");
  });

  it("classes の配列メソッドが自身のプロパティで潰されていても、素の配列へ詰め替えて受理する", () => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({ url: EXPECTED_ORIGIN, selectMode: true, acceptSelect: true, onSelect })
    );
    const classes = Object.assign(["a", "b"], { every: null, join: null, map: null });

    expect(() =>
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: { ...PAYLOAD, classes } })
    ).not.toThrow();

    expect(onSelect).toHaveBeenCalledTimes(1);
    const received = onSelect.mock.calls[0][0] as DomDescriptor;
    expect(Array.isArray(received.classes)).toBe(true);
    expect(received.classes).not.toBe(classes);
    expect(received.classes.join(" ")).toBe("a b");
  });

  it("attrs が hasOwnProperty 等を自身のプロパティで潰していても、素のオブジェクトへ詰め替える", () => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({ url: EXPECTED_ORIGIN, selectMode: true, acceptSelect: true, onSelect })
    );
    const attrs = JSON.parse('{"role":"button","hasOwnProperty":"x","__proto__":"y"}');
    const nulled = { role: "button", hasOwnProperty: null };

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: { ...PAYLOAD, attrs: nulled } });
    expect(onSelect).not.toHaveBeenCalled();

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: { ...PAYLOAD, attrs } });
    expect(onSelect).toHaveBeenCalledTimes(1);
    const received = onSelect.mock.calls[0][0] as DomDescriptor;
    expect(received.attrs).not.toBe(attrs);
    expect(Object.getPrototypeOf(received.attrs)).toBeNull();
    expect(received.attrs.role).toBe("button");
    expect(received.attrs.hasOwnProperty).toBe("x");
  });

  it("classes の length が異常に大きい配列は無視する", () => {
    const onSelect = vi.fn();
    renderHook(() =>
      usePreviewBridge({ url: EXPECTED_ORIGIN, selectMode: true, acceptSelect: true, onSelect })
    );
    const classes = ["a"];
    classes.length = 2 ** 31;

    dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: { ...PAYLOAD, classes } });

    expect(onSelect).not.toHaveBeenCalled();
  });

  describe("補助フィールドは 1 つずつ検証して新しいオブジェクトへ詰め替える", () => {
    function select(extra: Record<string, unknown>) {
      const onSelect = vi.fn();
      renderHook(() =>
        usePreviewBridge({ url: EXPECTED_ORIGIN, selectMode: true, acceptSelect: true, onSelect })
      );
      dispatchMessage(EXPECTED_ORIGIN, { type: "uim:select", payload: { ...PAYLOAD, ...extra } });
      expect(onSelect).toHaveBeenCalledTimes(1);
      return onSelect.mock.calls[0][0] as DomDescriptor;
    }

    it("正常な値は引き継がれ、同一参照ではない", () => {
      const rect = { x: 1, y: 2, width: 3, height: 4 };
      const source = { fileName: "/a.tsx", lineNumber: 5, columnNumber: 6, approximate: true };
      const vue = { framework: "vue", name: "Btn", props: { a: "s", b: 1, c: true, d: null } };
      const svelte = { framework: "svelte", source: { fileName: "/a.svelte", lineNumber: 2 } };
      const hints = { testId: "x" };
      const d = select({
        rect, source, vue, svelte, hints,
        adapter: "cdp", widgetType: "Button", accessibilityId: "ok",
      });

      expect(d.rect).toEqual(rect);
      expect(d.rect).not.toBe(rect);
      expect(d.source).toEqual(source);
      expect(d.source).not.toBe(source);
      expect(d.vue).toEqual(vue);
      expect(d.vue).not.toBe(vue);
      expect(d.vue?.props).not.toBe(vue.props);
      expect(d.svelte).toEqual(svelte);
      expect(d.svelte).not.toBe(svelte);
      expect(d.svelte?.source).not.toBe(svelte.source);
      expect({ ...d.hints }).toEqual(hints);
      expect(d.hints).not.toBe(hints);
      expect(Object.getPrototypeOf(d.hints)).toBeNull();
      expect(d.adapter).toBe("cdp");
      expect(d.widgetType).toBe("Button");
      expect(d.accessibilityId).toBe("ok");
    });

    it("型が合わないフィールドだけを捨てる(選択自体は成立する)", () => {
      const d = select({
        rect: { x: "1", y: 2, width: 3, height: 4 },
        source: { fileName: "/a", lineNumber: NaN },
        vue: { framework: "vue", name: 1 },
        svelte: { framework: 1 },
        hints: { a: 1 },
        adapter: "nope",
        widgetType: 1,
        accessibilityId: {},
      });

      for (const key of ["rect", "source", "vue", "svelte", "hints", "adapter", "widgetType", "accessibilityId"]) {
        expect(d).not.toHaveProperty(key);
      }
      expect(d.tag).toBe("div");
    });

    it("vue.props は string/number/boolean/null の値だけを残す", () => {
      const d = select({ vue: { framework: "vue", name: "B", props: { ok: 1, bad: {}, fn: undefined, nul: null } } });
      expect({ ...d.vue?.props }).toEqual({ ok: 1, nul: null });
      expect(Object.getPrototypeOf(d.vue?.props)).toBeNull();
    });

    it("source の getter は読まず、余分なキーは持ち越さない", () => {
      const getter = jest_like_getter();
      const d = select({ source: getter });
      expect(d).not.toHaveProperty("source");

      const d2 = select({ source: { fileName: "/a", lineNumber: 1, evil: "x", toJSON: null } });
      expect(d2.source).toEqual({ fileName: "/a", lineNumber: 1 });
      expect(Object.keys(d2.source as object)).toEqual(["fileName", "lineNumber"]);
    });

    function jest_like_getter() {
      const o: Record<string, unknown> = { lineNumber: 1 };
      Object.defineProperty(o, "fileName", { enumerable: true, get: () => "/a" });
      return o;
    }
  });
});

describe("uim:selected", () => {
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  function setup() {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    const { result } = renderHook(() => usePreviewBridge({
      url: EXPECTED_ORIGIN, selectMode: false, acceptSelect: true, onSelect,
    }));
    const reply = (domPath: string) => dispatchMessage(EXPECTED_ORIGIN, {
      type: "uim:selected", payload: { ...PAYLOAD, domPath },
    });
    return { onSelect, reply, selectPath: result.current.selectPath };
  }

  it("要求なし・不一致・重複の応答を無視し、一致した応答だけを一度受理する", () => {
    const { onSelect, reply, selectPath } = setup();
    reply("main");
    selectPath("main");
    reply("aside");
    expect(onSelect).not.toHaveBeenCalled();
    reply("main");
    reply("main");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith({ ...PAYLOAD, domPath: "main" });
  });

  it("最後の要求だけを3秒間待つ", () => {
    const { onSelect, reply, selectPath } = setup();
    selectPath("main");
    vi.advanceTimersByTime(2000);
    selectPath("aside");
    vi.advanceTimersByTime(1000);
    reply("main");
    reply("aside");
    expect(onSelect).toHaveBeenCalledTimes(1);
    selectPath("main");
    vi.advanceTimersByTime(3000);
    reply("main");
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});
