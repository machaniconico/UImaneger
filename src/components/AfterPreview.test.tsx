// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AfterPreview, LOAD_TIMEOUT_MS } from "./AfterPreview";
import type { ProjectInfo } from "../lib/types";

const runningInfo: ProjectInfo = {
  root: "/demo",
  name: "demo",
  framework: "vite",
  runCommand: "npm run dev",
  running: true,
  beforeProxyPort: 5174,
  afterProxyPort: 5175,
  targetPortBefore: 5173,
  targetPortAfter: 5173,
  gitMode: "worktree",
};

describe("AfterPreview", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("iframe の load まで起動中 overlay を表示し reloadKey 変更で再表示する", () => {
    const { rerender } = render(<AfterPreview info={runningInfo} reloadKey={0} />);

    expect(screen.getByRole("status").textContent).toContain("起動中...");
    fireEvent.load(screen.getByTitle("変更後プレビュー"));
    expect(screen.queryByText("起動中...")).toBeNull();

    rerender(<AfterPreview info={runningInfo} reloadKey={1} />);
    expect(screen.getByRole("status").textContent).toContain("起動中...");
  });

  it("running=false の通常停止なら停止中 overlay を表示する", () => {
    render(
      <AfterPreview
        info={{ ...runningInfo, running: false, afterProxyPort: null }}
      />
    );

    expect(screen.getByRole("status").textContent).toContain("停止中です…");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("iframe が時間内に load したらエラーを出さない", () => {
    vi.useFakeTimers();

    render(<AfterPreview info={runningInfo} />);

    fireEvent.load(screen.getByTitle("変更後プレビュー"));
    act(() => {
      vi.advanceTimersByTime(LOAD_TIMEOUT_MS + 5000);
    });

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("時間内に load しなければ接続エラー overlay を表示する", () => {
    vi.useFakeTimers();

    render(<AfterPreview info={runningInfo} />);

    act(() => {
      vi.advanceTimersByTime(LOAD_TIMEOUT_MS);
    });

    expect(screen.getByRole("alert").textContent).toContain(
      "対象アプリに接続できません — 起動ログを確認してください"
    );
  });

  it("稼働中は緑点に視覚外テキスト「稼働中」を持つ", () => {
    render(<AfterPreview info={runningInfo} />);
    expect(screen.getByText("稼働中")).not.toBeNull();
  });
});

describe("AfterPreview の要素選択", () => {
  afterEach(cleanup);

  const ORIGIN = "http://localhost:5175";
  const descriptor = {
    tag: "h1",
    classes: [],
    attrs: {},
    domPath: "body>h1",
  };

  function fromFrame(data: unknown, origin = ORIGIN) {
    const frame = screen.getByTitle("変更後プレビュー") as HTMLIFrameElement;
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { data, origin, source: frame.contentWindow })
      );
    });
  }

  it("選択モード中は iframe からの選択を onSelect へ渡す", () => {
    const onSelect = vi.fn();
    render(<AfterPreview info={runningInfo} selectMode onSelect={onSelect} />);

    fromFrame({ type: "uim:select", payload: descriptor }, "http://evil.test");
    expect(onSelect).not.toHaveBeenCalled();

    fromFrame({ type: "uim:select", payload: descriptor });
    expect(onSelect).toHaveBeenCalledWith(descriptor);
  });

  it("選択モードでなければ選択を無視し、案内も出さない", () => {
    const onSelect = vi.fn();
    render(<AfterPreview info={runningInfo} onSelect={onSelect} />);

    fromFrame({ type: "uim:select", payload: descriptor });

    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByText(/^選択モード:/)).toBeNull();
  });

  it("Esc の取消を onCancel へ渡す", () => {
    const onCancel = vi.fn();
    render(<AfterPreview info={runningInfo} selectMode onCancel={onCancel} />);

    fromFrame({ type: "uim:cancel" });

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("ホバー候補を読み上げ領域に出し、選択モード終了で消す", () => {
    const { rerender } = render(
      <AfterPreview info={runningInfo} selectMode focusOnSelect />
    );
    expect(screen.getByText(/^選択モード:/)).not.toBeNull();

    fromFrame({ type: "uim:hover-candidate", tag: "button", text: "保存" });
    expect(screen.getByText('button "保存"').getAttribute("aria-live")).toBe("polite");

    rerender(<AfterPreview info={runningInfo} selectMode={false} />);
    expect(screen.queryByText('button "保存"')).toBeNull();
  });

  it("操作していないペインの候補は読み上げない(2 ペインの二重読み上げ防止)", () => {
    render(<AfterPreview info={runningInfo} selectMode focusOnSelect={false} />);

    fromFrame({ type: "uim:hover-candidate", tag: "div", text: "初期候補" });
    expect(screen.queryByText('div "初期候補"')).toBeNull();

    (screen.getByTitle("変更後プレビュー") as HTMLIFrameElement).focus();
    fromFrame({ type: "uim:hover-candidate", tag: "div", text: "初期候補" });
    expect(screen.getByText('div "初期候補"')).not.toBeNull();
  });

  it("見出しのボタンからこのペインで選択を始められる", () => {
    const onRequestSelect = vi.fn();
    render(<AfterPreview info={runningInfo} onRequestSelect={onRequestSelect} />);

    fireEvent.click(screen.getByRole("button", { name: "ここから選択(変更後)" }));

    expect(onRequestSelect).toHaveBeenCalledTimes(1);
  });

  const src = () => screen.getByTitle("変更後プレビュー").getAttribute("src");

  it("パスバーの移動要求を iframe の URL に反映する", () => {
    const { rerender } = render(<AfterPreview info={runningInfo} />);
    expect(src()).toBe(`${ORIGIN}/`);

    rerender(<AfterPreview info={runningInfo} navigation={{ path: "/settings", nonce: 1 }} />);
    expect(src()).toBe(`${ORIGIN}/settings`);
  });

  it("iframe 内の移動では src を変えず、再読込のときに現在のパスから開く", () => {
    const onRouteChange = vi.fn();
    const { rerender } = render(
      <AfterPreview info={runningInfo} onRouteChange={onRouteChange} />
    );
    const first = screen.getByTitle("変更後プレビュー");

    fromFrame({ type: "uim:route", path: "/about" });
    expect(onRouteChange).toHaveBeenCalledWith("/about");
    rerender(<AfterPreview info={runningInfo} onRouteChange={onRouteChange} />);
    expect(screen.getByTitle("変更後プレビュー")).toBe(first);
    expect(src()).toBe(`${ORIGIN}/`);

    rerender(<AfterPreview info={runningInfo} reloadKey={1} />);
    expect(src()).toBe(`${ORIGIN}/about`);
  });
});
