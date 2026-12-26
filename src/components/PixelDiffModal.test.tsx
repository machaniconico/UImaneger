// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../lib/api.ts";
import { PixelDiffModal } from "./PixelDiffModal.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockCanvas() {
  const sources: string[] = [];
  vi.stubGlobal("Image", class {
    src = "";
    naturalWidth = 2;
    naturalHeight = 1;
    async decode() { sources.push(this.src); }
  });
  const createImageData = (width: number, height: number) =>
    ({ width, height, data: new Uint8ClampedArray(width * height * 4) });
  const before = createImageData(3, 1);
  const after = createImageData(2, 1);
  after.data[0] = 50;
  const putImageData = vi.fn();
  const context = {
    drawImage: vi.fn(), createImageData, putImageData,
    getImageData: vi.fn().mockReturnValueOnce(before).mockReturnValueOnce(after),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  return { sources, putImageData, after };
}

describe("PixelDiffModal", () => {
  it("Web の案内を表示し、閉じるボタン・背景・Esc で閉じられる", async () => {
    const onClose = vi.fn();
    render(<PixelDiffModal streamConnected={false} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "差分ヒートマップ" });
    expect(dialog).toHaveProperty("open", true);
    expect(screen.getByText(/iframe.*透過.*ワイプ/)).toBeTruthy();
    expect(screen.queryByText(/現在フレーム/)).toBeNull();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("画像の共通領域を比較し、感度と透明度を個別に反映する", async () => {
    const { putImageData, after, sources } = mockCanvas();
    render(<PixelDiffModal streamConnected={false} onClose={vi.fn()} />);
    expect(screen.getAllByText(/^(Before|After) 画像を選択$/)).toHaveLength(2);
    for (const side of ["Before", "After"]) {
      const file = new File([side], side + ".png", { type: "image/png" });
      const label = side + " 画像を選択";
      const input = screen.getByLabelText(label);
      expect(input.closest("label")?.textContent).toBe(label);
      expect(input.getAttribute("aria-label")).toBe(label);
      await userEvent.upload(input, file);
      await screen.findByText(new RegExp(side + ".png"));
    }
    expect(sources).toEqual(["Before", "After"].map(s => "data:image/png;base64," + btoa(s)));
    expect(screen.getByText("50.00%")).toBeTruthy();
    expect(screen.getByText(/変化画素数 1 \/ 2/)).toBeTruthy();
    expect(screen.getByText(/共通領域（2×1）/)).toBeTruthy();
    expect(putImageData).toHaveBeenCalledWith(after, 0, 0);
    const pixels = () => [...putImageData.mock.calls.at(-1)![0].data];
    expect(pixels()).toEqual([249, 189, 26, 255, 0, 0, 0, 0]);
    fireEvent.change(screen.getByLabelText("ヒートマップ透明度"), { target: { value: "80" } });
    expect(Number(screen.getByLabelText("差分").style.opacity)).toBeCloseTo(0.2);
    expect(putImageData).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByLabelText("感度"), { target: { value: "50" } });
    expect(screen.getByText("0.00%")).toBeTruthy();
    expect(pixels()).toEqual(Array(8).fill(0));
  });

  it.each([
    { width: 4097, height: 4096, message: "画像サイズが大きすぎます（最大 4096×4096 画素まで）。" },
    { width: 0, height: 1, message: "画像の幅と高さは1画素以上必要です。" },
  ])("無効な寸法の画像 ($width×$height) は Canvas を確保せずエラーを表示する", async ({ width, height, message }) => {
    vi.stubGlobal("Image", class {
      naturalWidth = width;
      naturalHeight = height;
      async decode() {}
    });
    const createElement = vi.spyOn(document, "createElement");
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    render(<PixelDiffModal streamConnected={false} onClose={vi.fn()} />);
    const file = new File(["oversized"], "invalid.png", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText("After 画像を選択"), file);
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(createElement).not.toHaveBeenCalledWith("canvas");
    expect(getContext).not.toHaveBeenCalled();
  });

  it("接続中は取得エラー後も両方のフレームを設定できる", async () => {
    const { sources } = mockCanvas();
    const stream = vi.spyOn(api, "streamFrame").mockRejectedValueOnce(new Error("取得失敗"));
    for (const dataBase64 of ["YQ==", "Yg=="]) {
      stream.mockResolvedValueOnce({ ok: true, frame: {
        dataBase64, mimeType: "image/jpeg", width: 2, height: 1, capturedAt: 1,
      } });
    }
    render(<PixelDiffModal streamConnected onClose={vi.fn()} />);
    const before = screen.getByText("現在フレームを Before に設定");
    await userEvent.click(before);
    expect((await screen.findByRole("alert")).textContent).toContain("取得失敗");
    await userEvent.click(before);
    await userEvent.click(screen.getByText("現在フレームを After に設定"));
    expect(await screen.findByText("50.00%")).toBeTruthy();
    expect(stream).toHaveBeenCalledTimes(3);
    expect(sources).toEqual(["data:image/jpeg;base64,YQ==", "data:image/jpeg;base64,Yg=="]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
