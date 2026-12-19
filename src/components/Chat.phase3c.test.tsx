// @vitest-environment jsdom
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { Chat } from "./Chat";
import { api } from "../lib/api";
beforeEach(() => {
  vi.spyOn(api, "getModels").mockResolvedValue({
    default: "a",
    models: [{ id: "a", label: "a", note: "" }],
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("AC-3C-119: Chat はキー未設定のとき、プロバイダ名入りの案内と「設定を開く」ボタンを表示する", async () => {
  const open = vi.fn();
  render(
    <Chat
      selected={null}
      hasKey={false}
      provider="gemini"
      providerLabel="Gemini"
      onOpenSettings={open}
    />,
  );
  expect(screen.getByText("Gemini の API キーが未設定です")).toBeTruthy();
  fireEvent.click(screen.getByText("設定を開く"));
  expect(open).toHaveBeenCalledOnce();
  await screen.findByRole("combobox");
});
it("AC-3C-120: Chat はプロバイダまたはモデルが変わると、モデル一覧を取り直す", async () => {
  const ui = render(
    <Chat selected={null} hasKey provider="anthropic" llmModel="a" />,
  );
  await screen.findByRole("combobox");
  ui.rerender(<Chat selected={null} hasKey provider="openai" llmModel="a" />);
  await screen.findByRole("combobox");
  ui.rerender(<Chat selected={null} hasKey provider="openai" llmModel="b" />);
  await waitFor(() => expect(api.getModels).toHaveBeenCalledTimes(3));
});
it("AC-3C-121: Chat はアクティブが anthropic 以外のとき、localStorage の uim:edit-model を読み書きしない", async () => {
  const read = vi.spyOn(Storage.prototype, "getItem"),
    write = vi.spyOn(Storage.prototype, "setItem");
  render(<Chat selected={null} hasKey provider="openai" />);
  fireEvent.change(await screen.findByRole("combobox"), {
    target: { value: "a" },
  });
  expect(read).not.toHaveBeenCalledWith("uim:edit-model");
  expect(write).not.toHaveBeenCalledWith("uim:edit-model", expect.anything());
});
