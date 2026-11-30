// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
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

  it("候補ボタンにフル相対パスの title 属性が付与され、非衝突時は末尾 2 セグメントを表示する", () => {
    const candidates: Candidate[] = [
      { file: "src/pages/index.tsx", line: 12, preview: "<main>Home</main>" },
      { file: "src/components/index.tsx", line: 8, preview: "export * from './Button';" },
    ];

    render(<Candidates candidates={candidates} onPick={() => {}} />);

    const buttons = screen.getAllByRole("button");
    expect(buttons[0].getAttribute("title")).toBe("src/pages/index.tsx");
    expect(buttons[1].getAttribute("title")).toBe("src/components/index.tsx");

    expect(screen.getByText("pages/index.tsx:12")).not.toBeNull();
    expect(screen.getByText("components/index.tsx:8")).not.toBeNull();
  });

  it("複数候補間で末尾 2 セグメントが衝突する場合、区別できる最小のパスを表示する", () => {
    const candidates: Candidate[] = [
      { file: "packages/web/components/Button.tsx", line: 10, preview: "Web Button" },
      { file: "packages/admin/components/Button.tsx", line: 20, preview: "Admin Button" },
      { file: "packages/shared/utils/format.ts", line: 5, preview: "export function format()" },
    ];

    render(<Candidates candidates={candidates} onPick={() => {}} />);

    // 衝突した 2 候補は 3 セグメントまで拡張されて区別できる
    expect(screen.getByText("web/components/Button.tsx:10")).not.toBeNull();
    expect(screen.getByText("admin/components/Button.tsx:20")).not.toBeNull();
    // 衝突していない候補は末尾 2 セグメントのまま
    expect(screen.getByText("utils/format.ts:5")).not.toBeNull();

    // すべてのボタンにフル相対パスの title が付く
    const buttons = screen.getAllByRole("button");
    expect(buttons[0].getAttribute("title")).toBe("packages/web/components/Button.tsx");
    expect(buttons[1].getAttribute("title")).toBe("packages/admin/components/Button.tsx");
    expect(buttons[2].getAttribute("title")).toBe("packages/shared/utils/format.ts");
  });

  it("同一ファイルの別行候補では不要にパスを拡張せず、浅いパスと深いパスの衝突も区別できる", () => {
    const candidates: Candidate[] = [
      { file: "components/Button.tsx", line: 3, preview: "root button" },
      { file: "src/components/Button.tsx", line: 7, preview: "src button 1" },
      { file: "src/components/Button.tsx", line: 19, preview: "src button 2" },
    ];

    render(<Candidates candidates={candidates} onPick={() => {}} />);

    expect(screen.getByText("components/Button.tsx:3")).not.toBeNull();
    expect(screen.getByText("src/components/Button.tsx:7")).not.toBeNull();
    expect(screen.getByText("src/components/Button.tsx:19")).not.toBeNull();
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
