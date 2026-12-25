// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../lib/api";
import type { GitDiff, ProjectInfo } from "../lib/types";
import { GitPanel } from "./GitPanel";

vi.mock("../lib/api", () => ({
  api: {
    gitStatus: vi.fn(),
    gitDiff: vi.fn(),
    gitDiscard: vi.fn(),
    gitResyncBefore: vi.fn(),
    gitCommit: vi.fn(),
  },
  getErrorMessage: (e: Error) => e.message,
}));

const info: ProjectInfo = {
  root: "/demo",
  name: "demo",
  framework: "vite",
  runCommand: "npm run dev",
  running: true,
  beforeProxyPort: 5174,
  afterProxyPort: 5175,
  targetPortBefore: 5173,
  targetPortAfter: 5176,
  gitMode: "worktree",
};
const entries = [
  { path: "a.txt", code: " M", protected: false },
  { path: "b.txt", code: "??", protected: false },
  { path: ".env", code: " M", protected: true },
];
const status = { entries, changes: [], head: "new", beforeHead: "old" };
const diff: GitDiff = {
  ok: true,
  file: "a.txt",
  kind: "modified",
  binary: false,
  tooLarge: false,
  truncated: false,
  diff: "-old\n+new\n",
};
const result = {
  ok: true,
  resynced: true,
  changed: true,
  head: "new",
  previousHead: "old",
  mode: "worktree",
  info,
} as const;
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const find = (name: string | RegExp) => screen.findByRole("button", { name });
const discard = "a.txt の変更を破棄";
const sync = "編集前(HEAD)を最新化";
const select = /^M a.txt$/;
const confirm = () =>
  fireEvent.click(within(screen.getByRole("alertdialog")).getByText("破棄する"));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.gitStatus).mockResolvedValue(status);
  vi.mocked(api.gitDiff).mockResolvedValue(diff);
  vi.mocked(api.gitCommit).mockResolvedValue({ ok: true });
  vi.mocked(api.gitDiscard).mockResolvedValue({ ok: true, file: "a.txt", action: "restored" });
  vi.mocked(api.gitResyncBefore).mockResolvedValue(result);
});
afterEach(cleanup);

it("AC-3A-47 gitpanel_renders_all_entries_as_buttons_and_loads_diff_on_click", async () => {
  const files = Array.from({ length: 10 }, (_, i) => ({ ...entries[0], path: i + ".txt" }));
  vi.mocked(api.gitStatus).mockResolvedValue({ ...status, entries: files });
  render(<GitPanel info={info} />);
  expect(await screen.findAllByRole("button", { name: /^M / })).toHaveLength(10);
  fireEvent.click(button("M 9.txt"));
  expect(api.gitDiff).toHaveBeenCalledWith("9.txt", info.root);
  expect(await screen.findByText("+new")).toBeTruthy();
  expect(screen.getByText("-old")).toBeTruthy();
  expect(screen.queryByText("承認して適用")).toBeNull();
});

it("AC-3A-48 gitpanel_shows_binary_too_large_truncated_and_empty_diff_states", async () => {
  render(<GitPanel info={info} />);
  for (const [flags, pattern] of [
    [{ binary: true }, /バイナリ/],
    [{ tooLarge: true }, /大きすぎ/],
    [{ truncated: true, diff: "+line" }, /省略/],
    [{}, /内容の差分はありません/],
  ] as const) {
    vi.mocked(api.gitDiff).mockResolvedValueOnce({ ...diff, diff: "", ...flags });
    fireEvent.click(await find(select));
    expect(await screen.findByText(pattern)).toBeTruthy();
  }
});

it("AC-3A-49 gitpanel_disables_diff_and_discard_for_protected_entries", async () => {
  render(<GitPanel info={info} />);
  for (const btn of await screen.findAllByRole("button", { name: /\.env/ })) {
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(btn.title).toContain("保護");
    fireEvent.click(btn);
  }
  expect(api.gitDiff).not.toHaveBeenCalled();
  expect(api.gitDiscard).not.toHaveBeenCalled();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("AC-3A-50 gitpanel_ignores_stale_diff_after_reselect_or_project_switch", async () => {
  const { rerender } = render(<GitPanel info={info} />);
  for (const switchRoot of [false, true]) {
    let resolve!: (data: GitDiff) => void;
    vi.mocked(api.gitDiff).mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      })
    );
    fireEvent.click(await find(select));
    expect(screen.getByText(/読み込み中/)).toBeTruthy();
    if (switchRoot) rerender(<GitPanel info={{ ...info, root: "/other" }} />);
    else fireEvent.click(button("?? b.txt"));
    await act(async () => resolve({ ...diff, diff: "+stale" }));
    expect(screen.queryByText("+stale")).toBeNull();
    expect(Boolean(screen.queryByText("+new"))).toBe(!switchRoot);
  }
});

it("AC-3A-51 gitpanel_discard_requires_confirmation_then_sends_confirm_and_expected_root", async () => {
  render(<GitPanel info={info} />);
  fireEvent.click(await find("b.txt の変更を破棄"));
  const dialog = screen.getByRole("alertdialog");
  expect(dialog.textContent).toContain("b.txt");
  expect(dialog.textContent).toContain("ファイルを削除します。元に戻せません");
  expect(api.gitDiscard).not.toHaveBeenCalled();
  confirm();
  await screen.findByRole("status");
  expect(api.gitDiscard).toHaveBeenCalledExactlyOnceWith("b.txt", info.root);
});

