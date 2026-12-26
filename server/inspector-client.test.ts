// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { DomDescriptor } from "./lib/types.ts";

interface InspectorPayload {
  tag: string;
  id?: string;
  classes: string[];
  attrs: Record<string, string>;
  textSnippet?: string;
  domPath: string;
  source?: DomDescriptor["source"];
}

interface InspectorHelpers {
  isTrustedOrigin: (origin: string) => boolean;
  safeProps: (props: unknown) => Record<string, unknown> | undefined;
  textWithBoundaries: (el: Element, maxLen?: number) => string;
  getReactSource: (el: Element) => NonNullable<InspectorPayload["source"]> | null;
  describe: (el: Element) => InspectorPayload;
  isKeyboardCandidate: (el: Element) => boolean;
  getKeyboardCandidates: () => Element[];
  eventElement: (event: Event) => Element | null;
}

interface PostedMessage {
  message: unknown;
  targetOrigin: string;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
// プロキシは配信時に許可する親 origin を埋め込む(server/lib/proxy.ts)。テストでは
// dev の UI(clientPort 5173)を許可した状態を再現する。
const PARENT_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://[::1]:5173",
];
const inspectorSource = readFileSync(
  join(__dirname, "inspector-client.js"),
  "utf8"
).replace("/*__UIM_PARENT_ORIGINS__*/ []", JSON.stringify(PARENT_ORIGINS));

function loadInspector(referrer = "https://editor.example/projects/1"): {
  helpers: InspectorHelpers;
  messages: PostedMessage[];
  doc: Document;
  win: Window;
  dispatchParentMessage: (data: unknown, origin: string) => void;
} {
  document.body.innerHTML = "";
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const win = frame.contentWindow!;
  const doc = frame.contentDocument!;
  doc.head.innerHTML = "";
  doc.body.innerHTML = "";
  delete (win as typeof window & { __uimInspectorLoaded?: boolean })
    .__uimInspectorLoaded;
  Object.defineProperty(doc, "referrer", {
    configurable: true,
    value: referrer,
  });

  const messages: PostedMessage[] = [];
  const parentWindow = win.parent as Window & {
    postMessage: (message: unknown, targetOrigin: string) => void;
  };
  parentWindow.postMessage = (message: unknown, targetOrigin: string) => {
    messages.push({ message, targetOrigin });
  };

  const module = { exports: {} };
  const context = vm.createContext({
    Date,
    window: win,
    document: doc,
    URL,
    module,
    console,
    setTimeout,
    clearTimeout,
    ResizeObserver:
      typeof ResizeObserver === "undefined" ? undefined : ResizeObserver,
    MutationObserver,
    requestAnimationFrame: (callback: (time: number) => void) =>
      setTimeout(() => callback(Date.now()), 0),
  });

  vm.runInContext(inspectorSource, context, {
    filename: "server/inspector-client.js",
  });

  return {
    helpers: module.exports as InspectorHelpers,
    messages,
    doc,
    win,
    dispatchParentMessage: (data: unknown, origin: string) => {
      win.dispatchEvent(
        new MessageEvent("message", {
          data,
          origin,
          source: win.parent,
        })
      );
    },
  };
}

function stubVisibleRect(el: Element, index: number) {
  const left = index * 120;
  const top = index * 40;
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () =>
      ({
        x: left,
        y: top,
        left,
        top,
        right: left + 100,
        bottom: top + 24,
        width: 100,
        height: 24,
        toJSON: () => ({}),
      }) as DOMRect,
  });
}

function dispatchKey(
  _win: Window,
  doc: Document,
  key: string,
  init: KeyboardEventInit = {}
) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  doc.body.dispatchEvent(event);
  return event;
}

function withReactFiber(doc: Document, fiber: object) {
  return Object.assign(doc.createElement("button"), { "__reactFiber$test": fiber });
}

describe("React source extraction", () => {
  it("includes the first app frame from a React 19 stack in the descriptor", () => {
    const { helpers, doc } = loadInspector();
    const debugStack = new Error("react-stack-top-frame");
    debugStack.stack = [
      "Error: react-stack-top-frame",
      "    at jsxDEV (http://127.0.0.1:5174/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=123:250:14)",
      "    at async App (http://127.0.0.1:5174/src/App.tsx?t=123#hot:12:7)",
      "    at render (http://127.0.0.1:5174/src/main.tsx:25:3)",
    ].join("\n");
    const el = withReactFiber(doc, { _debugStack: debugStack });
    doc.body.appendChild(el);

    expect(helpers.describe(el).source).toEqual({
      fileName: "http://127.0.0.1:5174/src/App.tsx", lineNumber: 12, columnNumber: 7, approximate: true,
    });
  });

  it.each([
    ["App@http://localhost:5174/src/App.tsx:18:2", "http://localhost:5174/src/App.tsx", 2],
    ["@/src/App.tsx:18:2", "/src/App.tsx", 2],
    ["at /@fs//tmp/my app/App.tsx?t=123:18:2", "/@fs//tmp/my app/App.tsx", 2],
    ["at App (file:///tmp/my%20app/App.tsx#hot:18:2)", "file:///tmp/my%20app/App.tsx", 2],
    ["at App (C:\\Projects\\my app\\App.tsx:18:2)", "C:\\Projects\\my app\\App.tsx", 2],
    ["at http://[::1]:5174/src/App.tsx:18", "http://[::1]:5174/src/App.tsx", undefined],
    ["at /src/App.tsx:18:0", "/src/App.tsx", undefined],
    ["at http://localhost:5174/src/scheduler/Calendar.tsx:18:2", "http://localhost:5174/src/scheduler/Calendar.tsx", 2],
    ["at /src/react-dom-utils.tsx:18:2", "/src/react-dom-utils.tsx", 2],
    ["at /src/inspector-client.tsx:18:2", "/src/inspector-client.tsx", 2],
  ])("parses %s", (stack, fileName, columnNumber) => {
    const { helpers, doc } = loadInspector();
    const source = helpers.getReactSource(withReactFiber(doc, { _debugStack: stack }));

    expect(source && { ...source }).toStrictEqual({
      fileName, lineNumber: 18, approximate: true,
      ...(columnNumber === undefined ? {} : { columnNumber }),
    });
  });

  it("prefers legacy _debugSource before reading _debugStack", () => {
    const { helpers, doc } = loadInspector();
    const debugSource = { fileName: "/legacy/App.jsx", lineNumber: 4, columnNumber: 2 };
    const readStack = vi.fn(() => "at /src/App.tsx:18:2");
    const fiber = Object.defineProperty({ _debugSource: debugSource }, "_debugStack", { get: readStack });

    expect(helpers.getReactSource(withReactFiber(doc, fiber))).toEqual(debugSource);
    expect(readStack).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { _debugStack: { stack: 123 } },
    { _debugStack: "Error\nat /src/App.tsx:0:2\nat /src/App.tsx:9007199254740993:2" },
    { get _debugStack() { throw new Error("inaccessible _debugStack"); } },
    { _debugStack: new Proxy({}, { get() { throw new Error("inaccessible stack"); } }) },
  ])("falls back to the parent fiber when the child has no usable stack (%#)", child => {
    const { helpers, doc } = loadInspector();
    const fiber = Object.create(child, {
      return: { value: { _debugStack: "at /src/Parent.tsx:8:3" } },
    });

    expect(helpers.getReactSource(withReactFiber(doc, fiber))).toEqual({
      fileName: "/src/Parent.tsx", lineNumber: 8, columnNumber: 3, approximate: true,
    });
  });

  it("returns null when the stack has only internal and malformed frames", () => {
    const { helpers, doc } = loadInspector();
    const stack = [
      "at C:\\work\\node_modules\\pkg\\index.js:1:2",
      "at /.vite/deps/chunk.js:1:2",
      "at /@vite/client:1:2",
      "at /@react-refresh:1:2",
      "at http://localhost:5174/__uim/inspector.js:1:2",
      "at /__uim_inspector.js:1:2",
      "at node_modules/react/cjs/react-jsx-dev-runtime.js:1:2",
      "at /node_modules/react-dom/cjs/react-dom.development.js:1:2",
      "at /node_modules/scheduler/cjs/scheduler.development.js:1:2",
      "at <anonymous>:1:2",
      "fn@[native code]:1:2",
      "at webpack:///webpack/runtime/startup:1:2",
      "at node:internal/process/task_queues:1:2",
      "at http://localhost:5174",
      "at /src/App.tsx:unknown",
    ].join("\r\n");

    expect(helpers.getReactSource(withReactFiber(doc, { _debugStack: stack }))).toBeNull();
  });
});

