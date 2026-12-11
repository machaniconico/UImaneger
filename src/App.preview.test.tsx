// @vitest-environment jsdom
// プレビュー 2 ペインを実物のまま組み合わせた、選択元の表示と同期の確認
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "./App";
import { api } from "./lib/api";
import type { ProjectInfo } from "./lib/types";

vi.mock("./lib/api", () => ({
  api: { status: vi.fn() },
  getErrorMessage: (error: unknown) => String(error),
}));
vi.mock("./components/ProjectBar.tsx", () => ({ ProjectBar: () => null }));
vi.mock("./components/Chat.tsx", () => ({
  Chat: ({ selected, selectedFrom }: any) => (
    <div>
      selected:{selected?.tag ?? "none"} from:{selectedFrom ?? "none"}
    </div>
  ),
}));
vi.mock("./components/GitPanel.tsx", () => ({ GitPanel: () => null }));
vi.mock("./components/HistoryPanel.tsx", () => ({ HistoryPanel: () => null }));
vi.mock("./components/StatusPanel.tsx", () => ({ StatusPanel: () => null }));

const info: ProjectInfo = {
  root: "/demo",
  name: "demo",
  framework: "Vite",
  runCommand: "npm run dev",
  running: true,
  beforeProxyPort: 5174,
  afterProxyPort: 5175,
  targetPortBefore: 5173,
  targetPortAfter: 5173,
  gitMode: "worktree",
};

const BEFORE = "http://localhost:5174";
const AFTER = "http://localhost:5175";
const frame = (title: string) => screen.getByTitle(title) as HTMLIFrameElement;

function fromFrame(title: string, origin: string, data: unknown) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { data, origin, source: frame(title).contentWindow })
    );
  });
}

async function renderApp() {
  // iframe は api.status の解決後に出るが、その解決(setState)は act の外で起きる。
  // act 外では commit と passive effect(usePreviewBridge の message 受信登録)の間に
  // findByTitle が解決し得て、並列実行で遅いと受信登録前にメッセージを送って [] になる。
  // render を act 内で行い、iframe を確認した後にも空の act で保留中の effect を流し切る
  await act(async () => {
    render(<App />);
  });
  await screen.findByTitle("変更後プレビュー");
  await act(async () => {});
  const spy = (title: string) =>
    vi.spyOn(frame(title).contentWindow!, "postMessage").mockImplementation(() => {});
  return { before: spy("編集前プレビュー"), after: spy("変更後プレビュー") };
}

const sentOfType = (post: { mock: { calls: unknown[][] } }, type: string) =>
  post.mock.calls.filter(([m]) => (m as { type: string }).type === type);

describe("App: 2 ペインの選択と同期", () => {
  beforeEach(() => {
    vi.mocked(api.status).mockResolvedValue({ info, hasKey: true, logs: [] } as any);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([
    ["編集前", "編集前プレビュー", BEFORE, "before"],
    ["変更後", "変更後プレビュー", AFTER, "after"],
  ])("%sペインから選ぶと選択元が保持される", async (label, title, origin, pane) => {
    await renderApp();

    fireEvent.click(screen.getByRole("button", { name: `ここから選択(${label})` }));
    fromFrame(title, origin, {
      type: "uim:select",
      payload: { tag: "h1", classes: [], attrs: {}, domPath: "body>h1" },
    });

    expect(screen.getByText(`selected:h1 from:${pane}`)).not.toBeNull();
  });

  it("片方の移動とスクロールをもう片方へ適用する", async () => {
    const post = await renderApp();

    fromFrame("編集前プレビュー", BEFORE, { type: "uim:route", path: "/settings" });
    fromFrame("編集前プレビュー", BEFORE, { type: "uim:scroll", x: 0, y: 80 });

    expect(sentOfType(post.after, "uim:navigate")).toEqual([
      [{ type: "uim:navigate", path: "/settings" }, AFTER],
    ]);
    expect(sentOfType(post.after, "uim:scrollTo")).toEqual([
      [{ type: "uim:scrollTo", x: 0, y: 80 }, AFTER],
    ]);
    expect(
      (screen.getByRole("textbox", { name: "ルートパス" }) as HTMLInputElement).value
    ).toBe("/settings");
  });

  it("同期 OFF では適用しない", async () => {
    const post = await renderApp();

    fireEvent.click(screen.getByRole("switch", { name: "Before↔After 同期" }));
    fromFrame("変更後プレビュー", AFTER, { type: "uim:route", path: "/x" });
    fromFrame("変更後プレビュー", AFTER, { type: "uim:scroll", x: 0, y: 80 });

    expect(sentOfType(post.before, "uim:navigate")).toEqual([]);
    expect(sentOfType(post.before, "uim:scrollTo")).toEqual([]);
  });

  it("パスバーで両ペインの iframe URL を変える", async () => {
    await renderApp();

    const input = screen.getByRole("textbox", { name: "ルートパス" });
    fireEvent.change(input, { target: { value: "settings" } });
    fireEvent.click(screen.getByRole("button", { name: "移動" }));

    expect(frame("編集前プレビュー").getAttribute("src")).toBe(`${BEFORE}/settings`);
    expect(frame("変更後プレビュー").getAttribute("src")).toBe(`${AFTER}/settings`);
  });
});
