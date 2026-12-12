// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { FilePicker } from "./FilePicker";
import { api } from "../lib/api";

vi.mock("../lib/api", () => ({
  api: { projectFiles: vi.fn() },
  getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

const FILES = ["README.md", "src/App.tsx", "src/lib/util.ts", "src/styles.css", "src/ui/Card.tsx", "src/ui/Menu.tsx"];

function Harness(props: { initial?: string[]; elementSelected?: boolean; disabled?: boolean; onChange?: (f: string[]) => void }) {
  const [selected, setSelected] = useState<string[]>(props.initial ?? []);
  return (
    <FilePicker
      selected={selected}
      onChange={(f) => {
        props.onChange?.(f);
        setSelected(f);
      }}
      elementSelected={props.elementSelected}
      disabled={props.disabled}
      root="/proj"
    />
  );
}

async function openPicker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
  return screen.findByRole("option", { name: "README.md" });
}

describe("FilePicker", () => {
  beforeEach(() => {
    vi.mocked(api.projectFiles).mockReset();
    vi.mocked(api.projectFiles).mockResolvedValue({ ok: true, files: FILES, truncated: false });
  });
  afterEach(cleanup);

  it("閉じている間は取得せず、開くと現在の root つきで一覧を取得して表示する", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(api.projectFiles).not.toHaveBeenCalled();
    await openPicker(user);
    expect(api.projectFiles).toHaveBeenCalledWith("", "/proj");
    expect(screen.getAllByRole("option")).toHaveLength(FILES.length);
    expect(screen.getByRole("status").textContent).toBe(`${FILES.length} 件`);
    expect(screen.getByRole("button", { name: /ファイルを直接指定/ }).getAttribute("aria-expanded")).toBe("true");
  });

  it("入力に応じてサーバへ絞り込みを問い合わせる(インクリメンタル検索)", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await openPicker(user);
    vi.mocked(api.projectFiles).mockResolvedValue({ ok: true, files: ["src/ui/Card.tsx"], truncated: false });
    await user.type(screen.getByRole("combobox", { name: "ファイルを検索" }), "card");
    await waitFor(() => expect(api.projectFiles).toHaveBeenLastCalledWith("card", "/proj"));
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
  });

  it("該当なしは空状態を表示する", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await openPicker(user);
    vi.mocked(api.projectFiles).mockResolvedValue({ ok: true, files: [], truncated: false });
    await user.type(screen.getByRole("combobox"), "zzz");
    expect(await screen.findByText("該当するファイルがありません")).not.toBeNull();
  });

  it("取得に失敗したらエラーを alert で表示する", async () => {
    const user = userEvent.setup();
    vi.mocked(api.projectFiles).mockRejectedValue(new Error("プロジェクト未オープン"));
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("プロジェクト未オープン");
  });

  it("打ち切り(truncated)のときは絞り込みを促す", async () => {
    const user = userEvent.setup();
    vi.mocked(api.projectFiles).mockResolvedValue({ ok: true, files: FILES, truncated: true });
    render(<Harness />);
    await openPicker(user);
    expect(screen.getByText(/一部のみ表示/)).not.toBeNull();
  });

  it("クリックで選択・解除でき、チップに並び、件数バッジが更新される", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await openPicker(user);
    await user.click(screen.getByRole("option", { name: "src/App.tsx" }));
    await user.click(screen.getByRole("option", { name: "src/styles.css" }));
    expect(onChange).toHaveBeenLastCalledWith(["src/App.tsx", "src/styles.css"]);
    const chips = screen.getByRole("list", { name: "指定したファイル" });
    expect(chips.textContent).toContain("src/App.tsx");
    expect(chips.textContent).toContain("src/styles.css");
    expect(screen.getByRole("option", { name: "src/App.tsx" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: /ファイルを直接指定/ }).textContent).toContain("2/5");

    await user.click(screen.getByRole("option", { name: "src/App.tsx" }));
    expect(onChange).toHaveBeenLastCalledWith(["src/styles.css"]);
  });

  it("チップの × で個別に外せる", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={["src/App.tsx", "README.md"]} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "src/App.tsx を指定から外す" }));
    expect(onChange).toHaveBeenCalledWith(["README.md"]);
    expect(screen.queryByRole("button", { name: "src/App.tsx を指定から外す" })).toBeNull();
  });

  it("5 件で上限になり、未選択の項目は選べず案内が出る(解除すれば再び選べる)", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Harness
        initial={["README.md", "src/App.tsx", "src/lib/util.ts", "src/styles.css", "src/ui/Card.tsx"]}
        onChange={onChange}
      />
    );
    await user.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
    const blocked = await screen.findByRole("option", { name: "src/ui/Menu.tsx" });
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText(/上限の 5 ファイルを選択済み/)).not.toBeNull();
    await user.click(blocked);
    expect(onChange).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "README.md を指定から外す" }));
    await user.click(screen.getByRole("option", { name: "src/ui/Menu.tsx" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "src/App.tsx",
      "src/lib/util.ts",
      "src/styles.css",
      "src/ui/Card.tsx",
      "src/ui/Menu.tsx",
    ]);
  });

  it("キーボード: ↓↑ で移動、Enter で選択切替、Esc で閉じてトグルへ戻る", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await openPicker(user);
    const input = screen.getByRole("combobox");
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[0].id);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(input.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[2].id);
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(["src/lib/util.ts"]);
    await user.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}");
    // 先頭から ↑ で末尾へ循環
    expect(input.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[5].id);
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(["src/lib/util.ts", "src/ui/Menu.tsx"]);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /ファイルを直接指定/ }));
  });

  it("Ctrl+Enter は選択を切り替えない(送信ショートカットを邪魔しない)", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await openPicker(user);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", ctrlKey: true });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("検索欄が空の Backspace で最後のチップを外す", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={["README.md", "src/App.tsx"]} onChange={onChange} />);
    await openPicker(user);
    await user.keyboard("{Backspace}");
    expect(onChange).toHaveBeenCalledWith(["README.md"]);
  });

  it("要素を選択中は一覧を開けず、優先される旨を案内する(指定済みのチップは残る)", () => {
    render(<Harness initial={["src/App.tsx"]} elementSelected />);
    expect((screen.getByRole("button", { name: /ファイルを直接指定/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/要素を選択中は、その要素が編集対象になります/)).not.toBeNull();
    expect(screen.getByText("src/App.tsx")).not.toBeNull();
    expect(api.projectFiles).not.toHaveBeenCalled();
  });

  it("disabled の間はトグルとチップの × を押せない", () => {
    render(<Harness initial={["src/App.tsx"]} disabled />);
    expect((screen.getByRole("button", { name: /ファイルを直接指定/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "src/App.tsx を指定から外す" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("古い検索の応答で新しい結果を上書きしない", async () => {
    const user = userEvent.setup();
    let resolveSlow!: (v: { ok: boolean; files: string[]; truncated: boolean }) => void;
    vi.mocked(api.projectFiles)
      .mockResolvedValueOnce({ ok: true, files: FILES, truncated: false })
      .mockImplementationOnce(
        () => new Promise((r) => { resolveSlow = r; })
      )
      .mockResolvedValueOnce({ ok: true, files: ["src/ui/Menu.tsx"], truncated: false });
    render(<Harness />);
    await openPicker(user);
    await user.type(screen.getByRole("combobox"), "a");
    await waitFor(() => expect(api.projectFiles).toHaveBeenCalledTimes(2));
    await user.type(screen.getByRole("combobox"), "b");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    resolveSlow({ ok: true, files: ["stale.ts"], truncated: false });
    await Promise.resolve();
    expect(screen.queryByRole("option", { name: "stale.ts" })).toBeNull();
    expect(screen.getByRole("option", { name: "src/ui/Menu.tsx" })).not.toBeNull();
  });

  it("検索完了前(debounce・取得中)の Enter は旧結果を選ばず、完了後の Enter で新しい結果を選ぶ", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    let resolveSearch!: (v: { ok: boolean; files: string[]; truncated: boolean }) => void;
    vi.mocked(api.projectFiles)
      .mockResolvedValueOnce({ ok: true, files: ["a.ts"], truncated: false })
      .mockImplementation(() => new Promise((r) => { resolveSearch = r; }));
    render(<Harness onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
    await screen.findByRole("option", { name: "a.ts" });
    const input = screen.getByRole("combobox");

    await user.type(input, "b.ts");
    // debounce 中: 旧結果 a.ts が表示されたまま
    expect(screen.getByRole("option", { name: "a.ts" })).not.toBeNull();
    await user.keyboard("{Enter}");
    expect(onChange).not.toHaveBeenCalled();

    // 取得中: まだ a.ts が表示されたまま
    await waitFor(() => expect(api.projectFiles).toHaveBeenLastCalledWith("b.ts", "/proj"));
    expect(screen.getByRole("option", { name: "a.ts" })).not.toBeNull();
    await user.keyboard("{Enter}");
    expect(onChange).not.toHaveBeenCalled();

    resolveSearch({ ok: true, files: ["b.ts"], truncated: false });
    await screen.findByRole("option", { name: "b.ts" });
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(["b.ts"]);
  });
});
