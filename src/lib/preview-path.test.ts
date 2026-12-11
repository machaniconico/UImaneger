import { describe, expect, it } from "vitest";
import {
  normalizePreviewPath,
  PREVIEW_PATH_ERROR,
  PREVIEW_PATH_MAX_CHARS,
} from "./preview-path";

describe("normalizePreviewPath", () => {
  it.each([
    ["", "/"],
    ["   ", "/"],
    ["/", "/"],
    ["/settings", "/settings"],
    ["settings", "/settings"],
    ["  /a/b?tab=1#top  ", "/a/b?tab=1#top"],
    ["?q=1", "/?q=1"],
    ["#section", "/#section"],
    ["/a/../b", "/b"],
    ["/search?next=https://example.com", "/search?next=https://example.com"],
    ["/設定", "/%E8%A8%AD%E5%AE%9A"],
  ])("%j は %j にする", (input, expected) => {
    expect(normalizePreviewPath(input)).toEqual({ path: expected, error: null });
  });

  it.each([
    "http://evil.test/",
    "https://evil.test/",
    "HTTPS://evil.test/",
    "//evil.test/",
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "data:text/html,x",
    "file:///etc/passwd",
    "localhost:3000/x",
    "/\\evil.test",
    "\\\\evil.test",
    "/\t/evil.test",
    "/\n/evil.test",
    "java\nscript:alert(1)",
    "/..//evil.test",
    "/%2e%2e//evil.test",
    `/${"a".repeat(PREVIEW_PATH_MAX_CHARS)}`,
  ])("外部・危険な入力 %j は拒否して / にする", (input) => {
    expect(normalizePreviewPath(input)).toEqual({ path: "/", error: PREVIEW_PATH_ERROR });
  });
});
