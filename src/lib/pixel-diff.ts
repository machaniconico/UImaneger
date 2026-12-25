export interface RasterImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface PixelDiffResult {
  width: number;
  height: number;
  changedPixels: number;
  totalPixels: number;
  changedRatio: number;
  sizeMismatch: boolean;
  bounds: { x: number; y: number; width: number; height: number } | null;
  heatmap: Uint8ClampedArray;
}

function valid({ width, height, data }: RasterImage) {
  return Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0
    && data.length >= width * height * 4;
}

export function computePixelDiff(
  before: RasterImage,
  after: RasterImage,
  { threshold = 24 }: { threshold?: number } = {}
): PixelDiffResult {
  const sizeMismatch = before.width !== after.width || before.height !== after.height;
  if (!valid(before) || !valid(after)) {
    return {
      width: 0, height: 0, changedPixels: 0, totalPixels: 0, changedRatio: 0,
      sizeMismatch, bounds: null, heatmap: new Uint8ClampedArray(0),
    };
  }

  const width = Math.min(before.width, after.width);
  const height = Math.min(before.height, after.height);
  const totalPixels = width * height;
  const heatmap = new Uint8ClampedArray(totalPixels * 4);
  const limit = Number.isNaN(threshold) ? 24 : Math.max(0, Math.min(255, threshold));
  let changedPixels = 0;
  let left = width, top = height, right = -1, bottom = -1;

  for (let y = 0; y < height; y++) {
    // 各画像で行の長さが異なるため、行頭を個別に求める。
    let a = y * before.width * 4;
    let b = y * after.width * 4;
    for (let x = 0; x < width; x++, a += 4, b += 4) {
      let delta = 0;
      for (let c = 0; c < 4; c++) {
        delta = Math.max(delta, Math.abs(before.data[a + c] - after.data[b + c]));
      }
      if (delta <= limit) continue;
      changedPixels++;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = y;

      const i = (y * width + x) * 4;
      const t = (delta - limit) / (255 - limit);
      heatmap[i] = 250 - 11 * t;
      heatmap[i + 1] = 204 - 136 * t;
      heatmap[i + 2] = 21 + 47 * t;
      heatmap[i + 3] = 255;
    }
  }

  return {
    width, height, changedPixels, totalPixels, changedRatio: changedPixels / totalPixels * 100,
    sizeMismatch, heatmap,
    bounds: changedPixels ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null,
  };
}
