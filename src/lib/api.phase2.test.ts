// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import type { DomDescriptor } from "./types";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const descriptor: DomDescriptor = {
  tag: "button",
  classes: [],
  attrs: {},
  domPath: "html>body>button",
};
const images = [{ mediaType: "image/png" as const, data: "QUJD" }];

afterEach(() => vi.unstubAllGlobals());

describe("api.projectFiles", () => {
  it("query と expectedRoot をエンコードして GET する", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ ok: true, files: ["a.ts"], truncated: false }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await api.projectFiles("src/日本 語&", "/tmp/my proj");
    expect(res.files).toEqual(["a.ts"]);
    const url = new URL(fetchMock.mock.calls[0][0], "http://localhost");
    expect(url.pathname).toBe("/api/project/files");
    expect(url.searchParams.get("q")).toBe("src/日本 語&");
    expect(url.searchParams.get("expectedRoot")).toBe("/tmp/my proj");
  });

  it("引数なしならクエリ文字列を付けない", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ ok: true, files: [], truncated: false }));
    vi.stubGlobal("fetch", fetchMock);
    await api.projectFiles();
    expect(fetchMock.mock.calls[0][0]).toBe("/api/project/files");
  });

  it("サーバの日本語エラーをそのまま投げる", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "プロジェクト未オープン" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      )
    );
    await expect(api.projectFiles()).rejects.toThrow("プロジェクト未オープン");
  });
});

describe("api.editCandidate images", () => {
  it("画像があれば body に含め、無ければキーを付けない", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const candidate = { file: "src/App.tsx", line: 4, preview: "x" };

    await api.editCandidate(candidate, descriptor, "赤く", undefined, undefined, "/p", images);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      instruction: "赤く",
      expectedRoot: "/p",
      images,
    });

    await api.editCandidate(candidate, descriptor, "赤く", undefined, undefined, "/p", []);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty("images");
  });
});

describe("api.editStream body", () => {
  it("targetFiles と images をそのまま /api/edit/stream へ送る", async () => {
    const sse = `data: ${JSON.stringify({ type: "result", ok: true, proposalId: "p", files: [{ file: "a", diff: "d" }] })}\n\n`;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await api.editStream(
      { targetFiles: ["a", "b"], instruction: "x", images },
      { onStage: () => {}, onProgress: () => {} }
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      targetFiles: ["a", "b"],
      instruction: "x",
      images,
    });
    expect(result.files).toEqual([{ file: "a", diff: "d" }]);
  });
});
