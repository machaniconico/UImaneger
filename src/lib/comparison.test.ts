import { expect, it } from "vitest";
import { dividerAt, percent } from "./comparison";

it("百分率は丸め、範囲外は両端、非有限値は直前値にする", () => {
  expect(
    [-1, 0, 1, 49.5, 99, 100, 101, NaN, Infinity, -Infinity].map((v) => percent(v, 23))
  ).toEqual([0, 0, 1, 50, 99, 100, 100, 23, 23, 23]);
});

it("境界は掴んだ位置を保持し、幅ゼロや異常座標は無視する", () => {
  const at = (x: number, width = 200) => dividerAt(x, 10, { left: 100, width } as DOMRect, 71);
  expect([at(0), at(156), at(400), at(NaN), at(Infinity), at(120, 0), at(120, -1)]).toEqual([
    0, 23, 100, 71, 71, 71, 71,
  ]);
});
