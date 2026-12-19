// @vitest-environment jsdom
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
} from "@testing-library/react";
import { App } from "./App";
import { api, type StatusResp } from "./lib/api";
import { view } from "../tests/llm-view";
vi.mock("./components/HistoryPanel.tsx", () => ({ HistoryPanel: () => null }));
vi.mock("./components/GitPanel.tsx", () => ({ GitPanel: () => null }));
vi.mock("./components/BeforePreview.tsx", () => ({
  BeforePreview: () => null,
}));
vi.mock("./components/AfterPreview.tsx", () => ({ AfterPreview: () => null }));
const initial: StatusResp = {
  info: null,
  logs: [],
  hasKey: false,
  provider: "gemini",
  model: "gemini-default",
};
beforeEach(() => {
  vi.spyOn(api, "status").mockResolvedValue(initial);
  vi.spyOn(api, "getModels").mockResolvedValue({
    models: [],
    default: "gemini-default",
  });
  vi.spyOn(api, "getLlmSettings").mockResolvedValue(view("gemini"));
  vi.spyOn(api, "saveLlmSettings").mockResolvedValue(view("openai"));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
async function open() {
  const opener = screen.getByRole("button", { name: "LLM 設定を開く" });
  fireEvent.click(opener);
  await screen.findByRole("radiogroup");
  return opener;
}
async function save() {
  await open();
  fireEvent.click(screen.getByRole("radio", { name: "OpenAI" }));
  fireEvent.click(screen.getByText("保存"));
  await screen.findAllByText("API key OK");
}
it("AC-3C-115: App は status の provider を ProjectBar と Chat に渡す", async () => {
  render(<App />);
  await screen.findByText("Gemini");
  expect(screen.getByText("Gemini の API キーが未設定です")).toBeTruthy();
});
it("AC-3C-116: 設定を保存すると、次のポーリングを待たずに hasKey とプロバイダ表示が更新される", async () => {
  render(<App />);
  await screen.findByText("Gemini");
  await save();
  expect(screen.getByText("OpenAI")).toBeTruthy();
  expect(api.status).toHaveBeenCalledTimes(2); // App と Chat の初回取得
  expect(screen.queryByText("設定を開く")).toBeNull();
});
it("AC-3C-117: 保存前に発行した status の応答が後から届いても、保存後の表示を巻き戻さない", async () => {
  let resolve!: (s: StatusResp) => void;
  vi.mocked(api.status).mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  render(<App />);
  await save();
  await act(async () => resolve(initial));
  expect(screen.getByText("OpenAI")).toBeTruthy();
  expect(screen.getAllByText("API key OK")[0]).toBeTruthy();
});
it("AC-3C-118: モーダルを閉じると、設定ボタンへフォーカスが戻る", async () => {
  render(<App />);
  const opener = await open();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});