describe("inspector-client helpers", () => {
  it("keeps the selected element payload backward-compatible", () => {
    const { helpers, doc } = loadInspector();
    doc.body.innerHTML = `
      <main>
        <button
          id="save"
          class="primary large"
          data-testid="save-button"
          data-component="ToolbarButton"
        >
          Save
          now
        </button>
      </main>
    `;

    const el = doc.querySelector("button");
    expect(el).not.toBeNull();

    const payload = helpers.describe(el!);
    expect(payload).toMatchObject({
      tag: "button",
      id: "save",
      classes: ["primary", "large"],
      attrs: {
        id: "save",
        class: "primary large",
        "data-testid": "save-button",
        "data-component": "ToolbarButton",
      },
      textSnippet: "Save now",
      domPath: "#save",
    });
    expect(Object.prototype.hasOwnProperty.call(payload, "source")).toBe(true);
  });

  it("reduces props to JSON-safe primitive values", () => {
    const { helpers } = loadInspector();
    const props: Record<string, unknown> = {
      label: "Save",
      count: 2,
      enabled: true,
      empty: null,
      onClick: () => {},
      nested: { value: "ignored" },
      proxied: new Proxy({ value: "ignored" }, {}),
    };
    Object.defineProperty(props, "throws", {
      enumerable: true,
      get() {
        throw new Error("unsafe getter");
      },
    });

    const safe = helpers.safeProps(props);
    expect(safe).toEqual({
      label: "Save",
      count: 2,
      enabled: true,
      empty: null,
    });
    expect(() => JSON.stringify(safe)).not.toThrow();
  });

  it("adds spaces at child element boundaries in text snippets", () => {
    const { helpers, doc } = loadInspector();
    doc.body.innerHTML = `
      <div id="label"><span>Hello</span><span>World</span><em>Again</em></div>
    `;

    const payload = helpers.describe(doc.querySelector("#label")!);
    expect(payload.textSnippet).toBe("Hello World Again");
  });

  it("excludes script, style, noscript, and template content from describe()", () => {
    const { helpers, doc } = loadInspector();
    doc.body.innerHTML = `<main><style>.a{color:red}</style><script>window.x=1</script><noscript>nojs</noscript><template>tpl</template><h1>見出し</h1></main>`;

    const payload = helpers.describe(doc.querySelector("main")!);
    expect(payload.textSnippet).toBe("見出し");
  });

  it("excludes hidden and aria-hidden child elements but still inspects a hidden root", () => {
    const { helpers, doc } = loadInspector();
    doc.body.innerHTML = `
      <section id="wrap">
        <span hidden>secret-hidden</span>
        <span aria-hidden="true">secret-aria</span>
        <p>可視テキスト</p>
      </section>
      <div id="self-hidden" hidden>ルート自身</div>
    `;

    expect(helpers.describe(doc.querySelector("#wrap")!).textSnippet).toBe(
      "可視テキスト"
    );
    expect(helpers.describe(doc.querySelector("#self-hidden")!).textSnippet).toBe(
      "ルート自身"
    );
  });

  it("stops collecting text near maxLen for large elements", () => {
    const { helpers, doc } = loadInspector();
    const container = doc.createElement("div");
    for (let i = 0; i < 200; i++) {
      const p = doc.createElement("p");
      p.textContent = "abcdefghij";
      container.appendChild(p);
    }
    doc.body.appendChild(container);

    const defaultText = helpers.textWithBoundaries(container);
    expect(defaultText.length).toBeLessThanOrEqual(256);
    expect(defaultText.length).toBeGreaterThan(0);

    const customText = helpers.textWithBoundaries(container, 40);
    expect(customText.length).toBeLessThanOrEqual(40);
    expect(customText.length).toBeGreaterThan(0);
  });

  it("applies maxLen to normalized text so leading whitespace does not hide headings", () => {
    const { helpers, doc } = loadInspector();
    doc.body.innerHTML = `<main>${" ".repeat(300)}<h1>Unique heading</h1></main>`;

    const payload = helpers.describe(doc.querySelector("main")!);
    expect(payload.textSnippet).toBe("Unique heading");
  });

  it("uses the innermost composed-path element inside open shadow DOM", () => {
    const { helpers, doc } = loadInspector();
    const host = doc.createElement("preview-card");
    const shadow = host.attachShadow({ mode: "open" });
    const button = doc.createElement("button");
    button.textContent = "Shadow action";
    shadow.appendChild(button);
    doc.body.appendChild(host);

    const event = {
      target: host,
      composedPath: () => [button, shadow, host, doc.body, doc, doc.defaultView],
    } as unknown as Event;

    expect(helpers.eventElement(event)).toBe(button);
  });

  it("includes visible controls in open shadow roots for keyboard selection", () => {
    const { helpers, doc } = loadInspector();
    const host = doc.createElement("preview-card");
    const shadow = host.attachShadow({ mode: "open" });
    const button = doc.createElement("button");
    button.textContent = "Shadow action";
    stubVisibleRect(button, 0);
    shadow.appendChild(button);
    doc.body.appendChild(host);

    expect(helpers.getKeyboardCandidates()).toContain(button);
  });

  it("trusts only the embedded UI origins", () => {
    const { helpers } = loadInspector();

    expect(helpers.isTrustedOrigin("http://localhost:5173")).toBe(true);
    expect(helpers.isTrustedOrigin("http://127.0.0.1:5173")).toBe(true);
    expect(helpers.isTrustedOrigin("http://[::1]:5173")).toBe(true);
    expect(helpers.isTrustedOrigin("http://app.localhost:5173")).toBe(false);
    expect(helpers.isTrustedOrigin("http://localhost:6100")).toBe(false);
    expect(helpers.isTrustedOrigin("https://localhost:5173")).toBe(false);
    expect(helpers.isTrustedOrigin("https://evil.com")).toBe(false);
    expect(helpers.isTrustedOrigin("http://localhost.evil.com")).toBe(false);
    expect(helpers.isTrustedOrigin("not a url")).toBe(false);
  });

  it("does not post ready from document.referrer or wildcard before trust is established", () => {
    const { messages } = loadInspector(
      "https://editor.example/projects/1?preview=1"
    );

    expect(messages).toEqual([]);
  });

  it("rejects inbound messages from non-localhost parent origins", () => {
    const { doc, dispatchParentMessage, messages } = loadInspector();

    dispatchParentMessage(
      { type: "uim:previewCss", css: "body { color: red; }" },
      "https://evil.com"
    );

    expect(doc.querySelector("#uim-preview-style")).toBeNull();
    expect(messages).toEqual([]);
  });

  it("uses the first trusted parent origin for outbound messages", () => {
    const { dispatchParentMessage, messages } = loadInspector();

    dispatchParentMessage({ type: "uim:ping" }, "http://localhost:5173");
    dispatchParentMessage({ type: "uim:ping" }, "http://127.0.0.1:5173");

    expect(messages).toEqual([
      {
        message: { type: "uim:ready" },
        targetOrigin: "http://localhost:5173",
      },
      {
        message: { type: "uim:pong" },
        targetOrigin: "http://localhost:5173",
      },
    ]);
  });

  it("selects keyboard candidates when selection mode is enabled", () => {
    const { doc, win, dispatchParentMessage, messages } = loadInspector();
    doc.body.innerHTML = `
      <button id="first">First</button>
      <button id="second">Second</button>
      <button id="third">Third</button>
    `;
    Array.from(doc.querySelectorAll("button")).forEach(stubVisibleRect);

    dispatchParentMessage(
      { type: "uim:setEnabled", value: true },
      "http://localhost:5173"
    );
    messages.length = 0;

    expect(dispatchKey(win, doc, "ArrowRight").defaultPrevented).toBe(true);
    expect(dispatchKey(win, doc, "Enter").defaultPrevented).toBe(true);

    const selects = messages.filter(
      (m) => (m.message as { type: string }).type === "uim:select"
    );
    expect(selects).toHaveLength(1);
    expect(selects[0].targetOrigin).toBe("http://localhost:5173");
    expect(selects[0].message).toMatchObject({
      type: "uim:select",
      payload: { tag: "button", id: "second", textSnippet: "Second" },
    });
  });

  it("leaves keyboard events alone when selection mode is disabled", () => {
    const { doc, win, dispatchParentMessage, messages } = loadInspector();
    doc.body.innerHTML = `
      <button id="first">First</button>
      <button id="second">Second</button>
    `;
    Array.from(doc.querySelectorAll("button")).forEach(stubVisibleRect);

    dispatchParentMessage({ type: "uim:ping" }, "http://localhost:5173");
    messages.length = 0;

    expect(dispatchKey(win, doc, "ArrowRight").defaultPrevented).toBe(false);
    expect(dispatchKey(win, doc, "Enter").defaultPrevented).toBe(false);
    expect(messages).toEqual([]);
  });
});

