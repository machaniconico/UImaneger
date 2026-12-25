// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Chat } from "./Chat";
import { api } from "../lib/api";
import type { DomDescriptor, EditProposal } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    getModels: vi.fn(),
    status: vi.fn(),
    editStream: vi.fn(),
    editCandidate: vi.fn(),
    applyEdit: vi.fn(),
    rejectEdit: vi.fn(),
    undoEdit: vi.fn(),
    redoEdit: vi.fn(),
  },
  getErrorMessage: (error: unknown) =>
    error instanceof Error && error.message ? error.message : String(error),
}));

const descriptor: DomDescriptor = {
  tag: "button",
  id: "btn",
  classes: [],
  attrs: {},
  textSnippet: "Click",
  domPath: "html>body>button",
};
const proposal: EditProposal = {
  ok: true,
  proposalId: "p1",
  diff: "+a\n-b",
  relFile: "src/App.tsx",
  confidence: "high",
};

async function propose(user: ReturnType<typeof userEvent.setup>) {
  vi.mocked(api.editStream).mockResolvedValue(proposal);
  await user.type(screen.getByRole("textbox", { name: "編集指示" }), "赤く");
  await user.click(screen.getByRole("button", { name: /差分を生成/ }));
  await screen.findByRole("button", { name: "承認して適用" });
}

describe("Chat project switching safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(api.getModels).mockResolvedValue({ models: [], default: "" });
    vi.mocked(api.status).mockResolvedValue({
      info: null,
      hasKey: true,
      logs: [],
      undoDepth: 1,
      redoDepth: 1,
    });
  });
  afterEach(cleanup);

  it("復元イベントで現在のプロジェクトの Undo・Redo 件数だけを更新する", async () => {
    render(<Chat root="/a" selected={descriptor} hasKey={true} />);
    await screen.findByRole("button", { name: /undo/ });
    const restored = (root: string) => fireEvent(window, new CustomEvent("uim:applied", {
      detail: { root, undoDepth: 0, redoDepth: 3 },
    }));
    restored("/b");
    expect(screen.getByRole("button", { name: /undo/ })).toBeTruthy();
    restored("/a");
    expect(screen.queryByRole("button", { name: /undo/ })).toBeNull();
    expect(screen.getByRole("button", { name: /redo/ }).textContent).toContain("(3)");
  });

  it("disables send, apply, reject, undo and redo while the project is being opened", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Chat selected={descriptor} hasKey={true} projectBusy={false} />);
    await propose(user);
    await screen.findByRole("button", { name: /undo/ });
    await screen.findByRole("button", { name: /redo/ });

    rerender(<Chat selected={descriptor} hasKey={true} projectBusy={true} />);
    for (const name of [/承認して適用/, /却下/, /undo/, /redo/, /差分を生成/]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled, String(name)).toBe(true);
    }
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).disabled).toBe(true);
  });

  it("does not fire uim:applied or log when an apply resolves after unmount", async () => {
    const user = userEvent.setup();
    let resolveApply!: (v: any) => void;
    vi.mocked(api.applyEdit).mockReturnValue(new Promise((r) => (resolveApply = r)));
    const applied = vi.fn();
    window.addEventListener("uim:applied", applied);
    const { unmount } = render(<Chat selected={descriptor} hasKey={true} />);
    await propose(user);
    await user.click(screen.getByRole("button", { name: "承認して適用" }));
    unmount();
    await act(async () => {
      resolveApply({ ok: true, relFile: "src/App.tsx", undoDepth: 2 });
    });
    window.removeEventListener("uim:applied", applied);
    expect(applied).not.toHaveBeenCalled();
  });

  it("does not fire uim:applied when undo / redo resolve after unmount", async () => {
    const user = userEvent.setup();
    let resolveUndo!: (v: any) => void;
    let resolveRedo!: (v: any) => void;
    vi.mocked(api.undoEdit).mockReturnValue(new Promise((r) => (resolveUndo = r)));
    vi.mocked(api.redoEdit).mockReturnValue(new Promise((r) => (resolveRedo = r)));
    const applied = vi.fn();
    window.addEventListener("uim:applied", applied);
    const first = render(<Chat selected={descriptor} hasKey={true} />);
    await user.click(await screen.findByRole("button", { name: /undo/ }));
    first.unmount();
    await act(async () => {
      resolveUndo({ ok: true, relFile: "a", undoDepth: 0, redoDepth: 2 });
    });
    cleanup();
    render(<Chat selected={descriptor} hasKey={true} />);
    await user.click(await screen.findByRole("button", { name: /redo/ }));
    cleanup();
    await act(async () => {
      resolveRedo({ ok: true, relFile: "a", undoDepth: 1, redoDepth: 0 });
    });
    window.removeEventListener("uim:applied", applied);
    expect(applied).not.toHaveBeenCalled();
  });
});

