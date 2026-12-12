// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IMAGE_MAX_BYTES_EACH,
  IMAGE_MAX_BYTES_TOTAL,
  base64Bytes,
  checkNewImage,
  imageDataUrl,
  imageFilesFromTransfer,
  readFileAsBase64,
  shrinkToLimit,
} from "./image-attach";
import type { AttachedImage } from "./image-attach";

const attached = (bytes: number, i = 0): AttachedImage => ({
  id: `i${i}`,
  name: `a${i}.png`,
  mediaType: "image/png",
  data: "QUJD",
  bytes,
});

describe("base64Bytes", () => {
  it("パディングを考慮したデコード後サイズを返す", () => {
    expect(base64Bytes("QUJD")).toBe(3);
    expect(base64Bytes("QUI=")).toBe(2);
    expect(base64Bytes("QQ==")).toBe(1);
    expect(base64Bytes(Buffer.alloc(1000).toString("base64"))).toBe(1000);
  });
});

describe("checkNewImage", () => {
  const ok = { name: "x.png", type: "image/png", bytes: 100 };

  it("条件を満たせば null", () => {
    expect(checkNewImage([], ok)).toBeNull();
  });

  it("4 枚目は件数エラー(日本語)", () => {
    const three = [attached(1, 0), attached(1, 1), attached(1, 2)];
    expect(checkNewImage(three, ok)).toBe("画像は 3 枚まで添付できます");
  });

  it("許可外の形式を拒否し、ファイル名を示す", () => {
    expect(checkNewImage([], { name: "a.svg", type: "image/svg+xml", bytes: 1 })).toBe(
      "「a.svg」は対応していない形式です(PNG / JPEG / WebP / GIF のみ)"
    );
    expect(checkNewImage([], { name: "a.txt", type: "", bytes: 1 })).toContain("対応していない形式");
  });

  it("1 枚 1 MiB ちょうどは通り、超えると拒否する", () => {
    expect(checkNewImage([], { ...ok, bytes: IMAGE_MAX_BYTES_EACH })).toBeNull();
    expect(checkNewImage([], { ...ok, bytes: IMAGE_MAX_BYTES_EACH + 1 })).toBe(
      "「x.png」は大きすぎます(1 枚 1 MiB まで)"
    );
  });

  it("合計 1.5 MiB を超える追加を拒否する", () => {
    const existing = [attached(IMAGE_MAX_BYTES_EACH)];
    const rest = IMAGE_MAX_BYTES_TOTAL - IMAGE_MAX_BYTES_EACH;
    expect(checkNewImage(existing, { ...ok, bytes: rest })).toBeNull();
    expect(checkNewImage(existing, { ...ok, bytes: rest + 1 })).toContain("合計");
  });
});

describe("readFileAsBase64", () => {
  it("data: 接頭辞なしの base64 を返す", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
    expect(await readFileAsBase64(file)).toBe("AQID");
  });
});

describe("imageFilesFromTransfer", () => {
  const png = new File(["x"], "a.png", { type: "image/png" });
  const txt = new File(["x"], "a.txt", { type: "text/plain" });

  it("null や画像のない転送は空配列", () => {
    expect(imageFilesFromTransfer(null)).toEqual([]);
    expect(
      imageFilesFromTransfer({
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
      } as unknown as DataTransfer)
    ).toEqual([]);
  });

  it("items から画像ファイルだけを取り出す", () => {
    const data = {
      items: [
        { kind: "file", type: "image/png", getAsFile: () => png },
        { kind: "file", type: "text/plain", getAsFile: () => txt },
        { kind: "string", type: "text/plain", getAsFile: () => null },
      ],
      files: [],
    } as unknown as DataTransfer;
    expect(imageFilesFromTransfer(data)).toEqual([png]);
  });

  it("items が無ければ files から取り出す", () => {
    const data = { items: [], files: [txt, png] } as unknown as DataTransfer;
    expect(imageFilesFromTransfer(data)).toEqual([png]);
  });
});

describe("shrinkToLimit / imageDataUrl", () => {
  it("imageDataUrl は data URL を組む", () => {
    expect(imageDataUrl({ mediaType: "image/webp", data: "QUJD" })).toBe(
      "data:image/webp;base64,QUJD"
    );
  });

  afterEach(() => vi.useRealTimers());

  it("画像を読み込めない/canvas が使えない環境では固まらず null(呼び出し側がエラー表示にする)", async () => {
    vi.useFakeTimers();
    const pending = shrinkToLimit({ mediaType: "image/png", data: "iVBORw0KGgo=" }, 10);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBeNull();
  });
});
