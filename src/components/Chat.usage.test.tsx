// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import type { DomDescriptor, EditProposal } from "../lib/types";
import { Chat } from "./Chat";

vi.mock("../lib/api", () => ({
  api: { getModels: vi.fn(), status: vi.fn(), editStream: vi.fn() },
  getErrorMessage: (error: unknown) => String(error),
}));

const selected: DomDescriptor = {
  tag: "button",
  id: "save",
  classes: [],
  attrs: {},
  textSnippet: "Save",
  domPath: "html>body>button",
};
const proposal: EditProposal = {
  ok: true,
  proposalId: "proposal-1",
  diff: "-old\n+new",
  relFile: "src/App.tsx",
  usage: { model: "claude-haiku-4-5", inputTokens: 5000, outputTokens: 1000, durationMs: 1200 },
};
const usageLabel = "セッション累計トークン使用量";

async function send(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByRole("textbox", { name: "編集指示" }), "赤くする");
  await user.click(screen.getByRole("button", { name: /差分を生成/ }));
}

describe("Chat session usage", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(api.getModels).mockResolvedValue({ models: [], default: "" });
    vi.mocked(api.status).mockResolvedValue({ info: null, hasKey: true, logs: [] });
    vi.mocked(api.editStream).mockResolvedValue(proposal);
  });
  afterEach(cleanup);

  it("accumulates usage across proposals, including failed generations", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValueOnce(proposal).mockResolvedValueOnce({
      ok: false,
      error: "生成に失敗しました",
      usage: { model: "gpt-4o", inputTokens: 2000, outputTokens: 500, durationMs: 500 },
    });
    render(<Chat root="/project-a" selected={selected} hasKey />);
    expect(screen.queryByRole("group", { name: usageLabel })).toBeNull();
    await send(user);
    const summary = within(await screen.findByRole("group", { name: usageLabel }));
    expect(summary.getByText("推定 $0.010")).toBeTruthy();
    await send(user);
    expect(await summary.findByText("入力 7,000 トークン")).toBeTruthy();
    expect(summary.getByText("出力 1,500 トークン")).toBeTruthy();
    expect(summary.getByText("推定 $0.020")).toBeTruthy();
  });

  it("resets the session and starts counting from zero on the next proposal", async () => {
    const user = userEvent.setup();
    render(<Chat root="/project-a" selected={selected} hasKey />);
    await send(user);
    const summary = await screen.findByRole("group", { name: usageLabel });
    const reset = within(summary).getByRole("button", { name: "リセット" });
    reset.focus();
    expect(document.activeElement).toBe(reset);
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("group", { name: usageLabel })).toBeNull();
    await send(user);
    expect(within(await screen.findByRole("group", { name: usageLabel })).getByText("入力 5,000 トークン")).toBeTruthy();
  });

  it("resets usage when the project root changes", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Chat root="/project-a" selected={selected} hasKey />);
    await send(user);
    await screen.findByRole("group", { name: usageLabel });
    rerender(<Chat root="/project-b" selected={selected} hasKey />);
    expect(screen.queryByRole("group", { name: usageLabel })).toBeNull();
    await send(user);
    expect(within(await screen.findByRole("group", { name: usageLabel })).getByText("入力 5,000 トークン")).toBeTruthy();
  });

  it("ignores usage from a request completed after switching projects", async () => {
    const user = userEvent.setup();
    let resolveProposal!: (result: EditProposal) => void;
    vi.mocked(api.editStream).mockReturnValueOnce(new Promise(resolve => { resolveProposal = resolve; }));
    const { rerender } = render(<Chat root="/project-a" selected={selected} hasKey />);
    await send(user);
    rerender(<Chat root="/project-b" selected={selected} hasKey />);
    rerender(<Chat root="/project-a" selected={selected} hasKey />);
    await act(async () => { resolveProposal(proposal); });
    expect(screen.queryByRole("group", { name: usageLabel })).toBeNull();
  });

  it("counts unpriced tokens and labels a mixed cost estimate as partial", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValueOnce({
      ...proposal,
      usage: { model: "custom-model", inputTokens: 300, outputTokens: 50, durationMs: 200 },
    });
    render(<Chat root="/project-a" selected={selected} hasKey />);
    await send(user);
    const summary = within(await screen.findByRole("group", { name: usageLabel }));
    expect(summary.getByText("入力 300 トークン")).toBeTruthy();
    expect(summary.queryByText(/推定/)).toBeNull();
    await send(user);
    expect(await summary.findByText("推定 $0.010（一部未算出）")).toBeTruthy();
    expect(summary.getByText("入力 5,300 トークン")).toBeTruthy();
    expect(summary.getByText("出力 1,050 トークン")).toBeTruthy();
  });
});