describe("inspector overlay follows DOM mutations", () => {
  async function flushOverlayFollow() {
    await Promise.resolve();
    vi.runOnlyPendingTimers();
  }

  it("repositions after a text change and hides when the selected node is replaced", async () => {
    vi.useFakeTimers();
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    try {
      const { doc, dispatchParentMessage: send } = loadInspector();
      doc.body.innerHTML = `<button id="target">Target</button>`;
      const target = doc.querySelector("button")!;
      stubVisibleRect(target, 0);
      send({ type: "uim:setEnabled", value: true }, PARENT_ORIGINS[0]);
      vi.runOnlyPendingTimers();
      const overlay = doc.documentElement.lastElementChild as HTMLElement;
      expect(overlay.style.display).toBe("block");
      expect(overlay.style.top).toBe("0px");
      await flushOverlayFollow();

      stubVisibleRect(target, 2);
      (target.firstChild as Text).data = "Updated target";
      await flushOverlayFollow();
      expect(overlay.style.top).toBe("80px");

      target.replaceWith(target.cloneNode(true));
      await flushOverlayFollow();
      expect(overlay.style.display).toBe("none");
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      disconnect.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["class", "style"])("repositions after a %s attribute change", async (attribute) => {
    vi.useFakeTimers();
    try {
      const { doc, dispatchParentMessage: send } = loadInspector();
      const target = doc.createElement("button");
      doc.body.appendChild(target);
      stubVisibleRect(target, 0);
      send({ type: "uim:setEnabled", value: true }, PARENT_ORIGINS[0]);
      vi.runOnlyPendingTimers();
      const overlay = doc.documentElement.lastElementChild as HTMLElement;
      expect(overlay.style.top).toBe("0px");
      await flushOverlayFollow();

      stubVisibleRect(target, 2);
      if (attribute === "class") target.classList.add("shifted");
      else target.style.marginTop = "80px";
      await flushOverlayFollow();
      expect(overlay.style.top).toBe("80px");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["button", "nested host"])("hides after replacing the %s in open Shadow DOM", async (node) => {
    vi.useFakeTimers();
    try {
      const { doc, dispatchParentMessage: send } = loadInspector();
      const host = doc.body.appendChild(doc.createElement("div"));
      const outerRoot = host.attachShadow({ mode: "open" });
      const nestedHost = outerRoot.appendChild(doc.createElement("div"));
      const innerRoot = nestedHost.attachShadow({ mode: "open" });
      const target = innerRoot.appendChild(doc.createElement("button"));
      stubVisibleRect(target, 2);
      send({ type: "uim:setEnabled", value: true }, PARENT_ORIGINS[0]);
      target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, composed: true }));
      vi.runOnlyPendingTimers();
      const overlay = doc.documentElement.lastElementChild as HTMLElement;
      expect(overlay.style.display).toBe("block");
      expect(overlay.style.top).toBe("80px");
      await flushOverlayFollow();

      const replaced = node === "button" ? target : nestedHost;
      replaced.replaceWith(doc.createElement(replaced.localName));
      await flushOverlayFollow();
      expect(overlay.style.display).toBe("none");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides when document.body is replaced", async () => {
    vi.useFakeTimers();
    try {
      const { doc, dispatchParentMessage: send } = loadInspector();
      const target = doc.body.appendChild(doc.createElement("button"));
      stubVisibleRect(target, 0);
      send({ type: "uim:setEnabled", value: true }, PARENT_ORIGINS[0]);
      vi.runOnlyPendingTimers();
      const overlay = doc.documentElement.lastElementChild as HTMLElement;
      expect(overlay.style.display).toBe("block");
      await flushOverlayFollow();

      doc.body.replaceWith(doc.createElement("body"));
      await flushOverlayFollow();
      expect(overlay.style.display).toBe("none");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not schedule another overlay frame for changes to its own style", async () => {
    vi.useFakeTimers();
    try {
      const { doc, dispatchParentMessage: send } = loadInspector();
      const target = doc.body.appendChild(doc.createElement("button"));
      stubVisibleRect(target, 0);
      send({ type: "uim:setEnabled", value: true }, PARENT_ORIGINS[0]);
      vi.runOnlyPendingTimers();
      const overlay = doc.documentElement.lastElementChild as HTMLElement;
      // The initial insertion targets documentElement and may schedule a follow-up frame.
      await flushOverlayFollow();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);

      overlay.style.top = "80px";
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disconnects the mutation observer when inspection is disabled", () => {
    vi.useFakeTimers();
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    try {
      const { doc, dispatchParentMessage: send } = loadInspector();
      doc.body.innerHTML = "<button>Target</button>";
      stubVisibleRect(doc.querySelector("button")!, 0);
      send({ type: "uim:setEnabled", value: true }, PARENT_ORIGINS[0]);
      vi.runOnlyPendingTimers();
      const overlay = doc.documentElement.lastElementChild as HTMLElement;
      expect(overlay.style.display).toBe("block");

      send({ type: "uim:setEnabled", value: false }, PARENT_ORIGINS[0]);
      expect(overlay.style.display).toBe("none");
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      disconnect.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("inspector keyboard tree navigation", () => {
  const PARENT = "http://localhost:5173";

  function setup(html: string) {
    const ctx = loadInspector();
    ctx.doc.body.innerHTML = html;
    Array.from(ctx.doc.body.querySelectorAll("*")).forEach(stubVisibleRect);
    return ctx;
  }
  const enable = (ctx: ReturnType<typeof loadInspector>) => {
    ctx.dispatchParentMessage({ type: "uim:setEnabled", value: true }, PARENT);
  };
  const types = (ctx: ReturnType<typeof loadInspector>) =>
    ctx.messages.map((m) => (m.message as { type: string }).type);
  const lastSelect = (ctx: ReturnType<typeof loadInspector>) =>
    [...ctx.messages]
      .reverse()
      .find((m) => (m.message as { type: string }).type === "uim:select")
      ?.message as { payload: { id?: string } } | undefined;

  const TREE = `
    <main id="root">
      <h1 id="title">サンプルアプリ</h1>
      <section id="sec"><p id="p1">one</p><p id="p2">two</p></section>
      <div id="hidden" hidden>x</div>
      <footer id="foot">f</footer>
    </main>`;

  it("starts at the first visible body child and ArrowDown/Up/Right/Left walk the tree", () => {
    const ctx = setup(TREE);
    enable(ctx);
    const { doc, win } = ctx;
    // 初期候補 = body の最初の可視子要素 (main)
    expect(dispatchKey(win, doc, "ArrowDown").defaultPrevented).toBe(true); // -> h1
    dispatchKey(win, doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("title");
    dispatchKey(win, doc, "ArrowRight"); // -> section
    dispatchKey(win, doc, "ArrowDown"); // -> p1
    dispatchKey(win, doc, "ArrowRight"); // -> p2
    dispatchKey(win, doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("p2");
    dispatchKey(win, doc, "ArrowLeft"); // -> p1
    dispatchKey(win, doc, "ArrowUp"); // -> section
    dispatchKey(win, doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("sec");
  });

  it("skips hidden siblings and does not climb above body's children", () => {
    const ctx = setup(TREE);
    enable(ctx);
    const { doc, win } = ctx;
    dispatchKey(win, doc, "ArrowDown"); // h1
    dispatchKey(win, doc, "ArrowRight"); // section
    dispatchKey(win, doc, "ArrowRight"); // footer (hidden div skipped)
    dispatchKey(win, doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("foot");
    dispatchKey(win, doc, "ArrowUp"); // main
    dispatchKey(win, doc, "ArrowUp"); // stays at main (body/html are skipped)
    dispatchKey(win, doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("root");
  });

  it("prefers the focused element as the initial candidate", () => {
    const ctx = setup(`<button id="a">A</button><button id="b">B</button>`);
    (ctx.doc.getElementById("b") as HTMLElement).focus();
    enable(ctx);
    dispatchKey(ctx.win, ctx.doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("b");
  });

  it("Space confirms like Enter", () => {
    const ctx = setup(TREE);
    enable(ctx);
    expect(dispatchKey(ctx.win, ctx.doc, " ").defaultPrevented).toBe(true);
    expect(lastSelect(ctx)?.payload.id).toBe("root");
  });

  it("Escape sends uim:cancel to the trusted parent", () => {
    const ctx = setup(TREE);
    enable(ctx);
    ctx.messages.length = 0;
    expect(dispatchKey(ctx.win, ctx.doc, "Escape").defaultPrevented).toBe(true);
    expect(ctx.messages).toEqual([
      { message: { type: "uim:cancel" }, targetOrigin: PARENT },
    ]);
  });

  it("announces each candidate to the trusted parent origin only", () => {
    const ctx = setup(TREE);
    enable(ctx);
    ctx.messages.length = 0;
    dispatchKey(ctx.win, ctx.doc, "ArrowDown");
    expect(ctx.messages).toEqual([
      {
        message: { type: "uim:hover-candidate", tag: "h1", text: "サンプルアプリ" },
        targetOrigin: PARENT,
      },
    ]);
    expect(ctx.messages.every((m) => m.targetOrigin !== "*")).toBe(true);
  });

  it("does not steal keys when selection mode is off", () => {
    const ctx = setup(TREE);
    ctx.dispatchParentMessage({ type: "uim:ping" }, PARENT);
    ctx.messages.length = 0;
    for (const k of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter", " ", "Escape"]) {
      expect(dispatchKey(ctx.win, ctx.doc, k).defaultPrevented, k).toBe(false);
    }
    expect(ctx.messages).toEqual([]);
  });

  it("leaves arrow keys to focused text inputs but still handles Escape", () => {
    const ctx = setup(`<input id="in" type="text" /><div id="ce" contenteditable="true">t</div><button id="b">B</button>`);
    enable(ctx);
    for (const id of ["in", "ce"]) {
      const el = ctx.doc.getElementById(id) as HTMLElement;
      el.focus();
      ctx.messages.length = 0;
      for (const k of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"]) {
        const ev = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
        expect(ev.defaultPrevented, `${id} ${k}`).toBe(false);
      }
      expect(ctx.messages).toEqual([]);
      const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      el.dispatchEvent(esc);
      expect(esc.defaultPrevented).toBe(true);
      expect(types(ctx)).toContain("uim:cancel");
    }
  });

  it("sends nothing from keyboard handling when the parent is untrusted", () => {
    const ctx = setup(TREE);
    ctx.dispatchParentMessage({ type: "uim:setEnabled", value: true }, "http://evil.test");
    ctx.messages.length = 0;
    for (const k of ["ArrowDown", "Enter", "Escape"]) dispatchKey(ctx.win, ctx.doc, k);
    expect(ctx.messages).toEqual([]);
  });

  it("[3] 入力欄では Enter・Space・矢印を奪わず、Esc だけ処理する", () => {
    const ctx = setup(`<textarea id="ta"></textarea><input id="in" /><select id="sel"><option>a</option></select><button id="b">B</button>`);
    enable(ctx);
    for (const id of ["ta", "in", "sel"]) {
      const el = ctx.doc.getElementById(id) as HTMLElement;
      el.focus();
      ctx.messages.length = 0;
      for (const k of ["Enter", " ", "ArrowDown", "ArrowLeft", "Tab"]) {
        const ev = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
        el.dispatchEvent(ev);
        expect(ev.defaultPrevented, `${id} ${k}`).toBe(false);
      }
      expect(ctx.messages).toEqual([]);
    }
  });

  it("[3] IME 変換中は Esc も含め一切奪わない", () => {
    const ctx = setup(TREE);
    enable(ctx);
    ctx.messages.length = 0;
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const k of ["Escape", "Enter", "ArrowDown"]) {
        const ev = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
        ctx.doc.body.dispatchEvent(ev);
        expect(ev.defaultPrevented, `${JSON.stringify(init)} ${k}`).toBe(false);
      }
    }
    expect(ctx.messages).toEqual([]);
  });

  it("[3] Shift/Ctrl/Alt/Meta 付きのキーは奪わない", () => {
    const ctx = setup(TREE);
    enable(ctx);
    ctx.messages.length = 0;
    for (const m of ["shiftKey", "ctrlKey", "altKey", "metaKey"]) {
      for (const k of ["ArrowDown", "ArrowRight", "Enter", "Tab", "Escape"]) {
        // Shift+Tab は逆順移動として扱う(別テスト)
        if (m === "shiftKey" && k === "Tab") continue;
        const ev = dispatchKey(ctx.win, ctx.doc, k, { [m]: true });
        expect(ev.defaultPrevented, `${m} ${k}`).toBe(false);
      }
    }
    expect(ctx.messages).toEqual([]);
  });

  describe("open Shadow DOM", () => {
    function shadowSetup() {
      const ctx = setup(`<div id="host"></div><p id="after">after</p>`);
      const host = ctx.doc.getElementById("host") as HTMLElement;
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = `<section id="inner"><input id="shin" /></section><span id="inner2">s</span>`;
      Array.from(root.querySelectorAll("*")).forEach(stubVisibleRect);
      return { ctx, host, root };
    }

    it("[4] ↓ でホストから shadowRoot 内の最初の可視子へ降り、↑ でホストへ戻る", () => {
      const { ctx } = shadowSetup();
      enable(ctx); // 初期候補 = host
      dispatchKey(ctx.win, ctx.doc, "ArrowDown");
      dispatchKey(ctx.win, ctx.doc, "Enter");
      expect(lastSelect(ctx)?.payload.id).toBe("inner");
      dispatchKey(ctx.win, ctx.doc, "ArrowUp");
      dispatchKey(ctx.win, ctx.doc, "Enter");
      expect(lastSelect(ctx)?.payload.id).toBe("host");
    });

    it("[4] shadow 内 input にフォーカス中は ←/→ を奪わない", () => {
      const { ctx, root } = shadowSetup();
      enable(ctx);
      const input = root.getElementById("shin") as HTMLElement;
      input.focus();
      ctx.messages.length = 0;
      for (const k of ["ArrowLeft", "ArrowRight", "Enter"]) {
        const ev = new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true, cancelable: true });
        input.dispatchEvent(ev);
        expect(ev.defaultPrevented, k).toBe(false);
      }
      expect(ctx.messages).toEqual([]);
    });
  });

  it("[5] Tab で候補が変わっても uim:hover-candidate を送る", () => {
    const ctx = setup(`<button id="a">A</button><button id="b">B</button><button id="c">C</button>`);
    enable(ctx);
    ctx.messages.length = 0;
    expect(dispatchKey(ctx.win, ctx.doc, "Tab").defaultPrevented).toBe(true);
    expect(ctx.messages).toEqual([
      { message: { type: "uim:hover-candidate", tag: "button", text: "B" }, targetOrigin: PARENT },
    ]);
    dispatchKey(ctx.win, ctx.doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("b");
  });

  it("Shift+Tab で前の候補に戻り、Shift と他の修飾キーの組み合わせは奪わない", () => {
    const ctx = setup(`<button id="a">A</button><button id="b">B</button><button id="c">C</button>`);
    enable(ctx);
    dispatchKey(ctx.win, ctx.doc, "Tab");
    dispatchKey(ctx.win, ctx.doc, "Tab");
    ctx.messages.length = 0;
    expect(dispatchKey(ctx.win, ctx.doc, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(ctx.messages).toEqual([
      { message: { type: "uim:hover-candidate", tag: "button", text: "B" }, targetOrigin: PARENT },
    ]);
    expect(dispatchKey(ctx.win, ctx.doc, "Tab", { shiftKey: true, ctrlKey: true }).defaultPrevented).toBe(false);
    dispatchKey(ctx.win, ctx.doc, "Enter");
    expect(lastSelect(ctx)?.payload.id).toBe("b");
  });

  it("候補テキストの改行・タブは単語区切りとして空白 1 つにする", () => {
    const ctx = setup(`<h1 id="t">foo\nbar\tbaz</h1>`);
    enable(ctx);
    ctx.messages.length = 0;
    ctx.doc.getElementById("t")!.focus();
    dispatchKey(ctx.win, ctx.doc, "ArrowUp");
    dispatchKey(ctx.win, ctx.doc, "Tab");
    const m = ctx.messages.find((x) => (x.message as { type: string }).type === "uim:hover-candidate");
    expect(m?.message).toEqual({ type: "uim:hover-candidate", tag: "h1", text: "foo bar baz" });
  });

  it("候補テキストから ALM・ゼロ幅文字・BOM も除去する", () => {
    const ctx = setup(`<h1 id="t">a\u061Cb\u200Bc\u2060d\uFEFFe</h1>`);
    enable(ctx);
    ctx.messages.length = 0;
    ctx.doc.getElementById("t")!.focus();
    dispatchKey(ctx.win, ctx.doc, "ArrowUp");
    dispatchKey(ctx.win, ctx.doc, "Tab");
    const m = ctx.messages.find((x) => (x.message as { type: string }).type === "uim:hover-candidate");
    expect(m?.message).toEqual({ type: "uim:hover-candidate", tag: "h1", text: "abcde" });
  });

  it("[7] 候補テキストから双方向制御文字・制御文字を除去して送る", () => {
    const ctx = setup(`<h1 id="t">a\u202Eb\u2066c\u200Fd\u0007e\u009Ff</h1>`);
    enable(ctx);
    ctx.messages.length = 0;
    ctx.doc.getElementById("t")!.focus();
    // 初期候補は h1(唯一の body 子)。再度 ↑↓ で通知を発生させる
    dispatchKey(ctx.win, ctx.doc, "ArrowUp");
    dispatchKey(ctx.win, ctx.doc, "Tab");
    const m = ctx.messages.find((x) => (x.message as { type: string }).type === "uim:hover-candidate");
    expect(m?.message).toEqual({ type: "uim:hover-candidate", tag: "h1", text: "abcdef" });
  });

  it("キーボード選択時の uim:hover-candidate に style/script/noscript/template の内容を混ぜない", () => {
    const ctx = setup(
      `<main><style>.a{color:red}</style><script>window.x=1</script><noscript>nojs</noscript><template>tpl</template><h1>見出し</h1></main>`
    );
    enable(ctx);
    const m = ctx.messages.find(
      (x) => (x.message as { type: string }).type === "uim:hover-candidate"
    );
    expect(m?.message).toEqual({
      type: "uim:hover-candidate",
      tag: "main",
      text: "見出し",
    });
  });
});

// ルート・スクロール同期。jsdom の location は差し替えられないので、最小の window を用意する
function loadSyncInspector() {
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const posted: PostedMessage[] = [];
  const location = {
    origin: "http://localhost:5175",
    href: "http://localhost:5175/",
    pathname: "/",
    search: "",
    hash: "",
    assign: vi.fn(),
  };
  const setUrl = (next: string) => {
    const url = new URL(next, location.href);
    Object.assign(location, {
      href: url.href,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    });
  };
  const parent = {
    postMessage: (message: unknown, targetOrigin: string) => {
      posted.push({ message, targetOrigin });
    },
  };
  const win: any = {
    parent,
    location,
    scrollX: 0,
    scrollY: 0,
    history: {
      pushState: (_s: unknown, _t: string, url: string) => setUrl(url),
      replaceState: (_s: unknown, _t: string, url: string) => setUrl(url),
    },
    scrollTo: vi.fn(({ left, top }: { left: number; top: number }) => {
      win.scrollX = left;
      win.scrollY = top;
    }),
    addEventListener: (type: string, fn: (e: any) => void) => {
      (listeners[type] ??= []).push(fn);
    },
  };
  const doc = {
    addEventListener: () => {},
    documentElement: { style: {} },
    body: null,
  };
  const context = vm.createContext({
    Date,
    window: win,
    document: doc,
    URL,
    setTimeout: (fn: () => void) => fn(),
    requestAnimationFrame: (fn: () => void) => fn(),
  });
  vm.runInContext(inspectorSource, context);

  const emit = (type: string, event: object = {}) =>
    (listeners[type] ?? []).forEach((fn) => fn(event));
  return {
    win,
    doc,
    location,
    setUrl,
    posted,
    emit,
    fromParent: (data: unknown, origin = PARENT_ORIGINS[0], source: unknown = parent) =>
      emit("message", { data, origin, source }),
    ofType: (type: string) =>
      posted.filter((p) => (p.message as { type: string }).type === type),
  };
}

describe("inspector route / scroll sync", () => {
  const handshake = { type: "uim:setEnabled", value: false };

  it("親の origin が確定するまでルートもスクロールも通知しない", () => {
    const t = loadSyncInspector();
    t.win.history.pushState(null, "", "/a");
    t.emit("scroll", { target: t.doc });
    expect(t.posted).toEqual([]);
  });

  it("ハンドシェイク後に現在のルートを、信頼した親 origin にだけ送る", () => {
    const t = loadSyncInspector();
    t.fromParent(handshake);
    t.fromParent(handshake);

    expect(t.ofType("uim:route")).toEqual([
      { message: { type: "uim:route", path: "/" }, targetOrigin: PARENT_ORIGINS[0] },
    ]);
    expect(t.posted.every((p) => p.targetOrigin === PARENT_ORIGINS[0])).toBe(true);
  });

  it.each(["pushState", "replaceState"])("%s によるルート変化を通知する", (method) => {
    const t = loadSyncInspector();
    t.fromParent(handshake);

    t.win.history[method](null, "", "/settings?tab=1");

    expect(t.ofType("uim:route").at(-1)?.message).toEqual({
      type: "uim:route",
      path: "/settings?tab=1",
    });
  });

  it.each(["popstate", "hashchange"])("%s によるルート変化を通知する", (type) => {
    const t = loadSyncInspector();
    t.fromParent(handshake);

    t.setUrl("/page#x");
    t.emit(type);

    expect(t.ofType("uim:route").at(-1)?.message).toEqual({
      type: "uim:route",
      path: "/page#x",
    });
  });

  it("uim:navigate で同じ origin 内へ移動し、到着は 1 回だけ通知する", () => {
    const t = loadSyncInspector();
    t.fromParent(handshake);

    t.fromParent({ type: "uim:navigate", path: "/settings" });
    expect(t.location.assign).toHaveBeenCalledWith("http://localhost:5175/settings");

    t.setUrl("/settings");
    t.emit("popstate");
    t.emit("hashchange");
    t.fromParent(handshake);
    expect(t.ofType("uim:route").map((p) => (p.message as { path: string }).path)).toEqual([
      "/",
      "/settings",
    ]);
  });

  it("現在と同じパスへの uim:navigate は再読込しない", () => {
    const t = loadSyncInspector();
    t.fromParent({ type: "uim:navigate", path: "/" });
    expect(t.location.assign).not.toHaveBeenCalled();
  });

  it.each([
    "https://evil.test/",
    "//evil.test/",
    "/\\evil.test",
    "/\t/evil.test",
    "javascript:alert(1)",
    "/..//evil.test",
    "settings",
    42,
  ])("危険な移動先 %j は無視する", (path) => {
    const t = loadSyncInspector();
    t.fromParent({ type: "uim:navigate", path });
    expect(t.location.assign).not.toHaveBeenCalled();
  });

  it("信頼していない origin や親以外からの指示は無視する", () => {
    const t = loadSyncInspector();
    t.fromParent({ type: "uim:navigate", path: "/x" }, "http://evil.test");
    t.fromParent({ type: "uim:navigate", path: "/x" }, PARENT_ORIGINS[0], {});
    t.fromParent({ type: "uim:scrollTo", x: 0, y: 10 }, "http://evil.test");
    expect(t.location.assign).not.toHaveBeenCalled();
    expect(t.win.scrollTo).not.toHaveBeenCalled();
  });

  it("文書のスクロールを通知し、要素内スクロールは通知しない", () => {
    const t = loadSyncInspector();
    t.fromParent(handshake);

    t.win.scrollY = 120;
    t.emit("scroll", { target: {} });
    expect(t.ofType("uim:scroll")).toEqual([]);

    t.emit("scroll", { target: t.doc });
    expect(t.ofType("uim:scroll").map((p) => p.message)).toEqual([
      { type: "uim:scroll", x: 0, y: 120 },
    ]);
  });

  it("uim:scrollTo で適用した位置は親へ返さず、その後の操作は通知する", () => {
    const t = loadSyncInspector();
    t.fromParent({ type: "uim:scrollTo", x: 0, y: 300 });
    expect(t.win.scrollTo).toHaveBeenCalledWith({ left: 0, top: 300, behavior: "instant" });

    t.emit("scroll", { target: t.doc });
    expect(t.ofType("uim:scroll")).toEqual([]);

    t.win.scrollY = 350;
    t.emit("scroll", { target: t.doc });
    expect(t.ofType("uim:scroll")).toHaveLength(1);
  });
});

describe("Phase 4b inspector", () => {
  const origin = PARENT_ORIGINS[0];
  it("computes contrast through transparent ancestors and keeps breadcrumbs out of hints", () => {
    const { doc, helpers } = loadInspector();
    doc.body.innerHTML = '<main style="background:white">' + "<section>".repeat(6) +
      '<div class="a b c d e f" data-component="Card"><span data-testid="label" style="color:#777;font-size:16px">Label</span>';
    const el = doc.querySelector("span")!;
    const d = helpers.describe(el) as import("./lib/types.ts").DomDescriptor;
    expect(d.styles).toMatchObject({ fontSize: "16px", contrastRatio: 4.5, contrastPassAA: false });
    expect(d.ancestors).toHaveLength(6);
    expect(d.ancestors?.[0]).toMatchObject({ tag: "div", classes: ["a","b","c","d","e"], componentName: "Card" });
    expect(d.hints).toEqual({ "data-testid": "label" });
    el.style.fontSize = "24px";
    expect(helpers.describe(el)).toMatchObject({ styles: { contrastPassAA: true } });
  });

  it("composites translucent backgrounds from the bottom up, defaulting to white", () => {
    const { doc, helpers } = loadInspector();
    doc.body.innerHTML = '<div style="background:white"><span style="color:#fff;background:rgba(0,0,0,.9)">Label</span></div>';
    const el = doc.querySelector("span")!;
    expect(helpers.describe(el)).toMatchObject({ styles: { contrastRatio: 17.5, contrastPassAA: true } });

    el.parentElement!.style.background = "rgba(0,0,0,.5)";
    el.style.background = "rgba(255,255,255,.5)";
    expect(helpers.describe(el)).toMatchObject({ styles: { contrastRatio: 1.8, contrastPassAA: false } });
  });

  it.each([
    ["color:oklch(0.2 0 0)", ""],
    ["background:oklch(0.2 0 0)", ""],
    ["background-image:linear-gradient(red,blue)", ""],
    ["", "background:oklch(0.2 0 0)"],
    ["", "background-image:linear-gradient(red,blue)"],
  ])("omits contrast for unsupported styles on the element (%s) or parent (%s)", (child, parent) => {
    const { doc, helpers } = loadInspector();
    doc.body.innerHTML = `<div style="${parent}"><span style="color:white;${child}">Label</span></div>`;
    const d = helpers.describe(doc.querySelector("span")!) as import("./lib/types.ts").DomDescriptor;
    expect(d.styles).toHaveProperty("color");
    expect(d.styles).not.toHaveProperty("contrastRatio");
    expect(d.styles).not.toHaveProperty("contrastPassAA");
  });

  it("keeps form breadcrumbs when a named control shadows form.id", () => {
    const { doc, helpers } = loadInspector();
    doc.body.innerHTML = '<form><input name="id"></form>';
    const form = doc.forms[0];
    const input = form.firstElementChild!;
    Object.defineProperty(form, "id", { value: input });
    const d = helpers.describe(input) as import("./lib/types.ts").DomDescriptor;
    expect(d.ancestors?.[0]).toMatchObject({ tag: "form", domPath: "form" });
    expect(d.ancestors?.[0]).not.toHaveProperty("id");
  });

  it("selects and highlights B despite an earlier nested match in the shadow root", () => {
    const { doc, helpers, messages, dispatchParentMessage: send } = loadInspector();
    const shadow = doc.body.appendChild(doc.createElement("div")).attachShadow({ mode: "open" });
    shadow.innerHTML = "<section><div><span>A</span></div></section><div><span>B</span></div>";
    const [a, b] = shadow.querySelectorAll("span");
    const scrollA = vi.fn(), scrollB = vi.fn();
    Object.assign(a, { scrollIntoView: scrollA });
    Object.assign(b, { scrollIntoView: scrollB });
    const payload = { domPath: helpers.describe(b).domPath };
    send({ type: "uim:ping" }, origin);
    messages.length = 0;
    send({ type: "uim:highlight", payload }, origin);
    expect(scrollA).not.toHaveBeenCalled();
    expect(scrollB).toHaveBeenCalledOnce();
    send({ type: "uim:select-path", payload }, origin);
    expect(messages[0].message).toMatchObject({ type: "uim:selected", payload: { textSnippet: "B" } });
  });

  it("limits distinct runtime errors to five per rolling second", () => {
    vi.useFakeTimers();
    try {
      const { win, messages, dispatchParentMessage: send } = loadInspector();
      send({ type: "uim:ping" }, origin);
      messages.length = 0;
      const emit = (message: string) => win.dispatchEvent(new ErrorEvent("error", { message }));
      emit("first");
      vi.advanceTimersByTime(500);
      for (let i = 0; i < 8; i++) emit(String(i));
      expect(messages).toHaveLength(5);
      vi.advanceTimersByTime(500);
      emit("4");
      emit("5");
      expect(messages).toHaveLength(6);
      expect(messages[5].message).toMatchObject({ payload: { message: "4" } });
    } finally { vi.useRealTimers(); }
  });

  it("requires a pinned parent for path selection across shadow roots", () => {
    const { doc, win, dispatchParentMessage: send, messages, helpers } = loadInspector();
    doc.body.innerHTML = '<div id="host"></div><button id="save"></button>';
    const shadow = doc.body.firstElementChild!.attachShadow({mode:"open"});
    shadow.innerHTML = '<button id="save">Shadow</button>';
    const payload = { domPath: helpers.describe(shadow.firstElementChild!).domPath };
    const data = {type:"uim:select-path", payload};
    send(data, origin);
    expect(messages).toHaveLength(0);
    send({type:"uim:ping"}, origin);
    messages.length = 0;
    send(data, PARENT_ORIGINS[1]);
    win.dispatchEvent(new MessageEvent("message", { data, origin, source: win }));
    send({...data, payload:{domPath:"["}}, origin);
    send({...data, payload:{domPath:"#missing"}}, origin);
    expect(messages).toHaveLength(0);
    send(data, origin);
    expect(messages[0]).toMatchObject({ targetOrigin: origin, message: {type:"uim:selected", payload:{textSnippet:"Shadow"}} });
  });

  it.each([true, false])("highlights independently for 1500ms (reduced %s)", reduced => {
    vi.useFakeTimers();
    try {
      const { doc, win, dispatchParentMessage: send } = loadInspector();
      doc.body.innerHTML = '<button id="target"></button>';
      const scroll = vi.fn(), animate = vi.fn();
      Object.assign(doc.body.firstElementChild!, { scrollIntoView: scroll });
      Object.assign(win, { matchMedia: () => ({ matches: reduced }) });
      Object.assign(Object.getPrototypeOf(doc.createElement("div")), { animate });
      send({type:"uim:setEnabled", value:true}, origin);
      vi.advanceTimersByTime(10);
      const overlay = doc.documentElement.lastElementChild;
      scroll.mockClear();
      const data = {type:"uim:highlight", payload:{domPath:"#target"}};
      send(data, PARENT_ORIGINS[1]);
      expect(scroll).not.toHaveBeenCalled();
      send(data, origin);
      expect(scroll).toHaveBeenCalledWith({block:"nearest",behavior: reduced ? "auto" : "smooth"});
      expect(animate).toHaveBeenCalledTimes(reduced ? 0 : 1);
      vi.advanceTimersByTime(1499);
      expect(doc.documentElement.lastElementChild).not.toBe(overlay);
      vi.advanceTimersByTime(1);
      expect(doc.documentElement.lastElementChild).toBe(overlay);
    } finally { vi.useRealTimers(); }
  });

  it("gates, truncates and throttles runtime errors", () => {
    const { win, messages, dispatchParentMessage: send } = loadInspector();
    const emit = () => win.dispatchEvent(new ErrorEvent("error", {message:"x".repeat(500),filename:"app.js",lineno:3}));
    emit();
    expect(messages).toHaveLength(0);
    send({type:"uim:ping"}, origin);
    messages.length = 0;
    emit();
    emit();
    win.dispatchEvent(Object.assign(new Event("unhandledrejection"), {reason:new Error("oops")}));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({targetOrigin:origin,message:{type:"uim:runtime-error",payload:{
      kind:"error",message:"x".repeat(400),source:"app.js",line:3,timestamp:expect.any(Number)
    }}});
    expect(messages[1].message).toMatchObject({payload:{kind:"unhandledrejection",message:"oops"}});
  });
});
