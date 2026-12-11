// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api } from "./api.ts";

describe("GET /project/subapps", () => {
  let root = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "uim-subapps-"));
    mkdirSync(join(root, "apps", "web"), { recursive: true });
    writeFileSync(join(root, "apps", "web", "index.html"), "<h1>web</h1>");
    writeFileSync(join(root, "file.txt"), "x");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const get = (value?: string) =>
    api.request(
      value === undefined
        ? "/project/subapps"
        : `/project/subapps?root=${encodeURIComponent(value)}`
    );

  it("指定ディレクトリのサブアプリ候補を返す", async () => {
    const res = await get(root);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      root,
      apps: [
        {
          name: "web",
          relPath: "apps/web",
          path: join(root, "apps", "web"),
          framework: "Static",
        },
      ],
    });
  });

  it.each([
    ["未指定", () => undefined],
    ["空文字", () => " "],
    ["NUL を含む", () => `${root}\0`],
    ["存在しない", () => join(root, "missing")],
    ["ファイル", () => join(root, "file.txt")],
  ])("root が%sなら 400", async (_label, value) => {
    expect((await get(value())).status).toBe(400);
  });
});
