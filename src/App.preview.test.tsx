// @vitest-environment jsdom
// プレビュー 2 ペインを実物のまま組み合わせた、選択元の表示と同期の確認
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "./App";
import { api } from "./lib/api";
import type { ProjectInfo } from "./lib/types";

vi.mock("./lib/api", () => ({
  api: { status: vi.fn(), streamConnect: vi.fn(), streamDisconnect: vi.fn() },
  getErrorMessage: (error: unknown) => String(error),
}));
vi.mock("./components/ProjectBar.tsx", () => ({
  ProjectBar: ({ onStopped, onInfo }: any) => (
    <>
      <button onClick={onStopped}>停止</button>
      <button onClick={() => onInfo({ ...info, root: "/other" })}>別プロジェクト</button>
    </>
  ),
}));
vi.mock("./components/StreamPreview.tsx", () => ({ StreamPreview: () => <div>接続済み</div> }));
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
    localStorage.clear();
    vi.mocked(api.status).mockResolvedValue({ info, hasKey: true, logs: [] } as any);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const mode = () => screen.getByLabelText("比較表示") as HTMLSelectElement;
  const slider = () => screen.getByRole("slider") as HTMLInputElement;
  const change = (value: string) => fireEvent.change(mode(), { target: { value } });
  it("差分を閉じるとツールバーにフォーカスが戻り、比較モードを維持する", async () => {
    await renderApp();
    change("wipe");
    const opener = screen.getByRole("button", { name: "差分ヒートマップ" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "差分ヒートマップ" });
    fireEvent.keyDown(dialog, { key: "1" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "差分ヒートマップ" })).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(mode().value).toBe("wipe");
  });

  it("単キーで比較モードを選び、再マウント後もサイズと同期状態を復元する", async () => {
    await renderApp();
    fireEvent.keyDown(document.body, { key: "2" });
    expect(mode().value).toBe("wipe");
    fireEvent.change(screen.getByLabelText("ビューポートサイズ"), { target: { value: "tablet" } });
    fireEvent.click(screen.getByRole("switch"));
    cleanup();
    await renderApp();
    expect(mode().value).toBe("wipe");
    expect((screen.getByLabelText("ビューポートサイズ") as HTMLSelectElement).value).toBe("tablet");
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false");
  });
  const adjust = (value: number) => fireEvent.change(slider(), { target: { value } });
  const pong = (title: string, origin: string) => fromFrame(title, origin, { type: "uim:pong" });
  function confirmFrames() {
    fireEvent.load(frame("編集前プレビュー"));
    fireEvent.load(frame("変更後プレビュー"));
    pong("編集前プレビュー", BEFORE);
    pong("変更後プレビュー", AFTER);
  }

  it("主ポインターだけを追跡し、取消・選択・再読込でドラッグを解除する", async () => {
    await renderApp();
    confirmFrames();
    change("wipe");
    adjust(23);
    const handle = screen.getByTestId("wipe-handle");
    const capture = vi.fn();
    const release = vi.fn();
    Object.assign(handle, {
      setPointerCapture: capture,
      hasPointerCapture: () => true,
      releasePointerCapture: release,
    });
    const rect = vi.spyOn(handle.parentElement!, "getBoundingClientRect");
    rect.mockReturnValue(new DOMRect(100, 0, 200, 200));
    const primary = { pointerId: 1, clientX: 156, isPrimary: true, button: 0 };
    const down = () => fireEvent.pointerDown(handle, primary);
    const move = () => fireEvent.pointerMove(handle, { ...primary, clientX: 210 });
    const before = frame("編集前プレビュー");
    fireEvent.pointerDown(handle, { ...primary, button: 2 });
    fireEvent.pointerDown(handle, { ...primary, isPrimary: false });
    rect.mockReturnValueOnce(new DOMRect());
    down();
    expect(capture).not.toHaveBeenCalled();
    capture.mockImplementationOnce(() => {
      throw new Error("capture failed");
    });
    down();
    expect(before.style.pointerEvents).toBe("");
    for (const abort of [
      () => fireEvent.pointerCancel(handle, primary),
      () => fireEvent.lostPointerCapture(handle, primary),
      () => fireEvent.keyDown(window, { key: "Escape" }),
      () => fireEvent.blur(window),
    ]) {
      down();
      expect(before.style.pointerEvents).toBe("none");
      fireEvent.pointerMove(handle, { ...primary, pointerId: 2, clientX: 300 });
      expect(slider().value).toBe("23");
      move();
      expect(slider().value).toBe("50");
      abort();
      move();
      expect(slider().value).toBe("23");
      expect(before.style.pointerEvents).toBe("");
    }
    down();
    fireEvent.pointerUp(handle, { ...primary, clientX: 500 });
    expect(slider().value).toBe("100");
    expect(release).toHaveBeenCalledTimes(5);
    adjust(23);
    down();
    move();
    fireEvent.click(screen.getByText("移動"));
    expect(slider().value).toBe("23");
    expect(slider().disabled).toBe(true);
    confirmFrames();
    down();
    move();
    fireEvent.click(screen.getByLabelText("ここから選択(変更後)"));
    expect(frame("変更後プレビュー").style.pointerEvents).toBe("");
    fromFrame("変更後プレビュー", AFTER, { type: "uim:cancel" });
    expect(slider().value).toBe("23");
    expect(release).toHaveBeenCalledTimes(7);
  });

  it("非 HMR の適用で変更後だけを更新し、値を復元する", async () => {
    const project = { ...info, framework: "Django" };
    vi.mocked(api.status).mockResolvedValue({
      info: project,
      hasKey: true,
      logs: [],
    });
    await renderApp();
    confirmFrames();
    change("opacity");
    adjust(71);
    const before = frame("編集前プレビュー");
    const after = frame("変更後プレビュー");
    act(() => {
      window.dispatchEvent(new Event("uim:applied"));
    });
    expect(frame("編集前プレビュー")).toBe(before);
    expect(frame("変更後プレビュー")).not.toBe(after);
    expect(slider().disabled).toBe(true);
    fireEvent.load(frame("変更後プレビュー"));
    pong("変更後プレビュー", AFTER);
    expect(slider().disabled).toBe(false);
    expect(slider().value).toBe("71");
  });

  it("3モードで iframe と個別の調整値を維持し、透過時の入力を制御する", async () => {
    const post = await renderApp();
    const before = frame("編集前プレビュー");
    const after = frame("変更後プレビュー");
    expect(mode().value).toBe("side-by-side");
    confirmFrames();
    expect(sentOfType(post.before, "uim:ping")).toEqual([[{ type: "uim:ping" }, BEFORE]]);
    change("wipe");
    expect(slider().value).toBe("50");
    for (const value of [0, 1, 50, 99, 100, 23]) {
      adjust(value);
      expect(after.closest("section")!.style.clipPath).toBe(`inset(0 0 0 ${value}%)`);
    }
    change("opacity");
    expect(slider().value).toBe("50");
    for (const value of [0, 1, 50, 99, 100, 71]) {
      adjust(value);
      expect(after.closest("section")!.style.opacity).toBe(String(value / 100));
      expect(before.style.pointerEvents).toBe(value === 0 ? "" : "none");
      expect(after.style.pointerEvents).toBe(value === 100 ? "" : "none");
    }
    expect(after.tabIndex).toBe(-1);
    change("side-by-side");
    expect(after.hasAttribute("tabindex")).toBe(false);
    change("wipe");
    expect(slider().value).toBe("23");
    change("opacity");
    expect(slider().value).toBe("71");
    expect(frame("編集前プレビュー")).toBe(before);
    expect(frame("変更後プレビュー")).toBe(after);
    for (const peer of [post.before, post.after]) {
      expect(sentOfType(peer, "uim:navigate")).toEqual([]);
      expect(sentOfType(peer, "uim:scrollTo")).toEqual([]);
    }
  });

  it("load と現在の両面の pong を待ち、期限切れ・再読込から復帰する", async () => {
    await renderApp();
    confirmFrames();
    change("wipe");
    adjust(23);
    vi.useFakeTimers();
    const reload = () => fireEvent.click(screen.getAllByText("再読込")[1]);
    reload();
    const old = frame("変更後プレビュー").contentWindow;
    fireEvent.load(frame("変更後プレビュー"));
    pong("変更後プレビュー", BEFORE);
    act(() => vi.advanceTimersByTime(14999));
    expect(slider().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(mode().value).toBe("side-by-side");
    expect(screen.getByText(/比較用の接続を確認できません/)).toBeTruthy();
    reload();
    pong("変更後プレビュー", AFTER);
    fireEvent.load(frame("変更後プレビュー"));
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: AFTER,
          source: old,
          data: { type: "uim:pong" },
        })
      );
    });
    expect(slider().disabled).toBe(true);
    pong("変更後プレビュー", AFTER);
    expect(slider().disabled).toBe(false);
    expect(slider().value).toBe("23");
    fireEvent.error(frame("編集前プレビュー"));
    expect(mode().value).toBe("side-by-side");
    expect(mode().disabled).toBe(true);
  });

  it.each(["停止", "別プロジェクト"])("%sで初期化する", async (action) => {
    await renderApp();
    confirmFrames();
    change("opacity");
    adjust(71);
    fireEvent.click(screen.getByText(action));
    expect(mode().value).toBe("side-by-side");
    change("opacity");
    expect(slider().value).toBe("50");
  });

  it.each([{ beforeProxyPort: null }, { running: false }, { beforeError: "準備失敗" }])(
    "比較不可なら並列を維持する %j",
    async (overrides) => {
      vi.mocked(api.status).mockResolvedValue({
        info: { ...info, ...overrides },
        hasKey: true,
        logs: [],
      });
      await act(async () => {
        render(<App />);
      });
      expect(mode().disabled).toBe(true);
      expect(mode().value).toBe("side-by-side");
    }
  );

  it("ネイティブ接続失敗・接続・切断で比較値を保持し、再確認する", async () => {
    await renderApp();
    confirmFrames();
    change("opacity");
    adjust(71);
    vi.mocked(api.streamConnect)
      .mockRejectedValueOnce(new Error("接続失敗"))
      .mockResolvedValueOnce({ ok: true, status: { connected: true } });
    vi.mocked(api.streamDisconnect).mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByText("ネイティブ接続"));
    fireEvent.click(screen.getByText("接続"));
    await screen.findByText("接続失敗");
    expect(slider().value).toBe("71");
    fireEvent.click(screen.getByText("接続"));
    await screen.findByText("接続済み");
    expect(screen.queryByLabelText("比較表示")).toBeNull();
    fireEvent.click(screen.getByText("切断"));
    await screen.findByTitle("変更後プレビュー");
    expect(slider().disabled).toBe(true);
    confirmFrames();
    expect(slider().disabled).toBe(false);
    expect(slider().value).toBe("71");
  });

  it.each([
    ["編集前", "編集前プレビュー", BEFORE, "before"],
    ["変更後", "変更後プレビュー", AFTER, "after"],
  ])("%sペインから選ぶと選択元が保持される", async (label, title, origin, pane) => {
    await renderApp();

    confirmFrames();
    change("wipe");
    adjust(23);
    const start = () =>
      fireEvent.click(screen.getByRole("button", { name: `ここから選択(${label})` }));
    start();
    expect(mode().value).toBe("side-by-side");
    expect(mode().disabled).toBe(true);
    expect(document.activeElement).toBe(frame(title));
    fromFrame(title, origin, {
      type: "uim:select",
      payload: { tag: "h1", classes: [], attrs: {}, domPath: "body>h1" },
    });

    expect(slider().value).toBe("23");
    start();
    fromFrame(title, origin, { type: "uim:cancel" });
    expect(slider().value).toBe("23");
    expect(screen.getByText(`selected:h1 from:${pane}`)).not.toBeNull();
  });

  it("片方の移動とスクロールをもう片方へ適用する", async () => {
    const post = await renderApp();

    confirmFrames();
    change("wipe");
    fromFrame("編集前プレビュー", BEFORE, { type: "uim:route", path: "/settings" });
    fromFrame("編集前プレビュー", BEFORE, { type: "uim:scroll", x: 0, y: 80 });

    adjust(23);
    expect(sentOfType(post.after, "uim:navigate")).toEqual([
      [{ type: "uim:navigate", path: "/settings" }, AFTER],
    ]);
    expect(sentOfType(post.after, "uim:scrollTo")).toEqual([
      [{ type: "uim:scrollTo", x: 0, y: 80 }, AFTER],
    ]);
    expect((screen.getByRole("textbox", { name: "ルートパス" }) as HTMLInputElement).value).toBe(
      "/settings"
    );
  });

  it("同期 OFF では適用しない", async () => {
    const post = await renderApp();

    confirmFrames();
    change("opacity");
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
