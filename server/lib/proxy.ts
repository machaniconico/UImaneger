import http from "node:http";
import { Transform, type Duplex, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  isAllowedHost,
  loopbackOrigins,
  previewParentOrigins,
} from "../middleware/security.ts";
import { env, isProduction } from "./env.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INSPECTOR_PATH = join(__dirname, "..", "inspector-client.js");
const INSPECTOR_ROUTE = "/__uim/inspector.js";
// inspector-client.js 内の許可 origin 埋め込み位置(配信時に JSON 配列へ置き換える)。
const PARENT_ORIGINS_PLACEHOLDER = "/*__UIM_PARENT_ORIGINS__*/ []";
const HTML_SNIFF_BYTES = 1024;
// 上流が応答ヘッダを返すまでの上限。応答開始後(SSE など)の長いストリームは切らない。
export const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;

let inspectorScript: string | null | undefined;
function getInspectorScript(): string | null {
  if (inspectorScript === undefined) {
    try {
      inspectorScript = readFileSync(INSPECTOR_PATH, "utf8");
    } catch {
      inspectorScript = null;
    }
  }
  return inspectorScript || null;
}

/** 許可する親 origin を本文に埋め込んだ inspector。埋め込み位置が無ければ配信しない。 */
function inspectorScriptFor(parentOrigins: readonly string[]): string | null {
  const script = getInspectorScript();
  if (!script || !script.includes(PARENT_ORIGINS_PLACEHOLDER)) return null;
  return script.replace(PARENT_ORIGINS_PLACEHOLDER, () => JSON.stringify(parentOrigins));
}

function inspectorTag(): string {
  if (!getInspectorScript()) return "";
  return `\n<script data-uim-inspector src="${INSPECTOR_ROUTE}"></script>\n`;
}

class HtmlInjectionTransform extends Transform {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private injected = false;

  constructor(private readonly tag: string) {
    super();
  }

  private emitAvailable(final: boolean): void {
    if (this.injected) {
      if (this.pending) this.push(this.pending);
      this.pending = "";
      return;
    }

    const match = /<\/body\s*>/i.exec(this.pending);
    if (match?.index !== undefined) {
      const end = match.index + match[0].length;
      this.push(
        this.pending.slice(0, match.index) +
          this.tag +
          this.pending.slice(match.index, end)
      );
      this.pending = this.pending.slice(end);
      this.injected = true;
      if (this.pending) this.push(this.pending);
      this.pending = "";
      return;
    }

    if (final) {
      this.push(this.pending + this.tag);
      this.pending = "";
      this.injected = true;
      return;
    }

    // 閉じタグがチャンクを跨いでも検出できる分だけ末尾を保持する。
    const tailLength = 256;
    if (this.pending.length > tailLength) {
      this.push(this.pending.slice(0, -tailLength));
      this.pending = this.pending.slice(-tailLength);
    }
  }

