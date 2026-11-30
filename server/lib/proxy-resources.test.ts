// @vitest-environment node
// プロキシの資源管理: クライアント切断で上流を閉じる / 応答ヘッダが来ない上流は 504。
import { describe, it, expect, afterEach } from "vitest";
import { randomInt } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { findFreePort } from "./runner.ts";
import { startProxy, type ProxyHandle } from "./proxy.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await sleep(20);
}

let up: http.Server | undefined;
let proxy: ProxyHandle | undefined;
const upgradeSockets = new Set<net.Socket>();
afterEach(async () => {
  for (const s of upgradeSockets) s.destroy();
  upgradeSockets.clear();
  await proxy?.close();
  up?.closeAllConnections();
  await new Promise<void>((r) => (up ? up.close(() => r()) : r()));
  proxy = up = undefined;
});

let nextPort = randomInt(41000, 56000);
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

  it("低速アップロードは本文送信完了前に 504 にしない", async () => {
    const port = await setup(
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(`received:${Buffer.concat(chunks).toString("utf8")}`);
        });
      },
      { upstreamHeaderTimeoutMs: 200 }
    );
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/upload",
          headers: {
            host: `127.0.0.1:${port}`,
            "content-type": "text/plain",
          },
        },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        }
      );
      req.on("error", reject);
      req.write("part1-");
      setTimeout(() => req.write("part2-"), 110);
      setTimeout(() => req.write("part3-"), 220);
      setTimeout(() => req.end("part4"), 330);
    });
    expect(result.status).toBe(200);
    expect(result.body).toBe("received:part1-part2-part3-part4");
  });

  it("上流が読み込みを止めて停滞したアップロードは finish 前でも 504 にし上流を閉じる", async () => {
    let upstreamClosed = false;
    let upstreamReq: http.IncomingMessage | undefined;
    const port = await setup(
      (req, res) => {
        upstreamReq = req;
        req.pause();
        req.socket.on("error", () => {});
        req.socket.on("close", () => {
          upstreamClosed = true;
        });
        res.on("close", () => {
          upstreamClosed = true;
        });
      },
      { upstreamHeaderTimeoutMs: 200 }
    );
    const total = 128 * 1024 * 1024;
    const status = await new Promise<number>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        fn();
      };
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/stalled-upload",
          headers: {
            host: `127.0.0.1:${port}`,
            "content-type": "application/octet-stream",
            "content-length": String(total),
          },
        },
        (res) => {
          res.resume();
          const code = res.statusCode ?? 0;
          req.destroy();
          done(() => resolve(code));
        }
      );
      req.on("error", () => {});
      const chunk = Buffer.alloc(256 * 1024, 0x61);
      let sent = 0;
      const pump = () => {
        while (!settled && sent < total && !req.destroyed) {
          sent += chunk.length;
          if (!req.write(chunk)) {
            req.once("drain", pump);
            return;
          }
        }
        if (!settled && !req.destroyed) req.end();
      };
      pump();
      const guard = setTimeout(
        () => done(() => reject(new Error("stalled upload did not time out"))),
        8000
      );
    });
    expect(status).toBe(504);
    // pause していた上流ソケットの読み取りを再開すると、プロキシ側で切断済み(RST/EOF)のため即座に close する
    upstreamReq?.resume();
    await waitFor(() => upstreamClosed);
    expect(upstreamClosed).toBe(true);
  }, 15_000);

  it("504 タイムアウト後に上流ソケットが閉じる", async () => {
    let upstreamClosed = false;
    const port = await setup(
      (req, res) => {
        req.socket.on("close", () => {
          upstreamClosed = true;
        });
        res.on("close", () => {
          upstreamClosed = true;
        });
      },
      { upstreamHeaderTimeoutMs: 150 }
    );
    const status = await new Promise<number>((resolve, reject) => {
      const q = http.get(
        { host: "127.0.0.1", port, path: "/hang", headers: { host: `127.0.0.1:${port}` } },
        (r) => {
          r.resume();
          resolve(r.statusCode ?? 0);
        }
      );
      q.on("error", reject);
    });
    expect(status).toBe(504);
    await waitFor(() => upstreamClosed);
    expect(upstreamClosed).toBe(true);
  });

  it("101 を返さない WebSocket Upgrade は期限で 504 を返し上流ソケットを閉じる", async () => {
    let upstreamSocketClosed = false;
    const port = await setup(() => {}, { upstreamHeaderTimeoutMs: 150 });
    up!.on("upgrade", (_req, duplex) => {
      const socket = duplex as net.Socket;
      upgradeSockets.add(socket);
      socket.on("error", () => {});
      // http.Server のソケットは allowHalfOpen=true のため、FIN 受信(end) で切断を観測する
      socket.once("end", () => {
        upstreamSocketClosed = true;
        socket.end();
      });
      socket.once("close", () => {
        upstreamSocketClosed = true;
      });
      socket.resume();
      // 101 を返さず放置
    });

    const response = await new Promise<string>((resolve, reject) => {
      const client = net.connect(port, "127.0.0.1", () => {
        client.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      let data = "";
      client.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      client.on("end", () => resolve(data));
      client.on("close", () => resolve(data));
      client.on("error", reject);
    });
    expect(response).toContain("504");
    await waitFor(() => upstreamSocketClosed);
    expect(upstreamSocketClosed).toBe(true);
  });

  it("101 応答前の WebSocket クライアント切断で上流ソケットを閉じる", async () => {
    let upstreamUpgradeSeen = false;
    let upstreamSocketClosed = false;
    const port = await setup(() => {}, { upstreamHeaderTimeoutMs: 10_000 });
    up!.on("upgrade", (_req, duplex) => {
      const socket = duplex as net.Socket;
      upgradeSockets.add(socket);
      upstreamUpgradeSeen = true;
      socket.on("error", () => {});
      socket.once("end", () => {
        upstreamSocketClosed = true;
        socket.end();
      });
      socket.once("close", () => {
        upstreamSocketClosed = true;
      });
      socket.resume();
      // 101 を返さず放置
    });

    const client = net.connect(port, "127.0.0.1", () => {
      client.write(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    client.on("error", () => {});
    await waitFor(() => upstreamUpgradeSeen);
    expect(upstreamUpgradeSeen).toBe(true);
    client.destroy();
    await waitFor(() => upstreamSocketClosed, 1500);
    expect(upstreamSocketClosed).toBe(true);
  });
});
