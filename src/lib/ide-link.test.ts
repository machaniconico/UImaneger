// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { buildIdeUrl, getPreferredIdeScheme, setPreferredIdeScheme } from "./ide-link";

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });

it("POSIX の絶対パスをセグメント単位でエンコードして行番号を付ける", () => {
  expect(buildIdeUrl("/my app/", "./src/赤 #?.tsx", 12))
    .toBe("vscode://file/my%20app/src/%E8%B5%A4%20%23%3F.tsx:12");
  expect(buildIdeUrl("/", "a%b")).toBe("vscode://file/a%25b");
});

it("Windows のドライブと区切りを保持する", () => {
  expect(buildIdeUrl("C:\\my app", "src\\app.ts", undefined, "cursor"))
    .toBe("cursor://file/C:/my%20app/src/app.ts");
});

it.each(["", " ", ".", "/etc/passwd", "D:\\a", "\\\\host\\file", "x/../a", "..\\x", "a\0b"])("拒否 %s", file => {
  expect(buildIdeUrl("/project", file)).toBeNull();
  expect(buildIdeUrl("", "a")).toBeNull();
});

it("保存した IDE を使い、ストレージ障害時は既定に戻す", () => {
  setPreferredIdeScheme("windsurf");
  expect(buildIdeUrl("/demo", "x")).toBe("windsurf://file/demo/x");
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw Error(); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error(); });
  setPreferredIdeScheme("cursor");
  expect(getPreferredIdeScheme()).toBe("vscode");
});

it.each([String.raw`\\host\share`, "//host/share"])("UNC ルートを拒否する %s", root => {
  expect(buildIdeUrl(root, "src/App.tsx")).toBeNull();
});
