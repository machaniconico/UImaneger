// @vitest-environment node
// プロキシの資源管理: クライアント切断で上流を閉じる / 応答ヘッダが来ない上流は 504。
import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { findFreePort } from "./runner.ts";
import { startProxy, type ProxyHandle } from "./proxy.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await sleep(20);
}

let up: http.Server | undefined;
let proxy: ProxyHandle | undefined;
afterEach(async () => {
  await proxy?.close();
  up?.closeAllConnections();
  await new Promise<void>((r) => (up ? up.close(() => r()) : r()));
  proxy = up = undefined;
});

let nextPort = 41000 + Math.floor(Math.random() * 15000);
async function freePort() {
  nextPort = (await findFreePort(nextPort)) + 1;
  return nextPort - 1;
}

async function setup(handler: http.RequestListener, opts: { upstreamHeaderTimeoutMs?: number } = {}) {
  up = http.createServer(handler);
  const upPort = await freePort();
  await new Promise<void>((r) => up!.listen(upPort, "127.0.0.1", r));
  const proxyPort = await freePort();
  proxy = await startProxy(upPort, proxyPort, "127.0.0.1", { parentOrigins: [], ...opts });
  return proxyPort;
}

describe("proxy resource management", () => {
  it("SSE 中にクライアントが切断したら上流の接続も閉じる", async () => {
    let upstreamClosed = false;
    const port = await setup((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const t = setInterval(() => res.write("data: x\n\n"), 20);
      res.on("close", () => {
        clearInterval(t);
        upstreamClosed = true;
      });
    });
    const clientReq = await new Promise<http.ClientRequest>((resolve) => {
      const q = http.get({ host: "127.0.0.1", port, path: "/sse", headers: { host: `127.0.0.1:${port}` } }, (r) => {
        r.on("data", () => {});
        resolve(q);
      });
      q.on("error", () => {});
    });
    clientReq.destroy();
    await waitFor(() => upstreamClosed);
    expect(upstreamClosed).toBe(true);
  });

  it("応答ヘッダが来ない上流には 504 を返す", async () => {
    const port = await setup(() => {}, { upstreamHeaderTimeoutMs: 200 });
    const status = await new Promise<number>((resolve, reject) => {
      const q = http.get({ host: "127.0.0.1", port, path: "/hang", headers: { host: `127.0.0.1:${port}` } }, (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      });
      q.on("error", reject);
    });
    expect(status).toBe(504);
  });

  it("応答開始後の長いストリームはタイムアウトで切らない", async () => {
    const port = await setup(
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: a\n\n");
        setTimeout(() => res.end("data: b\n\n"), 500);
      },
      { upstreamHeaderTimeoutMs: 200 }
    );
    const body = await new Promise<string>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/s", headers: { host: `127.0.0.1:${port}` } }, (r) => {
        let s = "";
        r.on("data", (c) => (s += c));
        r.on("end", () => resolve(s));
        r.on("error", reject);
      }).on("error", reject);
    });
    expect(body).toContain("data: b");
  });
});
