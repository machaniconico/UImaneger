import { describe, expect, it } from "vitest";
import {
  IMAGE_MAX_BYTES_EACH,
  IMAGE_MAX_BYTES_TOTAL,
  IMAGE_MAX_COUNT,
  decodedBase64Bytes,
  validateImageAttachments,
} from "./image-attachments.ts";

const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64");
const png = (data = "iVBORw0KGgo=") => ({ mediaType: "image/png", data });

describe("decodedBase64Bytes", () => {
  it("パディングを引いたデコード後バイト数を返す", () => {
    expect(decodedBase64Bytes("QUJD")).toBe(3);
    expect(decodedBase64Bytes("QUI=")).toBe(2);
    expect(decodedBase64Bytes("QQ==")).toBe(1);
    expect(decodedBase64Bytes(b64(12345))).toBe(12345);
  });
});

describe("validateImageAttachments", () => {
  it("未指定・null・空配列は添付なしとして通す", () => {
    for (const value of [undefined, null, []]) {
      expect(validateImageAttachments(value)).toEqual({ ok: true, images: [] });
    }
  });

  it("許可 4 種の MIME をそのまま通す", () => {
    const types = ["image/png", "image/jpeg", "image/webp", "image/gif"];
    for (const mediaType of types) {
      const result = validateImageAttachments([{ mediaType, data: "QUJD" }]);
      expect(result).toEqual({ ok: true, images: [{ mediaType, data: "QUJD" }] });
    }
  });

  it("余計なフィールドは落とし mediaType と data だけを返す", () => {
    const result = validateImageAttachments([
      { mediaType: "image/png", data: "QUJD", name: "x.png" },
    ]);
    expect(result).toEqual({
      ok: true,
      images: [{ mediaType: "image/png", data: "QUJD" }],
    });
  });

  it("配列でない・要素がオブジェクトでない入力を拒否する", () => {
    expect(validateImageAttachments("x")).toMatchObject({ ok: false });
    expect(validateImageAttachments({})).toMatchObject({ ok: false });
    expect(validateImageAttachments(["x"])).toMatchObject({ ok: false });
    expect(validateImageAttachments([null])).toMatchObject({ ok: false });
    expect(validateImageAttachments([[]])).toMatchObject({ ok: false });
  });

  it(`${IMAGE_MAX_COUNT} 枚を超える添付を拒否する`, () => {
    const four = Array.from({ length: IMAGE_MAX_COUNT + 1 }, () => png());
    const result = validateImageAttachments(four);
    expect(result).toEqual({ ok: false, error: expect.stringContaining("3 枚まで") });
    expect(
      validateImageAttachments(four.slice(0, IMAGE_MAX_COUNT)).ok
    ).toBe(true);
  });

  it("許可外の MIME(svg・bmp・大文字・空・非文字列)を拒否する", () => {
    for (const mediaType of ["image/svg+xml", "image/bmp", "IMAGE/PNG", "", "text/html", 1, null]) {
      expect(validateImageAttachments([{ mediaType, data: "QUJD" }])).toMatchObject({
        ok: false,
        error: expect.stringContaining("PNG / JPEG / WebP / GIF"),
      });
    }
  });

  it("data が空・非文字列なら拒否する", () => {
    for (const data of ["", undefined, 1, {}, null]) {
      expect(
        validateImageAttachments([{ mediaType: "image/png", data }])
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining("データが空"),
      });
    }
  });

  it("base64 として不正な文字列を拒否する(data: 接頭辞・空白・改行・URL-safe・長さ不正・パディング位置)", () => {
    const bad = [
      "data:image/png;base64,iVBORw0KGgo=",
      "iVBO Rw0KGgo=",
      "iVBORw0K\nGgo=",
      "iVBORw0KGgo",
      "iV-ORw0KGgo=",
      "iVBO=w0K",
      "====",
      "QUJD=",
      "QQ=A",
    ];
    for (const data of bad) {
      expect(validateImageAttachments([png(data)])).toMatchObject({
        ok: false,
        error: expect.stringContaining("base64"),
      });
    }
  });

  it("1 枚あたり 1 MiB ちょうどは通し、1 バイトでも超えれば拒否する", () => {
    expect(validateImageAttachments([png(b64(IMAGE_MAX_BYTES_EACH))]).ok).toBe(true);
    expect(validateImageAttachments([png(b64(IMAGE_MAX_BYTES_EACH + 1))])).toMatchObject({
      ok: false,
      error: expect.stringContaining("1 枚"),
    });
  });

  it("極端に長い文字列は正規表現へ渡す前にサイズで拒否する", () => {
    const huge = "A".repeat(IMAGE_MAX_BYTES_EACH * 2);
    expect(validateImageAttachments([png(huge)])).toMatchObject({ ok: false });
  });

  it("合計 1.5 MiB ちょうどは通し、超えれば拒否する", () => {
    const half = IMAGE_MAX_BYTES_TOTAL / 3;
    const ok = validateImageAttachments([png(b64(half)), png(b64(half)), png(b64(half))]);
    expect(ok.ok).toBe(true);
    const over = validateImageAttachments([
      png(b64(IMAGE_MAX_BYTES_EACH)),
      png(b64(IMAGE_MAX_BYTES_TOTAL - IMAGE_MAX_BYTES_EACH + 1)),
    ]);
    expect(over).toEqual({ ok: false, error: expect.stringContaining("合計") });
  });
});