describe("Chat instruction draft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(api.getModels).mockResolvedValue({ models: [], default: "" });
    vi.mocked(api.status).mockResolvedValue({ info: null, hasKey: true, logs: [] });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("restores an unsent instruction after a reload (remount) for the same project", async () => {
    const user = userEvent.setup();
    const first = render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "下書き");
    first.unmount();
    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("下書き");
  });

  it("isolates drafts per project and removes other project keys on switch", async () => {
    const user = userEvent.setup();
    const first = render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "下書きA");
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("下書きA");
    first.unmount();

    render(<Chat selected={descriptor} hasKey={true} root="/b" />);
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("");
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBeNull();
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "下書きB");
    expect(sessionStorage.getItem("uim:draft:instruction:/b")).toBe("下書きB");
    cleanup();

    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("");
    expect(sessionStorage.getItem("uim:draft:instruction:/b")).toBeNull();
  });

  it("clears the instruction draft after sending", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(proposal);
    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "下書き");
    await user.click(screen.getByRole("button", { name: /差分を生成/ }));
    await screen.findByRole("button", { name: "承認して適用" });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBeNull();
    cleanup();
    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("");
  });

  it("still works when sessionStorage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const user = userEvent.setup();
    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "x");
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("x");
  });

  it("wraps long unbroken log text instead of overflowing", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue({ ok: false, error: "x".repeat(300) });
    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "a");
    await user.click(screen.getByRole("button", { name: /差分を生成/ }));
    const el = await waitFor(() => screen.getByText(/xxxxxxxx/));
    expect(el.className).toContain("break-words");
  });

  it("expands a collapsed >400-line diff on Ctrl/Cmd+Enter instead of applying immediately, then applies after expansion", async () => {
    const user = userEvent.setup();
    const bigDiff = Array.from({ length: 500 }, (_, i) => `+line ${i}`).join("\n");
    vi.mocked(api.editStream).mockResolvedValue({
      ...proposal,
      diff: bigDiff,
    });
    vi.mocked(api.applyEdit).mockResolvedValue({
      ok: true,
      relFile: "src/App.tsx",
      undoDepth: 1,
    });
    const scrolled: Element[] = [];
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function () {
      scrolled.push(this);
    };

    try {
      const { container } = render(<Chat selected={descriptor} hasKey={true} root="/a" />);
      const textarea = screen.getByRole("textbox", { name: "編集指示" });
      await user.type(textarea, "大きく変更");
      await user.click(screen.getByRole("button", { name: /差分を生成/ }));
      await screen.findByRole("button", {
        name: "全 500 行を承認して適用（うち 100 行は未表示）",
      });

      // 1回目の Ctrl+Enter: 折りたたみ中なので適用せず展開し、<pre> へフォーカス＆新規表示行へスクロール
      fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true, repeat: false });
      expect(api.applyEdit).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /残り/ })).toBeNull();
      expect(screen.getByRole("button", { name: "承認して適用" })).not.toBeNull();
      const pre = container.querySelector("pre");
      expect(pre).not.toBeNull();
      expect(document.activeElement).toBe(pre);
      expect(scrolled.some((el) => el.querySelector(".diff-code")?.textContent === "+line 400")).toBe(true);

      // 長押しによる自動リピート(repeat: true)では適用しない
      fireEvent.keyDown(document, { key: "Enter", ctrlKey: true, repeat: true });
      expect(api.applyEdit).not.toHaveBeenCalled();

      // 展開後の新しい Ctrl+Enter 押下: 適用が実行される
      fireEvent.keyDown(document, { key: "Enter", ctrlKey: true, repeat: false });
      await waitFor(() => expect(api.applyEdit).toHaveBeenCalledWith("p1", "/a"));
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("does not restore instruction or sessionStorage when send fails after clearDraftNonce increments", async () => {
    const user = userEvent.setup();
    let rejectSend!: (e: Error) => void;
    vi.mocked(api.editStream).mockReturnValue(
      new Promise((_, reject) => {
        rejectSend = reject;
      })
    );
    const { rerender } = render(
      <Chat selected={descriptor} hasKey={true} root="/a" clearDraftNonce={0} />
    );
    const textarea = screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement;
    await user.type(textarea, "生成中の指示");
    await user.click(screen.getByRole("button", { name: /差分を生成/ }));

    // 生成中に Stop が実行され clearDraftNonce が進む
    rerender(<Chat selected={descriptor} hasKey={true} root="/a" clearDraftNonce={1} />);

    // その後、保留中だった生成リクエストが失敗しても下書きは復元しない
    await act(async () => {
      rejectSend(new Error("生成失敗"));
    });
    expect(await screen.findByText("✗ 生成失敗")).not.toBeNull();
    expect(textarea.value).toBe("");
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBeNull();
  });

  it("clears only unsent instruction and sessionStorage draft when clearDraftNonce increments, keeping proposal and log", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(proposal);
    const { rerender } = render(
      <Chat selected={descriptor} hasKey={true} root="/a" clearDraftNonce={0} />
    );
    const textarea = screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement;
    await user.type(textarea, "赤くして");
    await user.click(screen.getByRole("button", { name: /差分を生成/ }));
    await screen.findByRole("button", { name: "承認して適用" });

    // 提案表示中に次の未送信下書きを入力
    await user.type(textarea, "次の下書き");
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("次の下書き");

    rerender(<Chat selected={descriptor} hasKey={true} root="/a" clearDraftNonce={1} />);
    expect(textarea.value).toBe("");
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBeNull();
    // 提案と会話ログは消えない
    expect(screen.getByRole("button", { name: "承認して適用" })).not.toBeNull();
    expect(screen.getByText("赤くして")).not.toBeNull();
  });

  it("passes current root as expectedRoot on editStream, editCandidate, applyEdit, rejectEdit, undoEdit, and redoEdit", async () => {
    const user = userEvent.setup();
    const candidate = { file: "src/App.tsx", line: 10, preview: "const x = 1" };
    vi.mocked(api.status).mockResolvedValue({
      info: null,
      hasKey: true,
      logs: [],
      undoDepth: 1,
      redoDepth: 1,
    });
    vi.mocked(api.editStream)
      .mockResolvedValueOnce({ ok: false, candidates: [candidate] })
      .mockResolvedValueOnce(proposal);
    vi.mocked(api.editCandidate).mockResolvedValue(proposal);
    vi.mocked(api.applyEdit).mockResolvedValue({ ok: true, relFile: "src/App.tsx", undoDepth: 2 });
    vi.mocked(api.rejectEdit).mockResolvedValue({ ok: true });
    vi.mocked(api.undoEdit).mockResolvedValue({
      ok: true,
      relFile: "src/App.tsx",
      undoDepth: 1,
      redoDepth: 2,
    });
    vi.mocked(api.redoEdit).mockResolvedValue({
      ok: true,
      relFile: "src/App.tsx",
      undoDepth: 2,
      redoDepth: 1,
    });

    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    await screen.findByRole("button", { name: /undo/ });

    // editStream + editCandidate + rejectEdit
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "赤くして");
    await user.click(screen.getByRole("button", { name: /差分を生成/ }));
    expect(api.editStream).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRoot: "/a" }),
      expect.any(Object),
      expect.any(Object)
    );
    await user.click(await screen.findByRole("button", { name: /const x = 1/ }));
    expect(api.editCandidate).toHaveBeenCalledWith(
      candidate,
      descriptor,
      "赤くして",
      undefined,
      expect.any(AbortSignal),
      "/a"
    );
    await user.click(await screen.findByRole("button", { name: "却下" }));
    expect(api.rejectEdit).toHaveBeenCalledWith("p1", "/a");

    // applyEdit + undoEdit + redoEdit
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "青くして");
    await user.click(screen.getByRole("button", { name: /差分を生成/ }));
    await user.click(await screen.findByRole("button", { name: "承認して適用" }));
    expect(api.applyEdit).toHaveBeenCalledWith("p1", "/a");

    await user.click(await screen.findByRole("button", { name: /undo/ }));
    expect(api.undoEdit).toHaveBeenCalledWith("/a");

    await user.click(await screen.findByRole("button", { name: /redo/ }));
    expect(api.redoEdit).toHaveBeenCalledWith("/a");
  });

  it("shows an error instead of reporting rejection when api.rejectEdit rejects with 409", async () => {
    const conflictMsg =
      "開いているプロジェクトが切り替わっています。画面を更新してからやり直してください。";
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValueOnce(proposal);
    vi.mocked(api.rejectEdit).mockRejectedValueOnce(new Error(conflictMsg));

    render(<Chat selected={descriptor} hasKey={true} root="/a" />);
    await user.type(screen.getByRole("textbox", { name: "編集指示" }), "赤くして");
    await user.click(screen.getByRole("button", { name: /差分を生成/ }));
    await user.click(await screen.findByRole("button", { name: "却下" }));

    expect(await screen.findByText(`✗ ${conflictMsg}`)).not.toBeNull();
    expect(screen.queryByText("提案を却下しました")).toBeNull();
    expect(screen.getByRole("button", { name: "却下" })).not.toBeNull();
  });
});