  _transform(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: TransformCallback
  ): void {
    try {
      this.pending += this.decoder.write(
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      );
      this.emitAvailable(false);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  _flush(callback: TransformCallback): void {
    try {
      this.pending += this.decoder.end();
      this.emitAvailable(true);
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }
}

function mediaType(contentType: string): string {
  return contentType.split(";", 1)[0].trim().toLowerCase();
}

function htmlContentType(contentType: string): boolean {
  const type = mediaType(contentType);
  return type === "text/html";
}

function frameableDocumentType(contentType: string): boolean {
  const type = mediaType(contentType);
  return type === "text/html" || type === "application/xhtml+xml";
}

function addSelfSource(directive: string, targetName?: string): string {
  const parts = directive.trim().split(/\s+/);
  const parsedName = parts.shift() || "script-src";
  const name = targetName ?? parsedName;
  const sources = parts.filter((part) => part.toLowerCase() !== "'none'");
  if (!sources.some((part) => part.toLowerCase() === "'self'")) {
    sources.push("'self'");
  }
  return [name, ...sources].join(" ");
}

function rewriteCspPolicy(
  policy: string,
  frameAncestors: string,
  allowInspector: boolean
): string {
  const directives = policy
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  let hasFrameAncestors = false;
  let hasScriptDirective = false;
  let defaultSrcDirective: string | null = null;

  const rewritten = directives.map((directive) => {
    const name = directive.split(/\s+/, 1)[0].toLowerCase();
    if (name === "frame-ancestors") {
      hasFrameAncestors = true;
      return frameAncestors;
    }
    if (!allowInspector) return directive;
    if (name === "script-src" || name === "script-src-elem") {
      hasScriptDirective = true;
      return addSelfSource(directive);
    }
    if (name === "default-src" && defaultSrcDirective === null) {
      defaultSrcDirective = directive;
    }
    return directive;
  });

  if (!hasFrameAncestors) rewritten.push(frameAncestors);
  if (allowInspector && !hasScriptDirective && defaultSrcDirective !== null) {
    rewritten.push(addSelfSource(defaultSrcDirective, "script-src-elem"));
  }
  return rewritten.join("; ");
}

function rewriteCspHeader(
  value: http.OutgoingHttpHeader | undefined,
  frameAncestors: string,
  allowInspector: boolean
): string | string[] {
  const rewrite = (headerValue: string): string => {
    const policies = headerValue
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (policies.length === 0) return frameAncestors;
    return policies
      .map((part) => rewriteCspPolicy(part, frameAncestors, allowInspector))
      .join(", ");
  };
  if (Array.isArray(value)) return value.map(rewrite);
  if (typeof value === "string") return rewrite(value);
  return frameAncestors;
}

function setOutgoingHeader(
  headers: http.OutgoingHttpHeaders,
  name: string,
  value: http.OutgoingHttpHeader
): void {
  (headers as Record<string, http.OutgoingHttpHeader | undefined>)[name] = value;
}

function charsetFromContentType(contentType: string): string | null {
  for (const part of contentType.split(";").slice(1)) {
    const [name, ...valueParts] = part.split("=");
    if (name?.trim().toLowerCase() !== "charset") continue;
    const value = valueParts.join("=").trim();
    if (!value) return null;
    return value.replace(/^["']|["']$/g, "").toLowerCase();
  }
  return null;
}

function injectableCharset(contentType: string): boolean {
  const charset = charsetFromContentType(contentType);
  return (
    !charset ||
    charset === "utf-8" ||
    charset === "utf8" ||
    charset === "us-ascii"
  );
}

function sniffHtmlBody(body: Buffer): boolean {
  const leading = body
    .subarray(0, HTML_SNIFF_BYTES)
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  return leading.startsWith("<!doctype html") || leading.startsWith("<html");
}

function sniffHtmlStart(body: Buffer): "html" | "non-html" | "unknown" {
  const leading = body
    .subarray(0, HTML_SNIFF_BYTES)
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  if (leading.startsWith("<!doctype html") || leading.startsWith("<html")) {
    return "html";
  }
  if (!leading) return body.byteLength >= HTML_SNIFF_BYTES ? "non-html" : "unknown";
  if ("<!doctype html".startsWith(leading) || "<html".startsWith(leading)) {
    return "unknown";
  }
  return "non-html";
}

function rewriteLocationValue(
  value: string | undefined,
  targetHost: string,
  proxyPort: number
): string | undefined {
  if (!value) return value;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return value;
  let target: URL;
  try {
    target = new URL(`http://${targetHost}`);
  } catch {
    return value;
  }
  const normalizeHost = (hostname: string) =>
    hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopbackAliases = new Set(["localhost", "127.0.0.1", "::1"]);
  const sourceHost = normalizeHost(url.hostname);
  const expectedHost = normalizeHost(target.hostname);
  const sourcePort = Number(
    url.port || (url.protocol === "https:" ? "443" : "80")
  );
  const expectedPort = Number(target.port || "80");
  const sameHost =
    sourceHost === expectedHost ||
    (loopbackAliases.has(sourceHost) && loopbackAliases.has(expectedHost));
  if (!sameHost || sourcePort !== expectedPort) return value;
  return `http://localhost:${proxyPort}${url.pathname}${url.search}${url.hash}`;
}

function rewriteLocationHeader(
  value: http.OutgoingHttpHeader | undefined,
  targetHost: string,
  proxyPort: number
): string | undefined {
  if (typeof value === "string") {
    return rewriteLocationValue(value, targetHost, proxyPort);
  }
  if (Array.isArray(value)) {
    return rewriteLocationValue(value[0], targetHost, proxyPort);
  }
  if (typeof value === "number") return String(value);
  return undefined;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function withoutHopByHopHeaders(
  headers: http.IncomingHttpHeaders,
  opts?: { keepUpgrade?: boolean }
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { ...headers };
  const connection = headers.connection;
  const connectionTokens = Array.isArray(connection)
    ? connection.join(",")
    : connection ?? "";
  for (const token of connectionTokens.split(",")) {
    const key = token.trim().toLowerCase();
    if (key) delete out[key];
  }
  for (const key of HOP_BY_HOP_HEADERS) {
    if (opts?.keepUpgrade && (key === "connection" || key === "upgrade")) {
      continue;
    }
    delete out[key];
  }
  return out;
}

function writeProxyError(
  res: http.ServerResponse,
  targetPort: number,
  err: Error
): void {
  console.error(
    `[UImaneger] proxy error (target :${targetPort}):`,
    err.message
  );
  if (!res.headersSent) {
    res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end("UImaneger proxy error: " + err.message);
  } else if (!res.writableEnded) {
    res.destroy(err);
  }
}

export interface ProxyHandle {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

/**
 * targetPort の dev server を中継し、HTML に inspector を注入するプロキシを proxyPort で起動。
 * WebSocket(HMR) は透過。
 */
export function startProxy(
  targetPort: number,
  proxyPort: number,
  targetHostname: "127.0.0.1" | "::1" = "127.0.0.1",
  options: {
    parentOrigins?: readonly string[];
    inspector?: boolean;
    upstreamHeaderTimeoutMs?: number;
  } = {}
): Promise<ProxyHandle> {
  const targetHost = `${targetHostname === "::1" ? "[::1]" : targetHostname}:${targetPort}`;
  const sockets = new Set<Duplex>();
  const allowedOrigins = new Set(loopbackOrigins([proxyPort]));
  // プレビューを埋め込める親は UI の origin だけ。CSP frame-ancestors と inspector の両方に入れる。
  const parentOrigins = [
    ...(options.parentOrigins ??
      previewParentOrigins({
        serverPort: env.serverPort,
        clientPort: isProduction() ? null : env.clientPort,
      })),
  ];
  const frameAncestors = ["frame-ancestors", "'self'", ...parentOrigins].join(" ");

  // DNS rebinding / 他 origin からの読み取り対策。upstream へ接続する前に判定する。
  // Sec-Fetch-Site は見ない(UI からの iframe 表示は cross-site ナビゲーションになるため)。
  function rejectReason(req: http.IncomingMessage): string | null {
    const host = req.headers.host;
    if (!host || !isAllowedHost(host)) return "Host header is not a loopback name";
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      return "Origin is not allowed";
    }
    return null;
  }

  function trackSocket<T extends Duplex>(socket: T): T {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  }

  function handleUpstreamResponse(
    proxyRes: http.IncomingMessage,
    _req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const ct = String(proxyRes.headers["content-type"] || "");
    const declaredHtml = htmlContentType(ct);
    const declaredDocument = frameableDocumentType(ct);
    const mustSniff = ct.trim() === "";
    const contentEncoding = String(
      proxyRes.headers["content-encoding"] || ""
    ).trim().toLowerCase();
    const encoded = Boolean(contentEncoding && contentEncoding !== "identity");

    const headers = withoutHopByHopHeaders(proxyRes.headers);
    const cspPolicies = proxyRes.headersDistinct?.["content-security-policy"];
    if (cspPolicies?.length) {
      setOutgoingHeader(headers, "content-security-policy", cspPolicies);
    }
    // location は存在する時だけ書き換える。非リダイレクト応答(location 無し)で
    // undefined を代入すると res.writeHead が ERR_HTTP_INVALID_HEADER_VALUE を投げる。
    if (headers.location !== undefined) {
      headers.location = rewriteLocationHeader(
        headers.location,
        targetHost,
        proxyPort
      );
    }

    const responseHeaders = (isHtml: boolean): http.OutgoingHttpHeaders => {
      const next: http.OutgoingHttpHeaders = { ...headers };
      // HTML と判定できない応答(Content-Type なしの圧縮応答など)や非 HTML も、埋め込める
      // 親を UI の origin に限り、inspector 用のスクリプト許可は HTML だけに付ける。
      // x-frame-options を外すのは埋め込み対象の HTML・XHTML 文書だけ。
      if (isHtml || declaredDocument) delete next["x-frame-options"];
      setOutgoingHeader(
        next,
        "content-security-policy",
        rewriteCspHeader(next["content-security-policy"], frameAncestors, isHtml && options.inspector !== false)
      );
      return next;
    };

    // ターゲット dev server が応答中にリセットしても unhandled "error" に
    // 昇格しないように、分岐前に error ハンドラを取り付ける(HTML / pipe 両パス共通)。
    let upstreamErrored = false;
    const onUpstreamError = (err: Error) => {
      if (upstreamErrored) return;
      upstreamErrored = true;
      console.error(
        `[UImaneger] proxy upstream error (target :${targetPort}):`,
        err.message
      );
      if (!res.headersSent) {
        try {
          res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
          res.end("UImaneger proxy upstream error: " + err.message);
        } catch {
          try {
            res.end();
          } catch {
            // 既に閉じているなら無視
          }
        }
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
    };
    proxyRes.on("error", onUpstreamError);
    proxyRes.on("aborted", () =>
      onUpstreamError(new Error("upstream response aborted"))
    );
    res.on("error", (err) => {
      // クライアント側ソケットが去った場合の unhandled error 抑制
      console.error(
        `[UImaneger] proxy client response error (target :${targetPort}):`,
        err.message
      );
    });

    const sendBufferedResponse = (rawBody: Buffer, isHtml: boolean) => {
      if (upstreamErrored || res.destroyed || res.writableEnded) return;
      const outgoingHeaders = responseHeaders(isHtml);
      if (!isHtml || options.inspector === false || !injectableCharset(ct)) {
        res.writeHead(proxyRes.statusCode || 200, outgoingHeaders);
        res.end(rawBody);
        return;
      }

      let body = rawBody.toString("utf8");
      const tag = inspectorTag();
      if (tag) {
        if (/<\/body\s*>/i.test(body)) {
          body = body.replace(/<\/body\s*>/i, `${tag}$&`);
        } else {
          body += tag;
        }
      }
      delete outgoingHeaders["content-length"];
      delete outgoingHeaders["content-encoding"];
      delete outgoingHeaders["transfer-encoding"];
      outgoingHeaders["content-length"] = String(Buffer.byteLength(body));
      res.writeHead(proxyRes.statusCode || 200, outgoingHeaders);
      res.end(body);
    };

    const streamHtmlResponse = (initialChunks: Buffer[] = []) => {
      const outgoingHeaders = responseHeaders(true);
      const tag = options.inspector === false ? "" : inspectorTag();
      if (!tag || !injectableCharset(ct)) {
        res.writeHead(proxyRes.statusCode || 200, outgoingHeaders);
        for (const chunk of initialChunks) res.write(chunk);
        proxyRes.pipe(res);
        return;
      }

      delete outgoingHeaders["content-length"];
      delete outgoingHeaders["content-encoding"];
      delete outgoingHeaders["transfer-encoding"];
      res.writeHead(proxyRes.statusCode || 200, outgoingHeaders);
      const injector = new HtmlInjectionTransform(tag);
      injector.on("error", onUpstreamError);
      injector.pipe(res);
      for (const chunk of initialChunks) injector.write(chunk);
      proxyRes.pipe(injector);
    };

    const statusCode = proxyRes.statusCode || 200;
    const bodyless =
      _req.method === "HEAD" ||
      statusCode === 204 ||
      statusCode === 304 ||
      (statusCode >= 100 && statusCode < 200);
    if (bodyless || encoded) {
      res.writeHead(statusCode, responseHeaders(declaredHtml));
      proxyRes.pipe(res);
      return;
    }

    if (declaredHtml) {
      streamHtmlResponse();
      return;
    }

    if (!mustSniff) {
      res.writeHead(statusCode, responseHeaders(declaredHtml));
      proxyRes.pipe(res);
      return;
    }

    const chunks: Buffer[] = [];
    const streamBufferedThenPipe = () => {
      proxyRes.pause();
      proxyRes.off("data", onSniffData);
      proxyRes.off("end", onSniffEnd);
      res.writeHead(statusCode, responseHeaders(false));
      for (const chunk of chunks) {
        res.write(chunk);
      }
      proxyRes.pipe(res);
      proxyRes.resume();
    };
    const streamBufferedAsHtml = () => {
      proxyRes.pause();
      proxyRes.off("data", onSniffData);
      proxyRes.off("end", onSniffEnd);
      streamHtmlResponse(chunks);
      proxyRes.resume();
    };
    function onSniffData(c: Buffer) {
      chunks.push(Buffer.from(c));
      const buffered = Buffer.concat(chunks);
      const decision = sniffHtmlStart(buffered);
      if (decision === "html") {
        streamBufferedAsHtml();
        return;
      }
      if (decision === "non-html" || buffered.byteLength >= HTML_SNIFF_BYTES) {
        streamBufferedThenPipe();
      }
    }
    function onSniffEnd() {
      const rawBody = Buffer.concat(chunks);
      sendBufferedResponse(rawBody, sniffHtmlBody(rawBody));
    }
    proxyRes.on("data", onSniffData);
    proxyRes.on("end", onSniffEnd);
  }

  const server = http.createServer((req, res) => {
    const rejected = rejectReason(req);
    if (rejected) {
      const destroyResponse = () => res.destroy();
      req.on("error", destroyResponse);
      res.on("error", destroyResponse);
      const body = `Forbidden: ${rejected}`;
      res.writeHead(403, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    let requestPath = "/";
    try {
      requestPath = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      // 不正な URL は upstream に委ねる。
    }
    if (requestPath === INSPECTOR_ROUTE) {
      const script = options.inspector === false ? null : inspectorScriptFor(parentOrigins);
      if (!script) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Inspector script is unavailable");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, {
          allow: "GET, HEAD",
          "content-type": "text/plain; charset=utf-8",
        });
        res.end("Method Not Allowed");
        return;
      }
      const length = Buffer.byteLength(script);
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "content-length": String(length),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : script);
      return;
    }

    const headers = withoutHopByHopHeaders(req.headers);
    headers.host = targetHost;
    // gzip を避けて本文を確実に書き換えられるように
    headers["accept-encoding"] = "identity";

    const proxyReq = http.request(
      {
        host: targetHostname,
        port: targetPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (proxyRes) => handleUpstreamResponse(proxyRes, req, res)
    );

    let upstreamRes: http.IncomingMessage | undefined;
    const headerTimeoutMs =
      options.upstreamHeaderTimeoutMs ?? UPSTREAM_HEADER_TIMEOUT_MS;
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    const clearHeaderTimer = () => {
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = undefined;
      }
      req.off("data", resetActivityTimer);
      proxyReq.off("drain", resetActivityTimer);
    };
    const onUpstreamTimeout = () => {
      if (upstreamRes || res.headersSent) return;
      clearHeaderTimer();
      console.error(
        `[UImaneger] proxy upstream timeout (target :${targetPort}, ${headerTimeoutMs}ms)`
      );
      req.unpipe(proxyReq);
      // 送信途中の未読バイトが残ったまま Connection: close すると、Windows では
      // TCP RST が飛んでクライアントが 504 を読む前に ECONNRESET になりうる。
      // 応答フラッシュ中は受信バッファを捨て、一定時間後にソケットを確実に閉じる。
      req.resume();
      res.writeHead(504, {
        "content-type": "text/plain; charset=utf-8",
        connection: "close",
      });
      res.end("UImaneger proxy: upstream did not respond in time", () => {
        const clientSocket = res.socket;
        if (!clientSocket || clientSocket.destroyed) return;
        const closeTimer = setTimeout(() => {
          if (!clientSocket.destroyed) clientSocket.destroy();
        }, 500);
        closeTimer.unref();
        clientSocket.once("close", () => clearTimeout(closeTimer));
      });
      proxyReq.socket?.resetAndDestroy();
      proxyReq.destroy();
    };
    const resetActivityTimer = () => {
      if (upstreamRes || res.headersSent || res.destroyed) return;
      if (headerTimer) clearTimeout(headerTimer);
      headerTimer = setTimeout(onUpstreamTimeout, headerTimeoutMs);
      headerTimer.unref();
    };
    // 転送進捗(data/drain)がある低速アップロードは許容しつつ、
    // 上流の読み込み停止による停滞や finish 後の無応答を headerTimeoutMs で 504 にする。
    req.on("data", resetActivityTimer);
    proxyReq.on("drain", resetActivityTimer);
    proxyReq.once("finish", resetActivityTimer);
    resetActivityTimer();
    proxyReq.on("response", (proxyRes) => {
      upstreamRes = proxyRes;
      clearHeaderTimer();
    });
    // クライアントが去ったら上流も閉じる(SSE・応答待ちの接続を残さない)。
    res.on("close", () => {
      clearHeaderTimer();
      if (!res.writableFinished) {
        proxyReq.destroy();
        upstreamRes?.destroy();
      }
    });

    proxyReq.on("error", (err) => {
      clearHeaderTimer();
      if (res.destroyed || res.writableEnded) return;
      writeProxyError(res, targetPort, err);
    });
    req.on("error", (err) => {
      clearHeaderTimer();
      proxyReq.destroy(err);
    });
    req.pipe(proxyReq);
  });
  server.on("connection", (socket) => {
    trackSocket(socket);
  });
  server.on("upgrade", (req, socket, head) => {
    trackSocket(socket);
    const rejected = rejectReason(req);
    if (rejected) {
      socket.on("error", () => socket.destroy());
      const body = `Forbidden: ${rejected}`;
      // end() だけでは相手が FIN を返さない限り接続が残るので、書き終えたら破棄する。
      socket.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
        () => socket.destroy()
      );
      return;
    }
    const headers = withoutHopByHopHeaders(req.headers, { keepUpgrade: true });
    headers.host = targetHost;
    headers.connection = req.headers.connection ?? "Upgrade";
    if (req.headers.upgrade) headers.upgrade = req.headers.upgrade;

    const proxyReq = http.request({
      host: targetHostname,
      port: targetPort,
      method: req.method,
      path: req.url,
      headers,
    });
    const upgradeTimeoutMs =
      options.upstreamHeaderTimeoutMs ?? UPSTREAM_HEADER_TIMEOUT_MS;
    let upgradeSettled = false;
    let upgradeTimer: ReturnType<typeof setTimeout> | undefined;
    const clearUpgradeTimer = () => {
      if (upgradeTimer) {
        clearTimeout(upgradeTimer);
        upgradeTimer = undefined;
      }
    };
    const earlyClientChunks: Buffer[] = [];
    let earlyClientBytes = 0;
    const onEarlyData = (chunk: Buffer) => {
      earlyClientBytes += chunk.byteLength;
      if (earlyClientBytes > 64 * 1024) {
        onClientCloseBeforeUpgrade();
        return;
      }
      earlyClientChunks.push(chunk);
    };
    const cleanupPreUpgradeListeners = () => {
      socket.off("data", onEarlyData);
      socket.off("end", onClientCloseBeforeUpgrade);
      socket.off("close", onClientCloseBeforeUpgrade);
    };
    const onClientCloseBeforeUpgrade = () => {
      clearUpgradeTimer();
      cleanupPreUpgradeListeners();
      if (!upgradeSettled) {
        upgradeSettled = true;
        proxyReq.destroy();
        socket.destroy();
      }
    };
    // http.Server の upgrade ソケットは既定で paused かつ allowHalfOpen のため、
    // 101 応答前のクライアント切断(FIN)を即検知できるよう flowing にして待機する。
    socket.on("data", onEarlyData);
    socket.once("end", onClientCloseBeforeUpgrade);
    socket.once("close", onClientCloseBeforeUpgrade);
    socket.on("error", () => {
      clearUpgradeTimer();
      cleanupPreUpgradeListeners();
      if (!upgradeSettled) {
        upgradeSettled = true;
      }
      proxyReq.destroy();
    });
    proxyReq.once("finish", () => {
      if (upgradeSettled || socket.destroyed) return;
      upgradeTimer = setTimeout(() => {
        if (upgradeSettled) return;
        upgradeSettled = true;
        cleanupPreUpgradeListeners();
        console.error(
          `[UImaneger] proxy websocket upgrade timeout (target :${targetPort}, ${upgradeTimeoutMs}ms)`
        );
        proxyReq.destroy();
        if (!socket.destroyed) {
          socket.end(
            "HTTP/1.1 504 Gateway Timeout\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
            () => socket.destroy()
          );
        }
      }, upgradeTimeoutMs);
      upgradeTimer.unref();
    });

    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      upgradeSettled = true;
      clearUpgradeTimer();
      cleanupPreUpgradeListeners();
      trackSocket(proxySocket);
      // The browser can close the preview while Vite is sending an HMR update.
      proxySocket.on("error", () => socket.destroy());
      if (socket.destroyed) {
        proxySocket.destroy();
        return;
      }
      socket.once("close", () => proxySocket.destroy());
      socket.write(
        [
          `HTTP/${proxyRes.httpVersion} ${proxyRes.statusCode} ${proxyRes.statusMessage}`,
          ...Object.entries(proxyRes.headers).flatMap(([name, value]) => {
            if (value === undefined) return [];
            if (Array.isArray(value)) return value.map((v) => `${name}: ${v}`);
            return [`${name}: ${value}`];
          }),
          "",
          "",
        ].join("\r\n")
      );
      if (proxyHead.length) socket.write(proxyHead);
      if (head.length) proxySocket.write(head);
      for (const chunk of earlyClientChunks) proxySocket.write(chunk);
      earlyClientChunks.length = 0;
      proxySocket.pipe(socket);
      socket.pipe(proxySocket);
    });
    proxyReq.on("response", (proxyRes) => {
      upgradeSettled = true;
      clearUpgradeTimer();
      cleanupPreUpgradeListeners();
      socket.once("close", () => proxyRes.destroy());
      socket.write(
        [
          `HTTP/${proxyRes.httpVersion} ${proxyRes.statusCode} ${proxyRes.statusMessage}`,
          ...Object.entries(proxyRes.headers).flatMap(([name, value]) => {
            if (value === undefined) return [];
            if (Array.isArray(value)) return value.map((v) => `${name}: ${v}`);
            return [`${name}: ${value}`];
          }),
          "",
          "",
        ].join("\r\n")
      );
      proxyRes.pipe(socket);
    });
    proxyReq.on("error", (err) => {
      const wasSettled = upgradeSettled;
      upgradeSettled = true;
      clearUpgradeTimer();
      cleanupPreUpgradeListeners();
      if (wasSettled) return;
      console.error(
        `[UImaneger] proxy websocket error (target :${targetPort}):`,
        err.message
      );
      if (!socket.destroyed) {
        socket.end(
          "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n"
        );
      }
    });
    proxyReq.end();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(proxyPort, "127.0.0.1", () => {
      server.off("error", reject);
      let closePromise: Promise<void> | null = null;
      resolve({
        server,
        port: proxyPort,
        close: () => {
          closePromise ??= new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              resolve();
            };
            const timer = setTimeout(done, 4_000);
            server.close(() => {
              clearTimeout(timer);
              done();
            });
            if (typeof server.closeAllConnections === "function") {
              server.closeAllConnections();
            }
            for (const s of sockets) {
              if (!s.destroyed) s.destroy();
            }
          });
          return closePromise;
        },
      });
    });
  });
}
