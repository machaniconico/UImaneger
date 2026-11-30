// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Candidates } from "./Candidates";
import type { Candidate } from "../lib/types";

describe("Candidates", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("候補が空のときは何も描画しない", () => {
    const { container } = render(<Candidates candidates={[]} onPick={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it("候補一覧コンテナに role='region' と aria-label が付与される", () => {
    const candidates: Candidate[] = [
      { file: "src/pages/index.tsx", line: 12, preview: "export default function Page() {}" },
    ];
    render(<Candidates candidates={candidates} onPick={() => {}} />);

    const region = screen.getByRole("region", { name: "編集候補ファイル一覧" });
    expect(region).not.toBeNull();
  });

  it("各候補ボタンに type='button' が付与され、form 内でも submit を発火しない", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const onPick = vi.fn();
    const candidates: Candidate[] = [
      { file: "src/pages/index.tsx", line: 10, preview: "const a = 1;" },
      { file: "src/components/index.tsx", line: 20, preview: "const b = 2;" },
    ];

    render(
      <form onSubmit={onSubmit}>
        <Candidates candidates={candidates} onPick={onPick} />
      </form>
    );

    const buttons = screen.getAllByRole("button") as HTMLButtonElement[];
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(btn.getAttribute("type")).toBe("button");
    }

    await user.click(buttons[0]);
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(candidates[0]);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("候補ボタンにフル相対パスと行番号の title 属性が付与され、パスと :line が別要素（shrink-0）で描画される", () => {
    const candidates: Candidate[] = [
      { file: "src/pages/index.tsx", line: 12, preview: "<main>Home</main>" },
      { file: "src/components/index.tsx", line: 8, preview: "export * from './Button';" },
    ];

    render(<Candidates candidates={candidates} onPick={() => {}} />);

    const buttons = screen.getAllByRole("button");
    expect(buttons[0].getAttribute("title")).toBe("src/pages/index.tsx:12");
    expect(buttons[1].getAttribute("title")).toBe("src/components/index.tsx:8");

    const path0 = within(buttons[0]).getByText("pages/index.tsx");
    const line0 = within(buttons[0]).getByText(":12");
    expect(path0.tagName).toBe("SPAN");
    expect(path0.className).toContain("truncate");
    expect(path0.className).toContain("min-w-0");
    expect(line0.tagName).toBe("SPAN");
    expect(line0.className).toContain("shrink-0");
    expect(path0).not.toBe(line0);

    expect(within(buttons[1]).getByText("components/index.tsx")).not.toBeNull();
    expect(within(buttons[1]).getByText(":8")).not.toBeNull();
  });

  it("複数候補間で末尾 2 セグメントが衝突する場合、区別できる最小のパスを表示する", () => {
    const candidates: Candidate[] = [
      { file: "packages/web/components/Button.tsx", line: 10, preview: "Web Button" },
      { file: "packages/admin/components/Button.tsx", line: 20, preview: "Admin Button" },
      { file: "packages/shared/utils/format.ts", line: 5, preview: "export function format()" },
    ];

    render(<Candidates candidates={candidates} onPick={() => {}} />);

    const buttons = screen.getAllByRole("button");
    // 衝突した 2 候補は 3 セグメントまで拡張されて区別できる
    expect(within(buttons[0]).getByText("web/components/Button.tsx")).not.toBeNull();
    expect(within(buttons[0]).getByText(":10")).not.toBeNull();
    expect(within(buttons[1]).getByText("admin/components/Button.tsx")).not.toBeNull();
    expect(within(buttons[1]).getByText(":20")).not.toBeNull();
    // 衝突していない候補は末尾 2 セグメントのまま
    expect(within(buttons[2]).getByText("utils/format.ts")).not.toBeNull();
    expect(within(buttons[2]).getByText(":5")).not.toBeNull();

    // すべてのボタンにフル相対パス:行番号の title が付く
    expect(buttons[0].getAttribute("title")).toBe("packages/web/components/Button.tsx:10");
    expect(buttons[1].getAttribute("title")).toBe("packages/admin/components/Button.tsx:20");
    expect(buttons[2].getAttribute("title")).toBe("packages/shared/utils/format.ts:5");
  });

  it("同一ファイルの別行候補では不要にパスを拡張せず、浅いパスと深いパスの衝突も区別できる", () => {
    const candidates: Candidate[] = [
      { file: "components/Button.tsx", line: 3, preview: "root button" },
      { file: "src/components/Button.tsx", line: 7, preview: "src button 1" },
      { file: "src/components/Button.tsx", line: 19, preview: "src button 2" },
    ];

    render(<Candidates candidates={candidates} onPick={() => {}} />);

    const buttons = screen.getAllByRole("button");
    expect(within(buttons[0]).getByText("components/Button.tsx")).not.toBeNull();
    expect(within(buttons[0]).getByText(":3")).not.toBeNull();
    expect(within(buttons[1]).getByText("src/components/Button.tsx")).not.toBeNull();
    expect(within(buttons[1]).getByText(":7")).not.toBeNull();
    expect(within(buttons[2]).getByText("src/components/Button.tsx")).not.toBeNull();
    expect(within(buttons[2]).getByText(":19")).not.toBeNull();
  });

  it("root 指定時は絶対パスからプロジェクト相対パスを導出して表示・title に使い、onPick には元の絶対パスを渡す", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    const posixCandidates: Candidate[] = [
      { file: "/workspace/app/src/pages/index.tsx", line: 12, preview: "Page" },
      { file: "/workspace/app/packages/admin/pages/index.tsx", line: 34, preview: "Admin Page" },
    ];

    render(
      <Candidates
        candidates={posixCandidates}
        root="/workspace/app"
        onPick={onPick}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons[0].getAttribute("title")).toBe("src/pages/index.tsx:12");
    expect(buttons[1].getAttribute("title")).toBe("packages/admin/pages/index.tsx:34");
    expect(within(buttons[0]).getByText("src/pages/index.tsx")).not.toBeNull();
    expect(within(buttons[1]).getByText("admin/pages/index.tsx")).not.toBeNull();

    await user.click(buttons[0]);
    expect(onPick).toHaveBeenCalledWith(posixCandidates[0]);
    expect(onPick.mock.calls[0][0].file).toBe("/workspace/app/src/pages/index.tsx");
  });

  it("root 指定時は Windows のバックスラッシュ区切り絶対パスにも対応し、境界外の類似パスは誤除去しない", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    const winCandidates: Candidate[] = [
      { file: "C:\\workspace\\app\\src\\pages\\index.tsx", line: 12, preview: "Win Page" },
      { file: "C:\\workspace\\app2\\src\\other.tsx", line: 5, preview: "Other App" },
    ];

    render(
      <Candidates
        candidates={winCandidates}
        root={"C:\\workspace\\app\\"}
        onPick={onPick}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons[0].getAttribute("title")).toBe("src/pages/index.tsx:12");
    expect(buttons[1].getAttribute("title")).toBe("C:\\workspace\\app2\\src\\other.tsx:5");

    await user.click(buttons[0]);
    expect(onPick).toHaveBeenCalledWith(winCandidates[0]);
  });

  it("busy 中は全候補ボタンが無効化され、クリックしても onPick が呼ばれない", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    const candidates: Candidate[] = [
      { file: "src/App.tsx", line: 15, preview: "return <div />;" },
      { file: "src/Header.tsx", line: 4, preview: "return <header />;" },
    ];

    render(<Candidates candidates={candidates} busy onPick={onPick} />);

    const buttons = screen.getAllByRole("button") as HTMLButtonElement[];
    for (const btn of buttons) {
      expect(btn.disabled).toBe(true);
      await user.click(btn);
    }
    expect(onPick).not.toHaveBeenCalled();
  });
});