it("AC-3A-52 gitpanel_cancel_or_escape_closes_confirmation_and_restores_focus", async () => {
  const user = userEvent.setup();
  render(<GitPanel info={info} />);
  const origin = await find(discard);
  for (const escape of [true, false]) {
    await user.click(origin);
    expect(document.activeElement).toBe(button("キャンセル"));
    expect(screen.getByRole("alertdialog").textContent).toContain("HEAD");
    if (escape) await user.keyboard("{Escape}");
    else await user.click(button("キャンセル"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(origin);
  }
  expect(api.gitDiscard).not.toHaveBeenCalled();
});

it("AC-3A-53 gitpanel_after_discard_refreshes_status_clears_diff_and_dispatches_applied", async () => {
  const applied = vi.fn();
  window.addEventListener("uim:applied", applied);
  try {
    render(<GitPanel info={info} />);
    fireEvent.click(await find(select));
    await screen.findByText("+new");
    fireEvent.click(button(discard));
    confirm();
    await screen.findByRole("status");
    expect(screen.queryByText("+new")).toBeNull();
    expect(api.gitStatus).toHaveBeenCalledTimes(2);
    expect(applied).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener("uim:applied", applied);
  }
});

it("AC-3A-54 gitpanel_shows_discard_and_diff_errors_with_role_alert_and_keeps_list", async () => {
  vi.mocked(api.gitDiff).mockRejectedValueOnce(new Error("保護対象です"));
  vi.mocked(api.gitDiscard).mockRejectedValueOnce(new Error("切替中です"));
  render(<GitPanel info={info} />);
  fireEvent.click(await find(select));
  expect((await screen.findByRole("alert")).textContent).toBe("保護対象です");
  fireEvent.click(button(discard));
  confirm();
  expect((await screen.findByRole("alert")).textContent).toBe("切替中です");
  expect(button(discard)).toHaveProperty("disabled", false);
});

it("AC-3A-55 gitpanel_shows_resync_button_only_in_worktree_mode_when_before_is_stale", async () => {
  vi.mocked(api.gitStatus).mockResolvedValueOnce({ ...status, beforeHead: status.head });
  const { rerender } = render(<GitPanel info={info} />);
  await find(select);
  expect(screen.queryByText(sync)).toBeNull();
  fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "test" } });
  vi.mocked(api.gitStatus).mockResolvedValueOnce({ ...status, beforeHead: status.head });
  fireEvent.click(button("Commit"));
  expect(await find(sync)).toBeTruthy();
  for (const gitMode of ["snapshot", "none"] as const) {
    await act(async () => rerender(<GitPanel info={{ ...info, gitMode }} />));
    expect(screen.queryByText(sync)).toBeNull();
  }
});

it("AC-3A-56 gitpanel_resync_calls_api_with_expected_root_and_notifies_parent_once", async () => {
  const notify = vi.fn();
  vi.mocked(api.gitResyncBefore).mockResolvedValueOnce({
    ok: true,
    resynced: false,
    mode: "snapshot",
    reason: "unsupported-mode",
    info,
  });
  render(<GitPanel info={info} onBeforeResynced={notify} />);
  fireEvent.click(await find(sync));
  await screen.findByText(/再起動してください/);
  expect(notify).not.toHaveBeenCalled();
  fireEvent.click(button(sync));
  await waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith(info));
  expect(api.gitResyncBefore).toHaveBeenCalledWith(info.root);
  expect(screen.queryByText(sync)).toBeNull();
});

it("AC-3A-57 gitpanel_disables_all_actions_while_busy_or_operation_in_flight", async () => {
  const disabled = () =>
    screen.getAllByRole("button").forEach((b) => expect(b).toHaveProperty("disabled", true));
  const { rerender } = render(<GitPanel info={info} projectBusy />);
  await find(select);
  disabled();
  rerender(<GitPanel info={info} />);
  fireEvent.click(button(discard));
  confirm();
  disabled();
  await screen.findByRole("status");
  fireEvent.click(button(sync));
  disabled();
  await screen.findByText("編集前を最新化しました");
});

it("hides resync before Before starts, even after a commit", async () => {
  vi.mocked(api.gitStatus).mockResolvedValue({ ...status, beforeHead: null });
  render(<GitPanel info={info} />);
  await find(select);
  expect(screen.queryByText(sync)).toBeNull();
  fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "test" } });
  fireEvent.click(button("Commit"));
  await screen.findByText("コミットしました");
  expect(screen.queryByText(sync)).toBeNull();
});

it("handles Escape outside the confirmation and returns focus to its trigger", async () => {
  render(<GitPanel info={info} />);
  const trigger = await find(discard);
  fireEvent.click(trigger);
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(api.gitDiscard).not.toHaveBeenCalled();
});

it("focuses the Git heading after discard removes the trigger", async () => {
  render(<GitPanel info={info} />);
  fireEvent.click(await find(discard));
  vi.mocked(api.gitStatus).mockResolvedValue({ ...status, entries: [] });
  confirm();
  await screen.findByText("変更なし");
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Git" })));
});
