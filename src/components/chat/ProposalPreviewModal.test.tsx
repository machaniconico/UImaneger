// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { ProposalPreviewModal } from "./ProposalPreviewModal.tsx";

const result = { ok: true, proposalId: "p", previewUrl: "http://localhost:5280/", port: 5280 } as const;
function Harness() {
  const [open, setOpen] = useState(false);
  return <>
    <button onClick={() => setOpen(true)}>開く</button>
    {open && <ProposalPreviewModal proposalId="p" expectedRoot="/project" onClose={() => setOpen(false)} />}
  </>;
}
function setup() {
  const start = vi.spyOn(api, "startProposalPreview").mockResolvedValue(result);
  const stop = vi.spyOn(api, "stopProposalPreview").mockResolvedValue({ ok: true, stopped: true });
  render(<Harness />);
  const button = screen.getByText("開く");
  button.focus();
  fireEvent.click(button);
  return { start, stop, button };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("loads the preview, ignores IME Escape and restores focus on Escape", async () => {
  const { start, stop, button } = setup();
  expect(screen.getByText(/一時複製.*同じユーザー権限/)).toBeTruthy();
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("プレビューを起動しています…");
  const iframe = await screen.findByTitle("承認前ライブプレビュー");
  expect(iframe.getAttribute("src")).toBe(result.previewUrl);
  expect(screen.getByRole("status")).toBe(status);
  expect(status.textContent).toBe("プレビューを読み込んでいます…");
  fireEvent.load(iframe);
  expect(screen.queryByRole("status")).toBeNull();
  expect(start).toHaveBeenCalledWith("p", "/project");
  const dialog = screen.getByRole("dialog");
  fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
  fireEvent.keyDown(dialog, { key: "Escape", keyCode: 229 });
  expect(stop).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(stop).toHaveBeenCalledExactlyOnceWith("p");
  expect(document.activeElement).toBe(button);
});

it("retries after a failed start and stops only on close", async () => {
  const { start, stop } = setup();
  start.mockRejectedValueOnce(new Error("起動失敗"));
  expect((await screen.findByRole("alert")).textContent).toContain("起動失敗");
  fireEvent.click(screen.getByText("再試行"));
  expect(screen.getByRole("status").textContent).toBe("プレビューを起動しています…");
  const iframe = await screen.findByTitle("承認前ライブプレビュー");
  expect(screen.getByRole("status").textContent).toBe("プレビューを読み込んでいます…");
  fireEvent.load(iframe);
  expect(screen.queryByRole("status")).toBeNull();
  expect(start).toHaveBeenCalledTimes(2);
  expect(stop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("閉じる"));
  expect(stop).toHaveBeenCalledExactlyOnceWith("p");
});

it("resets iframe loading when the preview URL changes and stops on unmount", async () => {
  const nextUrl = "http://localhost:5281/";
  vi.spyOn(api, "startProposalPreview").mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ ...result, previewUrl: nextUrl, port: 5281 });
  const stop = vi.spyOn(api, "stopProposalPreview").mockResolvedValue({ ok: true, stopped: true });
  const onClose = vi.fn();
  const { rerender, unmount } = render(<ProposalPreviewModal proposalId="p" expectedRoot="/project" onClose={onClose} />);
  fireEvent.load(await screen.findByTitle("承認前ライブプレビュー"));
  expect(screen.queryByRole("status")).toBeNull();

  rerender(<ProposalPreviewModal proposalId="p" expectedRoot="/new-project" onClose={onClose} />);
  const iframe = await screen.findByTitle("承認前ライブプレビュー");
  expect(iframe.getAttribute("src")).toBe(nextUrl);
  expect(screen.getByRole("status").textContent).toBe("プレビューを読み込んでいます…");
  unmount();
  expect(stop).toHaveBeenCalledExactlyOnceWith("p");
});

it.each(["button", "backdrop"])("stops during startup via %s and restores focus", async mode => {
  const { start, stop, button } = setup();
  start.mockReturnValueOnce(new Promise(() => {}));
  await waitFor(() => expect(start).toHaveBeenCalled());
  fireEvent.click(mode === "button" ? screen.getByText("閉じる") : screen.getByRole("dialog"));
  expect(stop).toHaveBeenCalledExactlyOnceWith("p");
  expect(document.activeElement).toBe(button);
});
