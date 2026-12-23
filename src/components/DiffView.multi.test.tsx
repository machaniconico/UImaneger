// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DIFF_LINE_LIMIT, DiffView } from "./DiffView";

afterEach(cleanup);

const diffA = "--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n";
const diffB =
  "--- a/src/ui/styles.css\n+++ b/src/ui/styles.css\n@@ -1,2 +1,3 @@\n .x {}\n+.y {}\n+.z {}\n-.old {}\n";

function renderMulti(overrides: Partial<Parameters<typeof DiffView>[0]> = {}) {
  const onApply = vi.fn();
  const onReject = vi.fn();
  render(
    <DiffView
      diff={diffA + diffB}
      relFile="src/App.tsx"
      files={[
        { file: "src/App.tsx", diff: diffA },
        { file: "src/ui/styles.css", diff: diffB },
      ]}
      confidence="high"
      onApply={onApply}
      onReject={onReject}
      {...overrides}
    />
  );
  return { onApply, onReject };
}

describe("DiffView 複数ファイル", () => {
  it("ファイルごとのタブを出し、最初のファイルの差分と +/- 行数を表示する", () => {
    renderMulti();
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].getAttribute("aria-selected")).toBe("false");
    expect(within(tabs[0]).getByText("App.tsx")).not.toBeNull();
    expect(tabs[0].textContent).toContain("+1");
    expect(tabs[0].textContent).toContain("-1");
    expect(tabs[1].textContent).toContain("styles.css");
    expect(tabs[1].textContent).toContain("+2");
    expect(screen.getByText("2 ファイルの変更")).not.toBeNull();
    expect(screen.getByRole("tabpanel").textContent).toContain("+const a = 2;");
    expect(screen.getByRole("tabpanel").textContent).not.toContain(".y {}");
  });

  it("タブのクリックで差分が切り替わり、roving tabindex になる", () => {
    renderMulti();
    const tabs = screen.getAllByRole("tab");
    fireEvent.click(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].tabIndex).toBe(0);
    expect(tabs[0].tabIndex).toBe(-1);
    const panel = screen.getByRole("tabpanel");
    expect(panel.textContent).toContain("+.y {}");
    expect(panel.textContent).not.toContain("const a");
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[1].id);
    expect(screen.getByText("src/ui/styles.css")).not.toBeNull();
  });

  it("矢印キー・Home・End でタブを移動し、端では循環する", () => {
    renderMulti();
    const tabs = screen.getAllByRole("tab");
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.keyDown(tabs[1], { key: "ArrowRight" });
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tabs[1], { key: "Home" });
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tabs[0], { key: "End" });
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
  });

  it("承認・却下は全ファイル一括のボタンで、ラベルにファイル数を出す", () => {
    const { onApply, onReject } = renderMulti();
    fireEvent.click(screen.getByRole("button", { name: "全 2 ファイルを承認して適用" }));
    fireEvent.click(screen.getByRole("button", { name: "すべて却下" }));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it("busy の間は承認・却下を押せない", () => {
    renderMulti({ busy: true });
    expect(
      (screen.getByRole("button", { name: "全 2 ファイルを承認して適用" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect((screen.getByRole("button", { name: "すべて却下" }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });

  it("files が 1 件だけならタブを出さず従来の表示のまま", () => {
    renderMulti({ files: [{ file: "src/App.tsx", diff: diffA }], diff: diffA });
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("button", { name: "承認して適用" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "却下" })).not.toBeNull();
  });

  it("別ファイルの未表示行も数え、全体を展開してから承認できるようにする", () => {
    const long =
      "--- a/big.txt\n+++ b/big.txt\n@@ -1 +1 @@\n" +
      Array.from({ length: DIFF_LINE_LIMIT + 10 }, (_, i) => `+line ${i}`).join("\n") +
      "\n";
    const longLines = long.split("\n").length - 1;
    renderMulti({
      diff: diffA + long,
      files: [
        { file: "src/App.tsx", diff: diffA },
        { file: "big.txt", diff: long },
      ],
    });
    // 先頭タブに隠れ行は無いが、別タブの未表示行を注意書きと承認ボタンの文言に出す
    expect(screen.getByText("他のファイルに未表示の差分があります。")).not.toBeNull();
    const total = diffA.split("\n").length - 1 + longLines;
    const apply = screen.getByRole("button", {
      name: `2 ファイル・全 ${total} 行を承認して適用（うち ${longLines - DIFF_LINE_LIMIT} 行は未表示）`,
    });
    expect(apply).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: `残り ${longLines - DIFF_LINE_LIMIT} 行を表示` }));
    expect(screen.getByRole("button", { name: "全 2 ファイルを承認して適用" })).not.toBeNull();
  });

  it("diff が差し替わる(files が変わる)と先頭タブに戻る", () => {
    const props = {
      relFile: "src/App.tsx",
      onApply: vi.fn(),
      onReject: vi.fn(),
    };
    const first = [
      { file: "a.ts", diff: diffA },
      { file: "b.ts", diff: diffB },
    ];
    const { rerender } = render(<DiffView diff={diffA + diffB} files={first} {...props} />);
    fireEvent.click(screen.getAllByRole("tab")[1]);
    expect(screen.getAllByRole("tab")[1].getAttribute("aria-selected")).toBe("true");
    rerender(
      <DiffView
        diff={diffA + diffB}
        files={[
          { file: "c.ts", diff: diffA },
          { file: "d.ts", diff: diffB },
        ]}
        {...props}
      />
    );
    expect(screen.getAllByRole("tab")[0].getAttribute("aria-selected")).toBe("true");
  });
});
