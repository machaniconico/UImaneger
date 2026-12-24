import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";

afterEach(() => vi.unstubAllGlobals());

it("context は root をエンコードし、commit は選択がある時だけ files を付ける", async () => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetcher);
  await api.editContext("/demo &");
  expect(fetcher.mock.calls[0][0]).toBe("/api/edit/context?expectedRoot=%2Fdemo+%26");
  for (const files of [undefined, [], ["app.ts"]]) {
    await api.gitCommit("edit", "/demo", files);
    const init = fetcher.mock.calls.at(-1)![1]!;
    expect(JSON.parse(String(init.body))).toEqual({
      message: "edit", expectedRoot: "/demo", ...(files?.length ? { files: ["app.ts"] } : {}),
    });
  }
});
