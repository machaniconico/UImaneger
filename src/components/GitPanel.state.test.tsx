// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GitPanel } from "./GitPanel";
import { api } from "../lib/api";
import type { ProjectInfo } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: { gitStatus: vi.fn(), gitCommit: vi.fn() },
  getErrorMessage: (error: unknown) =>
    error instanceof Error && error.message ? error.message : String(error),
}));

const infoA: ProjectInfo = {
  root: "/a",
  name: "a",
  framework: "vite",
  runCommand: "npm run dev",
  running: true,
  beforeProxyPort: 5174,
  afterProxyPort: 5175,
  targetPortBefore: 5173,
  targetPortAfter: 5173,
  gitMode: "worktree",
};
const infoB = { ...infoA, root: "/b", name: "b" };

describe("GitPanel project switch during commit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.gitStatus).mockResolvedValue({ changes: [" M src/x.ts"] });
  });
  afterEach(cleanup);

  it("drops the result of a commit started in the previous project", async () => {
    let resolveCommit!: (v: { ok: boolean }) => void;
    vi.mocked(api.gitCommit).mockReturnValue(
      new Promise((r) => {
        resolveCommit = r;
      })
    );
    const user = userEvent.setup();
    const { rerender } = render(<GitPanel info={infoA} />);
    const box = () => screen.getByLabelText("Commit message") as HTMLInputElement;
    await waitFor(() => expect(box().disabled).toBe(false));
    await user.type(box(), "msg A");
    await user.click(screen.getByRole("button", { name: "Commit" }));
    expect(screen.getByRole("button", { name: "コミット中…" })).not.toBeNull();

    rerender(<GitPanel info={infoB} />);
    // 切替で入力とコミット中表示は初期化される
    await waitFor(() => expect(box().disabled).toBe(false));
    expect(box().value).toBe("");
    expect(screen.queryByRole("button", { name: "コミット中…" })).toBeNull();
    await user.type(box(), "msg B");

    await act(async () => {
      resolveCommit({ ok: true });
    });
    expect(box().value).toBe("msg B");
    expect(screen.queryByText("コミットしました")).toBeNull();
  });

  it("drops a failed commit error from the previous project as well", async () => {
    let rejectCommit!: (e: Error) => void;
    vi.mocked(api.gitCommit).mockReturnValue(
      new Promise((_, rej) => {
        rejectCommit = rej;
      })
    );
    const user = userEvent.setup();
    const { rerender } = render(<GitPanel info={infoA} />);
    await waitFor(() => expect((screen.getByLabelText("Commit message") as HTMLInputElement).disabled).toBe(false));
    await user.type(screen.getByLabelText("Commit message"), "x");
    await user.click(screen.getByRole("button", { name: "Commit" }));
    rerender(<GitPanel info={infoB} />);
    await act(async () => {
      rejectCommit(new Error("A のエラー"));
    });
    expect(screen.queryByText("A のエラー")).toBeNull();
  });

  it("disables commit input, commit button, and refresh button while projectBusy is true", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<GitPanel info={infoA} projectBusy={false} />);
    const input = () => screen.getByLabelText("Commit message") as HTMLInputElement;
    const commitBtn = () => screen.getByRole("button", { name: "Commit" }) as HTMLButtonElement;
    const refreshBtn = () => screen.getByRole("button", { name: "更新" }) as HTMLButtonElement;

    await waitFor(() => expect(input().disabled).toBe(false));
    await user.type(input(), "msg A");
    expect(commitBtn().disabled).toBe(false);
    expect(refreshBtn().disabled).toBe(false);

    rerender(<GitPanel info={infoA} projectBusy={true} />);
    expect(input().disabled).toBe(true);
    expect(commitBtn().disabled).toBe(true);
    expect(refreshBtn().disabled).toBe(true);
  });

  it("passes current project root as expectedRoot on commit and displays 409 conflict error", async () => {
    const conflictMsg =
      "開いているプロジェクトが切り替わっています。画面を更新してからやり直してください。";
    vi.mocked(api.gitCommit).mockRejectedValueOnce(new Error(conflictMsg));
    const user = userEvent.setup();
    render(<GitPanel info={infoA} />);

    const input = screen.getByLabelText("Commit message") as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await user.type(input, "msg A");
    await user.click(screen.getByRole("button", { name: "Commit" }));

    expect(api.gitCommit).toHaveBeenCalledWith("msg A", "/a");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(conflictMsg);
  });
});
