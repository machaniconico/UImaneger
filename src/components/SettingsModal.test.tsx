// @vitest-environment jsdom
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../lib/api";
import { SettingsModal } from "./SettingsModal";
import { view } from "../../tests/llm-view";
const close = vi.fn(),
  saved = vi.fn();
const mount = () =>
  render(<SettingsModal open onClose={close} onSaved={saved} />);
const open = async () => {
  mount();
  await screen.findByRole("radiogroup");
};
const button = (name: string) =>
  screen.getByRole("button", { name }) as HTMLButtonElement;
const radio = (name: string) =>
  screen.getByRole("radio", { name }) as HTMLInputElement;
const key = () => screen.getByLabelText("API キー") as HTMLInputElement;
const model = () => screen.getByLabelText("モデル ID") as HTMLInputElement;
const change = (input: HTMLInputElement, value: string) =>
  fireEvent.change(input, { target: { value } });
beforeEach(() => {
  vi.spyOn(api, "getLlmSettings").mockResolvedValue(view());
  vi.spyOn(api, "saveLlmSettings").mockResolvedValue(view("openai"));
  vi.spyOn(api, "verifyLlm").mockResolvedValue({
    ok: true,
    provider: "anthropic",
    model: "claude-custom",
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
it("AC-3C-99: 開くと設定を取得し、アクティブプロバイダが選択された状態で表示する", async () => {
  vi.mocked(api.getLlmSettings).mockResolvedValue(view("openai"));
  await open();
  expect(api.getLlmSettings).toHaveBeenCalledOnce();
  expect(radio("OpenAI").checked).toBe(true);
});
it("AC-3C-100: dialog は aria-modal と見出しへの aria-labelledby を持ち、開いたとき最初のプロバイダ選択へフォーカスする", async () => {
  await open();
  const d = screen.getByRole("dialog", { name: "LLM 設定" });
  expect(d.getAttribute("aria-modal")).toBe("true");
  expect(d.getAttribute("aria-labelledby")).toBe(
    screen.getByRole("heading").id,
  );
  expect(document.activeElement).toBe(radio("Anthropic"));
  const user = userEvent.setup();
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(button("保存"));
  await user.tab();
  expect(document.activeElement).toBe(radio("Anthropic"));
});
it("AC-3C-101: Esc で閉じ、keydown を document へ伝播させない", async () => {
  await open();
  const listener = vi.fn();
  document.addEventListener("keydown", listener);
  try {
    fireEvent.keyDown(radio("Anthropic"), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(listener).not.toHaveBeenCalled();
  } finally {
    document.removeEventListener("keydown", listener);
  }
});
it("AC-3C-102: API キー欄は type password・autocomplete off・初期値が空で、保存済みキーを表示しない", async () => {
  await open();
  expect(key().type).toBe("password");
  expect(key().autocomplete).toBe("off");
  expect(key().value).toBe("");
  expect(key().getAttribute("spellcheck")).toBe("false");
});
it("AC-3C-103: プロバイダを切り替えると、そのプロバイダのモデルとキー状態の表示に切り替わる", async () => {
  await open();
  expect(model().value).toBe("claude-custom");
  change(key(), "secret-value");
  fireEvent.click(radio("OpenAI"));
  expect(model().value).toBe("");
  expect(model().placeholder).toBe("gpt-default");
  expect(key().value).toBe("");
  expect(screen.getByText(/OPENAI_API_KEY/)).toBeTruthy();
});
it.each([
  ["Anthropic", "保存済みのキーを使用中"],
  ["OpenAI", "環境変数 OPENAI_API_KEY を使用中"],
  ["Gemini", "未設定"],
])(
  "AC-3C-104: キー状態を「保存済みのキーを使用中」「環境変数 OPENAI_API_KEY を使用中」「未設定」で表示する (each)",
  async (label, text) => {
    await open();
    fireEvent.click(radio(label));
    expect(screen.getByText(text)).toBeTruthy();
  },
);
it("AC-3C-105: 保存は変更した項目だけを PUT し、キー欄が空なら apiKey を送らない", async () => {
  await open();
  change(model(), "");
  fireEvent.click(button("保存"));
  await waitFor(() =>
    expect(api.saveLlmSettings).toHaveBeenCalledWith({
      providers: { anthropic: { model: null } },
    }),
  );
});
it("AC-3C-106: 保存に成功すると onSaved に応答を渡して閉じる", async () => {
  await open();
  fireEvent.click(radio("OpenAI"));
  fireEvent.click(button("保存"));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(api.saveLlmSettings).toHaveBeenCalledWith({
    activeProvider: "openai",
  });
  expect(saved).toHaveBeenCalledWith(view("openai"));
});
it("AC-3C-107: 保存に失敗すると role alert でエラーを表示し、モーダルと入力内容を保持する", async () => {
  vi.mocked(api.saveLlmSettings).mockRejectedValue(new Error("保存失敗"));
  await open();
  change(key(), "new-secret");
  fireEvent.click(button("保存"));
  expect((await screen.findByRole("alert")).textContent).toBe("保存失敗");
  expect(key().value).toBe("new-secret");
  expect(close).not.toHaveBeenCalled();
  expect(button("保存").disabled).toBe(false);
});
it("AC-3C-108: 保存済みキーがあるときだけ「キーを削除」を表示し、押すと apiKey null を PUT する", async () => {
  const updated = view();
  updated.providers.anthropic.keySource = "none";
  updated.providers.anthropic.hasKey = false;
  vi.mocked(api.saveLlmSettings).mockResolvedValue(updated);
  await open();
  fireEvent.click(button("キーを削除"));
  await screen.findByText("未設定");
  expect(api.saveLlmSettings).toHaveBeenCalledWith({
    providers: { anthropic: { apiKey: null } },
  });
  expect(screen.queryByText("キーを削除")).toBeNull();
  expect(close).not.toHaveBeenCalled();
});
it.each([true, false])(
  "AC-3C-109: 「接続を検証」は選択中のプロバイダと入力中のモデル・キーを送り、結果を role status で表示する (each: 成功 / 失敗)",
  async (ok) => {
    if (!ok)
      vi.mocked(api.verifyLlm).mockResolvedValue({
        ok: false,
        provider: "openai",
        model: "custom",
        error: "認証失敗",
        code: "INVALID_KEY",
      });
    await open();
    fireEvent.click(radio("OpenAI"));
    change(model(), "custom");
    change(key(), "candidate-key");
    fireEvent.click(button("接続を検証"));
    await screen.findByText(ok ? "✓ 接続できました" : "✗ 認証失敗");
    expect(screen.getByRole("status").textContent).toContain(
      ok ? "接続できました" : "認証失敗",
    );
    expect(api.verifyLlm).toHaveBeenCalledWith({
      provider: "openai",
      model: "custom",
      apiKey: "candidate-key",
    });
    expect(api.saveLlmSettings).not.toHaveBeenCalled();
  },
);
it("AC-3C-110: 検証・保存の実行中は、保存・検証・削除ボタンを無効にする", async () => {
  await open();
  for (const name of ["接続を検証", "保存"]) {
    fireEvent.click(button(name));
    for (const text of ["保存", "接続を検証", "キーを削除"])
      expect(button(text).disabled).toBe(true);
    if (name === "保存") {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(close).not.toHaveBeenCalled();
    }
    await act(async () => {});
  }
});
it("AC-3C-111: 選択したプロバイダへ対象ファイルと添付画像を送信する旨の注意を表示する", async () => {
  await open();
  expect(
    screen.getByText(
      /対象ファイル全文・指示・添付画像が、選択したプロバイダへ送信されます/,
    ),
  ).toBeTruthy();
});
it("AC-3C-112: 設定の取得に失敗すると、再試行ボタン付きのエラーを表示する", async () => {
  vi.mocked(api.getLlmSettings).mockRejectedValueOnce(new Error("取得失敗"));
  mount();
  expect((await screen.findByRole("alert")).textContent).toBe("取得失敗");
  fireEvent.click(button("再試行"));
  await screen.findByRole("radiogroup");
  expect(api.getLlmSettings).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});
