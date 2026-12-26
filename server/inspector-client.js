/* UImaneger inspector — 対象ページに注入される。プレーンJS。
   - ホバーで要素をハイライト(スクロール/リサイズに追従)
   - クリックで DOM ディスクリプタ(言語非依存) を親へ postMessage
   - 層Aアダプタ: React fiber._debugSource, _debugStack / Vue __vueParentComponent,__vue__ /
     Svelte __svelte* メタ / 汎用 data-* ヒント を descriptor に付与
   - payload は後方互換(tag,id,classes,attrs,textSnippet,domPath,source?)を維持し、
     追加情報は vue/svelte/hints の任意フィールドで拡張
   - 親からの CSS プレビュー注入(層C)/選択モード切替を受ける
   - ルート変化・スクロールを親へ通知し、親からの移動・スクロール指示を適用する
     (Before/After 同期。送受信は信頼済みの親 origin に限る)
*/
(function () {
  if (window.__uimInspectorLoaded) return;
  window.__uimInspectorLoaded = true;

  var enabled = false;
  var overlay = null;
  var styleEl = null;
  var currentEl = null;
  var rafPending = false;
  var resizeObs = null;
  var mutationObs = null;
  var trustedParentOrigin = null;
  var readySent = false;
  var lastRoute = null;
  var scrollReportPending = false;
  // 親の指示で移動した先の位置。この位置の scroll イベントは親へ返さない(往復防止)
  var appliedScroll = null;
  var ROUTE_MAX_CHARS = 2048;

  // プレビューを埋め込める親(UI)の origin。プロキシが配信時に JSON 配列で埋め込む
  // (埋め込まれていなければ空 = どの親も信頼しない)。
  var PARENT_ORIGINS = /*__UIM_PARENT_ORIGINS__*/ [];

  function isTrustedOrigin(o) {
    return typeof o === "string" && PARENT_ORIGINS.indexOf(o) !== -1;
  }

  function postToParent(message) {
    if (!trustedParentOrigin) return false;
    window.parent.postMessage(message, trustedParentOrigin);
    return true;
  }

  function sendReady() {
    if (readySent) return;
    if (postToParent({ type: "uim:ready" })) readySent = true;
  }

  function currentRoute() {
    var l = window.location;
    return l ? "" + l.pathname + l.search + l.hash : "";
  }

  // 直前に通知したパスと同じなら送らない(about:blank などパスでないものも除く)
  function reportRoute() {
    var path = currentRoute();
    if (path.charAt(0) !== "/" || path === lastRoute) return;
    if (postToParent({ type: "uim:route", path: path })) lastRoute = path;
  }

  function scheduleRouteReport() {
    setTimeout(reportRoute, 0);
  }

  function hookHistory(name) {
    var history = window.history;
    var original = history && history[name];
    if (typeof original !== "function") return;
    history[name] = function () {
      var result = original.apply(this, arguments);
      scheduleRouteReport();
      return result;
    };
  }

  // 同じ origin 内のパスだけを受け付ける。`\` と制御文字は URL 解釈で
  // protocol-relative URL に化けるので拒否する
  function isSafeRoutePath(path) {
    return (
      typeof path === "string" &&
      path.length <= ROUTE_MAX_CHARS &&
      path.charAt(0) === "/" &&
      path.charAt(1) !== "/" &&
      !/[\u0000-\u001F\u007F\\]/.test(path)
    );
  }

  function navigateTo(path) {
    if (!isSafeRoutePath(path)) return;
    var url;
    try {
      url = new URL(path, window.location.href);
    } catch (e) {
      return;
    }
    if (url.origin !== window.location.origin) return;
    var next = url.pathname + url.search + url.hash;
    // 現在地と同じなら何もしない(往復防止)。到着の通知は親側が受けて止める
    if (next.charAt(1) === "/" || next === currentRoute()) return;
    window.location.assign(url.href);
  }

  function isDocumentScrollTarget(target) {
    return (
      !target ||
      target === window ||
      target === document ||
      target === document.documentElement ||
      target === document.body
    );
  }

  // rAF で間引いて、文書全体のスクロール位置だけを通知する
  function onDocumentScroll(e) {
    if (!isDocumentScrollTarget(e && e.target) || scrollReportPending) return;
    scrollReportPending = true;
    requestAnimationFrame(function () {
      scrollReportPending = false;
      var x = Math.max(0, window.scrollX || 0);
      var y = Math.max(0, window.scrollY || 0);
      if (appliedScroll) {
        if (Math.abs(x - appliedScroll.x) <= 1 && Math.abs(y - appliedScroll.y) <= 1) {
          return;
        }
        appliedScroll = null;
      }
      postToParent({ type: "uim:scroll", x: x, y: y });
    });
  }

  function applyScroll(x, y) {
    if (typeof x !== "number" || typeof y !== "number") return;
    if (!isFinite(x) || !isFinite(y)) return;
    var beforeX = window.scrollX || 0;
    var beforeY = window.scrollY || 0;
    // CSS の scroll-behavior: smooth があると途中位置が通知されるので instant を指定する
    window.scrollTo({ left: x, top: y, behavior: "instant" });
    var afterX = window.scrollX || 0;
    var afterY = window.scrollY || 0;
    // 位置が動かなければ scroll イベントは来ないので記録しない
    if (afterX !== beforeX || afterY !== beforeY) {
      appliedScroll = { x: afterX, y: afterY };
    }
  }

  function ensureOverlay() {
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.style.cssText =
      "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #4f8cff;" +
      "background:rgba(79,140,255,.12);border-radius:3px;transition:all .04s ease;display:none;";
    document.documentElement.appendChild(overlay);
    return overlay;
  }

  function moveOverlay(el, frame) {
    var o = frame || ensureOverlay();
    var r = el.getBoundingClientRect();
    o.style.display = "block";
    o.style.left = r.left + "px";
    o.style.top = r.top + "px";
    o.style.width = r.width + "px";
    o.style.height = r.height + "px";
  }

  function hideOverlay() {
    if (overlay) overlay.style.display = "none";
  }

  // --- 層A: React fiber から source を辿る ---
  function getReactFiber(node) {
    var key = Object.keys(node).find(function (k) {
      return (
        k.indexOf("__reactFiber$") === 0 ||
        k.indexOf("__reactInternalInstance$") === 0
      );
    });
    return key ? node[key] : null;
  }

  function isInternalReactStackPath(path) {
    if (path === "<anonymous>" || path === "[native code]") return true;
    var normalized = path.charAt(0) === "/" ? path : "/" + path;
    return normalized.indexOf("/node_modules/") !== -1 ||
      normalized.indexOf("/.vite/deps/") !== -1 ||
      normalized.indexOf("/webpack/runtime/") !== -1 ||
      normalized.indexOf("/@vite/") === 0 ||
      normalized === "/@react-refresh" ||
      normalized === "/__uim/inspector.js" ||
      normalized === "/__uim_inspector" ||
      normalized === "/__uim_inspector.js";
  }

  // Scan only the trailing decimal digits so URL ports and drive letters stay intact.
  function stackNumberSeparator(location, end) {
    var i = end;
    while (i > 0) {
      var digit = location.charCodeAt(i - 1);
      if (digit < 48 || digit > 57) break;
      i--;
    }
    return i < end && location.charAt(i - 1) === ":" ? i - 1 : -1;
  }

  function parseReactStackFrame(frame) {
    var location = frame.trim();
    if (location.indexOf("at ") === 0) {
      location = location.slice(3);
      var open = location.indexOf(" (");
      if (open !== -1 && location.charAt(location.length - 1) === ")") {
        location = location.slice(open + 2, -1);
      } else if (location.indexOf("async ") === 0) {
        location = location.slice(6);
      }
    } else {
      var at = location.indexOf("@");
      if (at === -1) return null;
      location = location.slice(at + 1);
    }

    var last = stackNumberSeparator(location, location.length);
    if (last === -1) return null;
    var previous = stackNumberSeparator(location, last);
    var fileEnd = previous === -1 ? last : previous;
    var lineEnd = previous === -1 ? location.length : last;
    var lineNumber = Number(location.slice(fileEnd + 1, lineEnd));
    if (!isPositiveStackNumber(lineNumber)) return null;

    var fileName = location.slice(0, fileEnd).split(/[?#]/, 1)[0];
    var scheme = fileName.indexOf("://");
    // A URL with no path can end in a port but doesn't name a source file.
    if (fileName.indexOf("node:") === 0 ||
        (scheme !== -1 && fileName.indexOf("/", scheme + 3) === -1)) return null;
    var path = scheme === -1 ? fileName : fileName.slice(fileName.indexOf("/", scheme + 3));
    path = path.replace(/\\/g, "/");
    if (path.indexOf("/") === -1 && path.indexOf(".") === -1) return null;
    if (isInternalReactStackPath(path)) return null;

    var source = { fileName: fileName, lineNumber: lineNumber, approximate: true };
    if (previous !== -1) {
      var columnNumber = Number(location.slice(last + 1));
      if (isPositiveStackNumber(columnNumber)) source.columnNumber = columnNumber;
    }
    return source;
  }

  function isPositiveStackNumber(value) {
    // Use the ES5 equivalent of Number.isSafeInteger.
    return value > 0 && value <= 9007199254740991 && Math.floor(value) === value;
  }

  function getReactSource(node) {
    var fiber = getReactFiber(node);
    while (fiber) {
      if (fiber._debugSource) {
        return {
          fileName: fiber._debugSource.fileName,
          lineNumber: fiber._debugSource.lineNumber,
          columnNumber: fiber._debugSource.columnNumber,
        };
      }
      try {
        var debugStack = fiber._debugStack;
        var stack = debugStack && (typeof debugStack === "string" ? debugStack : debugStack.stack);
        if (typeof stack === "string") {
          var frames = stack.split("\n");
          for (var i = 0; i < frames.length; i++) {
            var source = parseReactStackFrame(frames[i]);
            if (source) return source;
          }
        }
      } catch (e) {
        // React の内部プロパティが読めなくても親 fiber の探索は続ける。
      }
      fiber = fiber.return;
    }
    return null;
  }

  // props を JSON-safe なプリミティブ値だけに縮約する。
  // (関数/Proxy/循環参照を postMessage(structuredClone) に渡すと送信全体が失敗するため)
  function safeProps(props) {
    if (!props || typeof props !== "object") return undefined;
    var out = {};
    var n = 0;
    for (var k in props) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
      var v;
      try {
        v = props[k];
      } catch (e) {
        continue;
      }
      var t = typeof v;
      if (v == null || t === "string" || t === "number" || t === "boolean") {
        out[k] = v;
        if (++n >= 20) break;
      }
    }
    return n ? out : undefined;
  }

  // --- 層A: Vue component 情報 (補助) ---
  // Vue3: __vueParentComponent (VNode) / Vue2: __vue__ (instance)
  // source 解決は層B任せ。ここでは component 名・props を補助情報として付与。
  function getVueInfo(node) {
    var keys = Object.keys(node);
    var key3 = keys.find(function (k) {
      return k.indexOf("__vueParentComponent") === 0;
    });
    if (key3) {
      try {
        var comp = node[key3];
        var type = (comp && comp.type) || null;
        var name = (type && (type.name || type.__name)) || null;
        var props = comp && comp.props ? safeProps(comp.props) : undefined;
        if (name) {
          return { framework: "vue3", name: name, props: props };
        }
      } catch (e) {}
      return null;
    }
    var key2 = keys.find(function (k) {
      return k.indexOf("__vue__") === 0;
    });
    if (key2) {
      try {
        var inst = node[key2];
        var opts = (inst && inst.$options) || null;
        var name = (opts && (opts.name || opts._componentTag)) || null;
        var rawProps =
          (inst && inst.$props) || (opts && opts.propsData) || null;
        var props = safeProps(rawProps);
        if (name) {
          return { framework: "vue2", name: name, props: props };
        }
      } catch (e) {}
      return null;
    }
    return null;
  }

  // --- 層A: Svelte メタ (補助) ---
  // __svelte_meta 等があれば start.{file,line,column} を補助情報として付与。
  function getSvelteInfo(node) {
    var key = Object.keys(node).find(function (k) {
      return k.indexOf("__svelte") === 0;
    });
    if (!key) return null;
    try {
      var meta = node[key];
      var start = meta && meta.start;
      if (start && (start.file != null || start.line != null)) {
        return {
          framework: "svelte",
          source: {
            fileName: start.file != null ? start.file : undefined,
            lineNumber: start.line != null ? start.line + 1 : undefined,
            columnNumber: start.column != null ? start.column + 1 : undefined,
          },
        };
      }
    } catch (e) {}
    return null;
  }

  // --- 汎用: data-* ヒント属性 (source ヒント) ---
  function getHints(el) {
    var names = [
      "data-testid",
      "data-component",
      "data-source",
      "data-test",
      "data-cy",
    ];
    var hints = {};
    for (var i = 0; i < names.length; i++) {
      if (el.hasAttribute(names[i])) {
        hints[names[i]] = el.getAttribute(names[i]);
      }
    }
    return Object.keys(hints).length ? hints : null;
  }

  function cssPath(el) {
    if (el === document.body) return "body";
    var root = el.getRootNode && el.getRootNode();
    var prefix = root && root.host ? cssPath(root.host) + " >>> " : "";
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.body) {
      var sel = node.nodeName.toLowerCase();
      if (typeof node.id === "string" && node.id) {
        sel = "#" + (window.CSS && window.CSS.escape ? window.CSS.escape(node.id) : node.id);
        parts.unshift(sel);
        break;
      }
      var parent = node.parentNode;
      if (parent) {
        var sibs = Array.prototype.filter.call(parent.children, function (c) {
          return c.nodeName === node.nodeName;
        });
        if (sibs.length > 1) {
          sel += ":nth-of-type(" + (sibs.indexOf(node) + 1) + ")";
        }
      }
      parts.unshift(sel);
      node = node.parentNode;
    }
    // 同じタグの子孫が先に現れる場合も body 直下の要素を再選択できるようにする。
    if (node === document.body && document.querySelector(parts.join(" > ")) !== el) parts.unshift("body");
    if (prefix && node === root) parts.unshift(":scope");
    return prefix + parts.join(" > ");
  }

  // className が文字列でない(SVGAnimatedString 等)場合もクラス列を取り出す。
  // SVG 要素は className.baseVal、それ以外は classList からフォールバック。
  function getClasses(el) {
    try {
      var cn = el.className;
      if (cn == null) return [];
      if (typeof cn === "object" && cn.baseVal != null) cn = cn.baseVal;
      if (typeof cn !== "string") {
        if (el.classList && el.classList.length) {
          return Array.prototype.slice.call(el.classList);
        }
        return [];
      }
      return cn.split(/\s+/).filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  var SKIP_TEXT_TAGS = {
    SCRIPT: true,
    STYLE: true,
    NOSCRIPT: true,
    TEMPLATE: true,
  };

  function shouldSkipTextNode(n) {
    if (!n || n.nodeType !== 1) return false;
    var tag = n.nodeName ? n.nodeName.toUpperCase() : "";
    if (SKIP_TEXT_TAGS[tag]) return true;
    if (n.hasAttribute && n.hasAttribute("hidden")) return true;
    if (n.getAttribute && n.getAttribute("aria-hidden") === "true") return true;
    return false;
  }

  // \s から U+FEFF (BOM) を除いた空白文字群。BOM は呼び出し側(describeCandidate)で空白化せず除去するため残す。
  var TEXT_WS_RE = /[ \t\n\v\f\r\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/g;

  function textWithBoundaries(el, maxLen) {
    if (!el || !el.childNodes) return "";
    var limit = typeof maxLen === "number" && maxLen >= 0 ? maxLen : 256;
    var parts = [];
    var len = 0;
    var pendingSpace = false;

    function appendToken(tok) {
      if (!tok || len >= limit) return;
      if (pendingSpace) {
        if (len + 1 >= limit) {
          len = limit;
          return;
        }
        parts.push(" ");
        len += 1;
        pendingSpace = false;
      }
      var remain = limit - len;
      if (tok.length > remain) {
        parts.push(tok.slice(0, remain));
        len = limit;
      } else {
        parts.push(tok);
        len += tok.length;
      }
    }

    function appendText(t) {
      if (!t || len >= limit) return;
      TEXT_WS_RE.lastIndex = 0;
      var pos = 0;
      var match;
      while ((match = TEXT_WS_RE.exec(t)) !== null) {
        if (match.index > pos) {
          appendToken(t.slice(pos, match.index));
          if (len >= limit) return;
        }
        if (len > 0) pendingSpace = true;
        pos = match.index + match[0].length;
      }
      if (pos < t.length) {
        appendToken(t.slice(pos));
      }
    }

    function walk(node) {
      if (len >= limit || !node || !node.childNodes) return;
      var children = node.childNodes;
      for (var i = 0; i < children.length; i++) {
        if (len >= limit) break;
        var n = children[i];
        if (n.nodeType === 3) {
          appendText(n.textContent || "");
        } else if (n.nodeType === 1) {
          if (shouldSkipTextNode(n)) continue;
          if (len > 0) pendingSpace = true;
          walk(n);
          if (len > 0) pendingSpace = true;
        }
      }
    }

    walk(el);
    return parts.join("");
  }

  // 層A含め全て失敗した時の DOM のみ最小 descriptor (payload 互換性を維持)
  function minimalDescriptor(el) {
    try {
      var r = el.getBoundingClientRect();
      var text = textWithBoundaries(el).trim().replace(/\s+/g, " ").slice(0, 120);
      return {
        tag: el.nodeName.toLowerCase(),
        id: typeof el.id === "string" && el.id || undefined,
        classes: getClasses(el),
        attrs: {},
        textSnippet: text || undefined,
        domPath: cssPath(el),
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        source: undefined,
      };
    } catch (e2) {
      return {
        tag: el && el.nodeName ? el.nodeName.toLowerCase() : "unknown",
        id: undefined,
        classes: [],
        attrs: {},
        textSnippet: undefined,
        domPath: "",
        source: undefined,
      };
    }
  }

  function ancestorsOf(el) {
    var result = [];
    var n = parentOf(el);
    for (var depth = 0; n && depth < 6; depth++, n = parentOf(n)) {
      var item = {
        tag: n.nodeName.toLowerCase().slice(0, 128),
        classes: getClasses(n).slice(0, 5).map(function (c) { return c.slice(0, 256); }),
        domPath: cssPath(n),
      };
      if (item.domPath.length > 2048) continue;
      if (typeof n.id === "string" && n.id) item.id = n.id.slice(0, 256);
      try {
        var vue = getVueInfo(n);
        var name = n.getAttribute("data-component") || (vue && vue.name);
        var fiber = getReactFiber(n);
        for (var i = 0; !name && fiber && i < 64; i++, fiber = fiber.return) {
          var type = fiber.type;
          if (type) name = type.displayName || type.name;
        }
        if (typeof name === "string" && name) item.componentName = name.slice(0, 256);
      } catch (e) {}
      result.push(item);
    }
    return result;
  }

  function rgb(value) {
    var m = /^rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\)$/.exec(value);
    return m && [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
  }

  // 不透明な下地への source-over。合成途中では丸めない。
  function sourceOver(src, base) {
    return base.map(function (channel, i) {
      return src[i] * src[3] + channel * (1 - src[3]);
    });
  }

  function luminance(color) {
    function linear(v) {
      v /= 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * linear(color[0]) + 0.7152 * linear(color[1]) + 0.0722 * linear(color[2]);
  }

  function snapshot(el) {
    var style = window.getComputedStyle(el);
    var out = {};
    ["width", "height", "display", "fontSize", "fontWeight", "color", "backgroundColor",
      "padding", "margin", "borderRadius", "gap"].forEach(function (key) {
      if (typeof style[key] === "string") out[key] = style[key].slice(0, 256);
    });
    var fg = rgb(out.color);
    if (!fg) return out;
    var layers = [];
    var bg = [255, 255, 255];
    for (var n = el; n; n = parentOf(n)) {
      var current = n === el ? style : window.getComputedStyle(n);
      if (current.backgroundImage !== "none") return out;
      var layer = rgb(current.backgroundColor);
      if (!layer) return out;
      if (layer[3] === 1) {
        bg = layer.slice(0, 3);
        break;
      }
      if (layer[3] > 0) layers.push(layer);
    }
    while (layers.length) bg = sourceOver(layers.pop(), bg);
    fg = sourceOver(fg, bg);
    var a = luminance(fg), b = luminance(bg);
    var ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    var size = parseFloat(out.fontSize);
    var bold = out.fontWeight === "bold" || parseFloat(out.fontWeight) >= 700;
    out.contrastRatio = Math.round(ratio * 10) / 10;
    out.contrastPassAA = ratio >= (size >= 24 || (bold && size >= 14 * 96 / 72) ? 3 : 4.5);
    return out;
  }

  function describe(el) {
    try {
      var attrs = {};
      for (var i = 0; i < el.attributes.length; i++) {
        var a = el.attributes[i];
        if (a.name === "style") continue;
        attrs[a.name] = a.value;
      }
      var r = el.getBoundingClientRect();
      var text = textWithBoundaries(el).trim().replace(/\s+/g, " ").slice(0, 120);
      // 層A取得は個別に try/catch — 1つ失敗しても DOM 情報は生かす
      var vue, svelte, hints, source;
      try { vue = getVueInfo(el); } catch (e) {}
      try { svelte = getSvelteInfo(el); } catch (e) {}
      try { hints = getHints(el); } catch (e) {}
      try {
        source = getReactSource(el) || (svelte && svelte.source) || undefined;
      } catch (e) {
        source = undefined;
      }
      var d = {
        tag: el.nodeName.toLowerCase(),
        id: typeof el.id === "string" && el.id || undefined,
        classes: getClasses(el),
        attrs: attrs,
        textSnippet: text || undefined,
        domPath: cssPath(el),
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        // 層A: React を最優先、無ければ Svelte の source を昇格 (resolver は d.source を見る)
        source: source,
      };
      try { d.styles = snapshot(el); } catch (e) {}
      try { d.ancestors = ancestorsOf(el); } catch (e) {}
      if (vue) d.vue = vue;
      if (svelte) d.svelte = svelte;
      if (hints) d.hints = hints;
      return d;
    } catch (e) {
      // 層A含め全て失敗 → DOM 情報だけで最小 descriptor を返す
      return minimalDescriptor(el);
    }
  }

  // 選択中要素のサイズ変化と DOM 更新 (HMR 等) に追従
  function observeCurrent(el) {
    if (resizeObs) {
      try { resizeObs.disconnect(); } catch (e) {}
      resizeObs = null;
    }
    if (mutationObs) {
      mutationObs.disconnect();
      mutationObs = null;
    }
    if (!el) return;
    if (typeof ResizeObserver !== "undefined") {
      try {
        resizeObs = new ResizeObserver(function () { scheduleOverlayFollow(); });
        resizeObs.observe(el);
      } catch (e) {}
    }
    var documentRoot = document.documentElement || document.body;
    if (typeof MutationObserver !== "undefined" && documentRoot) {
      var opts = { childList: true, subtree: true, characterData: true, attributes: true };
      mutationObs = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var target = mutations[i].target;
          if (overlay && (target === overlay || overlay.contains(target))) continue;
          scheduleOverlayFollow();
          return;
        }
      });
      mutationObs.observe(documentRoot, opts);
      var root = el.getRootNode ? el.getRootNode() : null;
      while (root && root.nodeType === 11 && root.host) {
        mutationObs.observe(root, opts);
        root = root.host.getRootNode ? root.host.getRootNode() : null;
      }
    }
  }

  function setCurrentEl(el) {
    if (currentEl === el) return;
    currentEl = el;
    observeCurrent(el);
  }

  function isFocusableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.disabled) return false;
    if (el.hasAttribute("tabindex")) {
      var tabIndex = parseInt(el.getAttribute("tabindex") || "", 10);
      return !isNaN(tabIndex) && tabIndex >= 0;
    }
    var tag = el.nodeName.toLowerCase();
    if (tag === "a" || tag === "area") return !!el.getAttribute("href");
    return (
      tag === "button" ||
      tag === "input" ||
      tag === "select" ||
      tag === "textarea" ||
      tag === "summary" ||
      tag === "iframe" ||
      tag === "object" ||
      tag === "embed" ||
      tag === "video" ||
      tag === "audio" ||
      el.hasAttribute("contenteditable")
    );
  }

  function hasVisibleBox(el) {
    try {
      var r = el.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0) return true;
      if (typeof el.getClientRects === "function" && el.getClientRects().length) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function isKeyboardCandidate(el) {
    if (!el || el.nodeType !== 1 || el === overlay || !el.isConnected) return false;
    var tag = el.nodeName.toLowerCase();
    if (
      tag === "script" ||
      tag === "style" ||
      tag === "link" ||
      tag === "meta" ||
      tag === "title" ||
      tag === "noscript" ||
      tag === "template"
    ) {
      return false;
    }
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") {
      return false;
    }
    try {
      if (window.getComputedStyle) {
        var style = window.getComputedStyle(el);
        if (
          style &&
          (style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse")
        ) {
          return false;
        }
      }
    } catch (e) {}
    return hasVisibleBox(el) || isFocusableElement(el);
  }

  function getKeyboardCandidates() {
    if (!document.body) return [];
    var selector = [
      "a[href]",
      "button",
      "input",
      "select",
      "textarea",
      "summary",
      "iframe",
      "object",
      "embed",
      "video",
      "audio",
      "[tabindex]",
      "[role]",
      "[contenteditable]",
      "[data-testid]",
      "[data-component]",
      "[data-test]",
      "[data-cy]",
      "main",
      "header",
      "nav",
      "section",
      "article",
      "aside",
      "footer",
      "form",
      "div",
      "p",
      "ul",
      "ol",
      "li",
      "table",
      "thead",
      "tbody",
      "tr",
      "th",
      "td",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "label",
      "img",
      "svg",
      "canvas",
    ].join(",");
    var out = [];
    function collect(root) {
      var matches = root.querySelectorAll(selector);
      for (var i = 0; i < matches.length; i++) {
        if (isKeyboardCandidate(matches[i])) out.push(matches[i]);
      }
      var elements = root.querySelectorAll("*");
      for (var j = 0; j < elements.length; j++) {
        if (elements[j].shadowRoot) collect(elements[j].shadowRoot);
      }
    }
    collect(document.body);
    return out;
  }

  function revealKeyboardCandidate(el) {
    try {
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    } catch (e) {
      try {
        el.scrollIntoView();
      } catch (e2) {}
    }
  }

  function moveKeyboardSelection(delta) {
    var candidates = getKeyboardCandidates();
    if (!candidates.length) {
      setCurrentEl(null);
      hideOverlay();
      return;
    }
    var index = currentEl ? candidates.indexOf(currentEl) : -1;
    if (index < 0) index = delta < 0 ? 0 : -1;
    var nextIndex = (index + delta + candidates.length) % candidates.length;
    var next = candidates[nextIndex];
    focusCandidate(next);
  }

  function selectElement(el, responseType) {
    if (!el || el === overlay) return false;
    try {
      var payload = describe(el);
      return postToParent({ type: responseType || "uim:select", payload: payload });
    } catch (e) {
      // describe/postMessage が投げても選択イベントごと失われないよう握る
      return false;
    }
  }

  function eventElement(e) {
    try {
      var path = typeof e.composedPath === "function" ? e.composedPath() : [];
      for (var i = 0; i < path.length; i++) {
        var node = path[i];
        if (node && node.nodeType === 1 && node !== overlay) return node;
      }
    } catch (err) {}
    var target = e && e.target;
    return target && target.nodeType === 1 && target !== overlay ? target : null;
  }

  function onMove(e) {
    if (!enabled) return;
    var el = eventElement(e);
    if (!el || el === overlay) return;
    setCurrentEl(el);
    // rAF スロットル: mousemove 毎の getBoundingClientRect(強制レイアウト)を防ぐ
    scheduleOverlayFollow();
  }

  function onClick(e) {
    if (!enabled) return;
    e.preventDefault();
    e.stopPropagation();
    selectElement(eventElement(e));
    return false;
  }

  // --- キーボード: ツリー移動(↑親 ↓最初の子 ←→前後の兄弟) ---
  function isTreeNode(el) {
    var tag = el && el.nodeName ? el.nodeName.toLowerCase() : "";
    return tag !== "html" && tag !== "body" && isKeyboardCandidate(el);
  }

  function siblingCandidate(el, dir) {
    var n = dir > 0 ? el.nextElementSibling : el.previousElementSibling;
    while (n && !isTreeNode(n)) {
      n = dir > 0 ? n.nextElementSibling : n.previousElementSibling;
    }
    return n;
  }

  function firstVisibleChild(parent) {
    var n = parent.firstElementChild;
    while (n && !isTreeNode(n)) n = n.nextElementSibling;
    return n;
  }

  // open shadowRoot があればその最初の可視子へ、なければ通常の子へ降りる
  function firstChildCandidate(el) {
    if (el.shadowRoot) {
      var inner = firstVisibleChild(el.shadowRoot);
      if (inner) return inner;
    }
    return firstVisibleChild(el);
  }

  // shadowRoot の最上位からはホストへ上がる
  function parentOf(n) {
    if (n.parentElement) return n.parentElement;
    var root = n.getRootNode ? n.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  function parentCandidate(el) {
    var n = parentOf(el);
    while (n && !isTreeNode(n)) n = parentOf(n);
    return n;
  }

  function deepActiveElement() {
    var a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) {
      a = a.shadowRoot.activeElement;
    }
    return a;
  }

  function initialCandidate() {
    var active = deepActiveElement();
    if (active && active !== document.body && isTreeNode(active)) return active;
    return document.body ? firstChildCandidate(document.body) : null;
  }

  function describeCandidate(el) {
    var text = textWithBoundaries(el)
      // 制御文字・双方向制御文字・不可視文字は読み上げ領域に混ぜない(\s は U+FEFF にも一致するので空白の正規化より先に除く。改行・タブは単語区切りなので残して空白に正規化する)
      .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return { tag: el.nodeName.toLowerCase(), text: text.slice(0, 60) };
  }

  function focusCandidate(el) {
    if (!el) return;
    setCurrentEl(el);
    revealKeyboardCandidate(el);
    scheduleOverlayFollow();
    var d = describeCandidate(el);
    postToParent({ type: "uim:hover-candidate", tag: d.tag, text: d.text });
  }

  function isEditableTarget(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.nodeName.toLowerCase();
    return (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      el.isContentEditable === true ||
      el.getAttribute("contenteditable") === "" ||
      el.getAttribute("contenteditable") === "true"
    );
  }

  function onKeyDown(e) {
    if (!enabled) return;
    // IME 変換中・修飾キー付き(Shift+矢印の文字選択など)はページ本来の操作
    if (e.isComposing || e.keyCode === 229) return;
    // Shift+Tab(逆順移動)だけは例外。それ以外の修飾キー付き(Shift+矢印の文字選択など)は奪わない
    var shiftTab = e.key === "Tab" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
    if (!shiftTab && (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey)) return;

    var key = e.key;
    var realTarget = e.target;
    try {
      var path = typeof e.composedPath === "function" ? e.composedPath() : [];
      if (path.length && path[0] && path[0].nodeType === 1) realTarget = path[0];
    } catch (err) {}
    var editing = isEditableTarget(realTarget) || isEditableTarget(deepActiveElement());
    var handled = false;
    if (key === "Escape") {
      handled = true;
      setCurrentEl(null);
      hideOverlay();
      postToParent({ type: "uim:cancel" });
    } else if (editing) {
      // 入力欄ではタイピング・カーソル移動・確定キーを奪わない
      return;
    } else if (
      key === "ArrowUp" ||
      key === "ArrowDown" ||
      key === "ArrowLeft" ||
      key === "ArrowRight"
    ) {
      handled = true;
      if (!currentEl || !currentEl.isConnected) {
        focusCandidate(initialCandidate());
      } else {
        var next =
          key === "ArrowUp"
            ? parentCandidate(currentEl)
            : key === "ArrowDown"
            ? firstChildCandidate(currentEl)
            : siblingCandidate(currentEl, key === "ArrowLeft" ? -1 : 1);
        if (next) focusCandidate(next);
      }
    } else if (key === "Tab") {
      handled = true;
      moveKeyboardSelection(shiftTab ? -1 : 1);
    } else if (key === "Enter" || key === " " || key === "Spacebar") {
      handled = true;
      if (currentEl && currentEl.isConnected) selectElement(currentEl);
    }

    if (!handled) return;
    e.preventDefault();
    e.stopPropagation();
  }

  function setEnabled(v) {
    var was = enabled;
    enabled = v;
    document.documentElement.style.cursor = v ? "crosshair" : "";
    if (!v) {
      hideOverlay();
      observeCurrent(null);
      currentEl = null;
    } else if (!was) {
      // 選択モード開始時の初期候補(親は 1 秒ごとに再送するので遷移時だけ)
      focusCandidate(initialCandidate());
    }
  }

  // 層C: 親から渡された CSS を即時注入してプレビュー
  function applyPreviewCss(css) {
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "uim-preview-style";
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = css || "";
    // CSS 注入でレイアウトが変わるとオーバーレイ位置がずれるため
    // レイアウト反映後に再位置決め (二段 rAF)
    scheduleOverlayFollow();
    requestAnimationFrame(function () {
      scheduleOverlayFollow();
    });
  }

  // スクロール・リサイズ・DOM 更新時にオーバーレイを再位置決め
  function scheduleOverlayFollow() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () {
      rafPending = false;
      if (!enabled || !currentEl || !currentEl.isConnected) {
        hideOverlay();
        setCurrentEl(null);
        return;
      }
      moveOverlay(currentEl);
    });
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      isTrustedOrigin: isTrustedOrigin,
      safeProps: safeProps,
      cssPath: cssPath,
      getClasses: getClasses,
      getReactSource: getReactSource,
      textWithBoundaries: textWithBoundaries,
      minimalDescriptor: minimalDescriptor,
      describe: describe,
      isKeyboardCandidate: isKeyboardCandidate,
      getKeyboardCandidates: getKeyboardCandidates,
      eventElement: eventElement,
    };
  }

  // このスクリプトは注入された被プレビュー文書だけを inspect 対象にする。
  // ネストした同一 origin iframe からの選択イベントは relay しない。
  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("scroll", scheduleOverlayFollow, true);
  window.addEventListener("resize", scheduleOverlayFollow);
  window.addEventListener("scroll", onDocumentScroll, true);
  window.addEventListener("popstate", scheduleRouteReport);
  window.addEventListener("hashchange", scheduleRouteReport);
  hookHistory("pushState");
  hookHistory("replaceState");

  function queryPath(root, selector) {
    // ShadowRoot 自体は :scope にマッチしないため、直下の要素を起点にする。
    if (!root.host || !selector.startsWith(":scope > ")) return root.querySelector(selector);
    var parts = selector.split(" > ");
    var node = root;
    for (var i = 1; i < parts.length; i++) {
      node = Array.prototype.find.call(node.children, function (child) {
        return child.matches(parts[i]);
      });
      if (!node) return null;
    }
    return node;
  }

  function findPath(path) {
    if (typeof path !== "string" || !path || path.length > 2048) return null;
    try {
      var parts = path.split(" >>> ");
      var root = document;
      for (var i = 0; i < parts.length; i++) {
        var el = root && queryPath(root, parts[i]);
        if (!el || el === overlay) return null;
        root = el.shadowRoot;
      }
      return el;
    } catch (e) {
      return null;
    }
  }

  var stopHighlight;
  function highlight(el) {
    if (stopHighlight) stopHighlight();
    var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (el.scrollIntoView) el.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
    // 独立した枠を使い、対象の inline style と選択中の overlay を変更しない。
    var frame = document.createElement("div");
    frame.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;outline:3px solid #f59e0b;";
    document.documentElement.appendChild(frame);
    function follow() { moveOverlay(el, frame); }
    follow();
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    if (!reduced && frame.animate) frame.animate([{opacity: 1}, {opacity: 0.15}, {opacity: 1}],
      { duration: 500, iterations: 3 });
    stopHighlight = function () {
      clearTimeout(timer);
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
      frame.remove();
      stopHighlight = null;
    };
    var timer = setTimeout(stopHighlight, 1500);
  }

  var recentErrors = new Map();
  function reportError(kind, reason, source, line) {
    if (!trustedParentOrigin) return;
    try {
      var message = String((reason && reason.message) || reason).slice(0, 400);
      var now = Date.now();
      recentErrors.forEach(function (timestamp, key) {
        if (now - timestamp >= 1000) recentErrors.delete(key);
      });
      if (recentErrors.has(message) || recentErrors.size >= 5) return;
      recentErrors.set(message, now);
      var payload = { kind: kind, message: message, timestamp: now };
      if (source) payload.source = source.slice(0, 2048);
      if (line) payload.line = line;
      postToParent({ type: "uim:runtime-error", payload: payload });
    } catch (e) {}
  }
  window.addEventListener("error", function (e) {
    reportError("error", e.message || e.error, e.filename, e.lineno);
  });
  window.addEventListener("unhandledrejection", function (e) {
    reportError("unhandledrejection", e.reason);
  });

  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    if (!isTrustedOrigin(e.origin)) return;
    if (trustedParentOrigin && e.origin !== trustedParentOrigin) return;
    var d = e.data || {};
    if (d.type === "uim:select-path" || d.type === "uim:highlight") {
      if (!trustedParentOrigin) return;
      var el = findPath((d.payload || d).domPath);
      if (!el) return;
      if (d.type === "uim:select-path") selectElement(el, "uim:selected");
      else highlight(el);
      return;
    }
    trustedParentOrigin = e.origin;
    sendReady();
    // 読込直後の現在地を伝える(history を経由しない変化もここで拾う)
    reportRoute();
    if (d.type === "uim:setEnabled") setEnabled(!!d.value);
    else if (d.type === "uim:previewCss") applyPreviewCss(d.css);
    else if (d.type === "uim:navigate") navigateTo(d.path);
    else if (d.type === "uim:scrollTo") applyScroll(d.x, d.y);
    else if (d.type === "uim:ping")
      postToParent({ type: "uim:pong" });
  });

  // 起動通知
  sendReady();
})();
