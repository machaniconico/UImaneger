import { describe, expect, it } from "vitest";
import { computePixelDiff } from "./pixel-diff.ts";

function blank(width: number, height: number) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

describe("computePixelDiff", () => {
  it("完全一致は 0% で全画素が透明", () => {
    const image = blank(2, 2);
    image.data.fill(200);
    const result = computePixelDiff(image, image);
    expect(result).toMatchObject({
      changedPixels: 0, totalPixels: 4, changedRatio: 0, sizeMismatch: false, bounds: null,
    });
    expect(result.heatmap).toEqual(new Uint8ClampedArray(16));
  });

  it("アルファ差も含めて変化率、外接矩形、色を求める", () => {
    const after = blank(4, 3);
    after.data[5 * 4 + 3] = 25;
    after.data[11 * 4 + 1] = 255;
    const result = computePixelDiff(blank(4, 3), after);
    expect(result.changedPixels).toBe(2);
    expect(result.changedRatio).toBeCloseTo(100 / 6);
    expect(result.bounds).toEqual({ x: 1, y: 1, width: 3, height: 2 });
    expect([...result.heatmap.slice(20, 24)]).toEqual([250, 203, 21, 255]);
    expect([...result.heatmap.slice(-4)]).toEqual([239, 68, 68, 255]);
  });

  it("チャネル差の最大値がしきい値を超えたときだけ数える", () => {
    const a = blank(2, 1);
    const b = blank(2, 1);
    a.data.set([24, 24, 24, 24]);
    expect(computePixelDiff(a, b).changedPixels).toBe(0);
    expect(computePixelDiff(a, b, { threshold: 23 }).changedPixels).toBe(1);
    expect(computePixelDiff(a, b, { threshold: -1 }).changedPixels).toBe(1);
    a.data[2] = 255;
    expect(computePixelDiff(a, b, { threshold: 300 }).changedPixels).toBe(0);
  });

  it("サイズ不一致では行ごとに共通部分だけを比較する", () => {
    const a = blank(3, 2);
    a.data[8] = 255;
    a.data[16] = 255;
    const b = blank(2, 3);
    b.data[16] = 255;
    for (const result of [computePixelDiff(a, b), computePixelDiff(b, a)]) {
      expect(result).toMatchObject({
        width: 2, height: 2, sizeMismatch: true, totalPixels: 4, changedRatio: 25,
        bounds: { x: 1, y: 1, width: 1, height: 1 },
      });
      expect(result.heatmap).toHaveLength(16);
    }
  });

  it.each([[0, 2], [2, -1], [2, 2], [1.5, 1]])("不正な画像 %s×%s は空結果", (width, height) => {
    const bad = { width, height, data: new Uint8ClampedArray(15) };
    const good = blank(1, 1);
    for (const result of [computePixelDiff(bad, good), computePixelDiff(good, bad)]) {
      expect(result).toMatchObject({
        width: 0, height: 0, totalPixels: 0, changedPixels: 0, changedRatio: 0, bounds: null,
      });
      expect(result.heatmap).toHaveLength(0);
    }
  });
});
