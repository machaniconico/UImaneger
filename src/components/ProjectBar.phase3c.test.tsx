// @vitest-environment jsdom
import { afterEach, it, expect, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { ProjectBar } from "./ProjectBar";
afterEach(cleanup);
function mount(hasKey = true) {
  const onOpenSettings = vi.fn();
  render(
    <ProjectBar
      info={null}
      hasKey={hasKey}
      provider="Gemini"
      busy={false}
      setBusy={vi.fn()}
      onInfo={vi.fn()}
      onWarning={vi.fn()}
      onError={vi.fn()}
      selectMode={false}
      setSelectMode={vi.fn()}
      onOpenSettings={onOpenSettings}
    />,
  );
  return onOpenSettings;
}
it("AC-3C-113: ProjectBar の「LLM 設定を開く」ボタンで onOpenSettings を呼ぶ", () => {
  const open = mount();
  fireEvent.click(screen.getByRole("button", { name: "LLM 設定を開く" }));
  expect(open).toHaveBeenCalledOnce();
});
it.each([true, false])(
  "AC-3C-114: ProjectBar のバッジにプロバイダ名を表示し、「API key OK」「key 未設定」の文言は変えない (each)",
  (hasKey) => {
    mount(hasKey);
    expect(screen.getByText("Gemini")).toBeTruthy();
    expect(screen.getByText(hasKey ? "API key OK" : "key 未設定")).toBeTruthy();
  },
);
