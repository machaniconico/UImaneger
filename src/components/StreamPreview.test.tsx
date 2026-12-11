// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StreamPreview } from "./StreamPreview.tsx";
import { api } from "../lib/api.ts";

vi.mock("../lib/api.ts", () => ({
  api: {
    streamFrame: vi.fn(),
    streamHitTest: vi.fn(),
  },
  getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("StreamPreview", () => {
  it("renders captured frame and scales click coordinates into streamHitTest -> onSelect", async () => {
    vi.mocked(api.streamFrame).mockResolvedValue({
      ok: true,
      frame: {
        mimeType: "image/png",
        dataBase64: "AAAA",
        width: 1000,
        height: 2000,
        capturedAt: Date.now(),
      },
    });
    const fakeDescriptor = {
      adapter: "android" as const,
      tag: "Button",
      id: "submit_btn",
      classes: [],
      attrs: {},
      textSnippet: "送信",
      domPath: "Button#submit_btn",
    };
    vi.mocked(api.streamHitTest).mockResolvedValue({
      ok: true,
      descriptor: fakeDescriptor,
    });

    const onSelect = vi.fn();
    render(
      <StreamPreview
        label="Android (emulator-5554)"
        selectMode={true}
        onSelect={onSelect}
        onDisconnect={() => {}}
      />
    );

    const img = await screen.findByAltText("ネイティブ画面 (Android (emulator-5554))");
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
      width: 500,
      height: 1000,
      right: 600,
      bottom: 1050,
      x: 100,
      y: 50,
      toJSON: () => {},
    });

    fireEvent.click(img, { clientX: 250, clientY: 300 });

    await waitFor(() => {
      // (250 - 100) * (1000 / 500) = 300, (300 - 50) * (2000 / 1000) = 500
      expect(api.streamHitTest).toHaveBeenCalledWith(300, 500);
      expect(onSelect).toHaveBeenCalledWith(fakeDescriptor);
    });
  });
});
