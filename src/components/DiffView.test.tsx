// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DiffView } from "./DiffView";

const SAMPLE_DIFF = [
  "--- a/foo.tsx",
  "+++ b/foo.tsx",
  "@@ -1,2 +1,2 @@",
  "-old line",
  "+new line",
  " context",
].join("\n");

/** 描画された diff 行のうち、テキストが一致するものを返す。 */
function findLine(container: HTMLElement, text: string): HTMLElement | undefined {
  return Array.from(container.querySelectorAll<HTMLElement>("pre > div")).find(
    (d) => d.querySelector(".diff-code")?.textContent?.trim() === text
  );
}

describe("DiffView", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows a model-specific estimate with grouped tokens and rounded seconds", () => {
    render(<DiffView readOnly diff={SAMPLE_DIFF}
      usage={{ model: "claude-haiku-4-5", inputTokens: 12_345, outputTokens: 200, durationMs: 1234 }} />);
    expect(screen.getByText("入力 12,345 トークン")).toBeTruthy();
    expect(screen.getByText("出力 200 トークン")).toBeTruthy();
    expect(screen.getByText("所要時間 1.23 秒")).toBeTruthy();
    expect(screen.getByText("推定 $0.013").title).toBe("claude-haiku-4-5 の参考見積もり");
  });

  it("shows a less-than estimate for tiny costs", () => {
    render(<DiffView readOnly diff={SAMPLE_DIFF}
      usage={{ model: "gpt-4o-mini", inputTokens: 1, durationMs: 15 }} />);
    expect(screen.getByText("推定 <$0.0001")).toBeTruthy();
  });

  it("keeps token usage visible for an unknown model without displaying a cost", () => {
    render(<DiffView readOnly diff={SAMPLE_DIFF}
      usage={{ model: "custom-model", inputTokens: 123, durationMs: 1200 }} />);
    expect(screen.getByText("入力 123 トークン")).toBeTruthy();
    expect(screen.queryByText(/推定/)).toBeNull();
  });

  it("追加行(+)と削除行(-)が区別して描画される", () => {
    const { container } = render(
      <DiffView diff={SAMPLE_DIFF} onApply={() => {}} onReject={() => {}} />
    );

    // 行が描画されている
    expect(findLine(container, "-old line")).toBeDefined();
    expect(findLine(container, "+new line")).toBeDefined();
    expect(findLine(container, "context")).toBeDefined();

    // 色分けクラスで区別されているか検証
    const addLine = findLine(container, "+new line")!;
    expect(addLine.className).toContain("green");
    expect(addLine.className).not.toContain("red");

    const delLine = findLine(container, "-old line")!;
    expect(delLine.className).toContain("red");
    expect(delLine.className).not.toContain("green");

    // context 行は色分け対象外
    const ctxLine = findLine(container, "context")!;
    expect(ctxLine.className).not.toContain("green");
    expect(ctxLine.className).not.toContain("red");
  });

  it("承認ボタン押下で onApply が呼ばれ、onReject は呼ばれない", async () => {
    const onApply = vi.fn();
    const onReject = vi.fn();
    const user = userEvent.setup();
    render(<DiffView diff={SAMPLE_DIFF} onApply={onApply} onReject={onReject} />);

    await user.click(screen.getByRole("button", { name: "承認して適用" }));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();
  });

  it("却下ボタン押下で onReject が呼ばれ、onApply は呼ばれない", async () => {
    const onApply = vi.fn();
    const onReject = vi.fn();
    const user = userEvent.setup();
    render(<DiffView diff={SAMPLE_DIFF} onApply={onApply} onReject={onReject} />);

    await user.click(screen.getByRole("button", { name: "却下" }));
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onApply).not.toHaveBeenCalled();
  });

  it("busy 中は両ボタンが無効化される", () => {
    render(
      <DiffView diff={SAMPLE_DIFF} busy onApply={() => {}} onReject={() => {}} />
    );
    expect(
      (screen.getByRole("button", { name: "承認して適用" }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "却下" }) as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it("コピーボタンで diff をマーカー込みのまま clipboard に渡す", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(<DiffView diff={SAMPLE_DIFF} onApply={() => {}} onReject={() => {}} />);

    expect(screen.queryByRole("button", { name: "diff をコピー" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "コピー" }));

    expect(writeText).toHaveBeenCalledWith(SAMPLE_DIFF);
    expect(await screen.findByText("コピー済")).not.toBeNull();
    expect(screen.getByText("コピーしました")).not.toBeNull();
  });
});

it("新旧の行番号をハンクごとに計算し、変更されたクラスだけ強調する", () => {
  const { container } = render(<DiffView readOnly diff={[
    "@@ -8,2 +12,2 @@", " hello", '-className="px-2 text-red-500"', '+className="px-2 text-blue-500"',
    "@@ -99 +105 @@", " bye",
  ].join("\n")} />);
  expect(Array.from(container.querySelectorAll<HTMLElement>(".diff-gutter"), el => [el.dataset.old, el.dataset.new]))
    .toEqual([["", ""], ["8", "12"], ["9", ""], ["", "13"], ["", ""], ["99", "105"]]);
  expect(container.querySelectorAll('.diff-gutter[aria-hidden="true"]')).toHaveLength(6);
  expect(container.querySelector('.diff-gutter[role="img"]')).toBeNull();
  expect(screen.getByText("旧 8 行、新 12 行：").classList.contains("sr-only")).toBe(true);
  expect(Array.from(container.querySelectorAll("mark"), el => el.textContent)).toEqual(["text-red-500", "text-blue-500"]);
  cleanup();
});

it("事前検証の詳細、生成量と根拠を表示し構文エラー時は適用を止める", () => {
  render(<DiffView diff={SAMPLE_DIFF} onApply={vi.fn()} onReject={vi.fn()}
    validation={{ ok: false, blocking: true, issues: [
      { severity: "error", code: "SYNTAX_ERROR", file: "App.tsx", line: 8, message: "構文エラー" },
      { severity: "warning", code: "IMPORT_REMOVED", message: "import が削除されました" },
    ] }}
    usage={{ inputTokens: 123, outputTokens: 54, durationMs: 1200 }}
    evidence={[{ kind: "tag-match", detail: "button" }]} />);
  expect(screen.getByRole("alert").textContent).toContain("App.tsx:8 構文エラー");
  expect(screen.getByText(/import が削除/)).toBeTruthy();
  expect(screen.getByText("入力 123 トークン")).toBeTruthy();
  expect(screen.getByText("出力 54 トークン")).toBeTruthy();
  expect(screen.getByText("所要時間 1.2 秒")).toBeTruthy();
  expect(screen.getByText("button")).toBeTruthy();
  expect((screen.getByText("承認して適用") as HTMLButtonElement).disabled).toBe(true);
  cleanup();
});
