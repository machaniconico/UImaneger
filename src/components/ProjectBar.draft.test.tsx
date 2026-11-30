// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectBar } from "./ProjectBar";

vi.mock("../lib/api", () => ({
  api: { open: vi.fn(), clone: vi.fn(), stop: vi.fn(), status: vi.fn() },
  getErrorMessage: (e: unknown) => String(e),
}));

const props = {
  info: null,
  hasKey: true,
  busy: false,
  setBusy: vi.fn(),
  onInfo: vi.fn(),
  onError: vi.fn(),
  onWarning: vi.fn(),
  selectMode: false,
  setSelectMode: vi.fn(),
};

describe("ProjectBar draft", () => {
  beforeEach(() => sessionStorage.clear());
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("does not write path, authenticated clone URL, or run command to sessionStorage", async () => {
    const user = userEvent.setup();
    const first = render(<ProjectBar {...props} />);
    const pathInput = screen.getByLabelText("ローカルパスまたはGitリポジトリURL");
    await user.type(pathInput, "/work/secret-app");
    expect(sessionStorage.length).toBe(0);

    await user.clear(pathInput);
    await user.type(pathInput, "https://user:token@example.com/org/repo.git");
    await user.click(screen.getByText("起動設定"));
    await user.type(screen.getByLabelText("起動コマンド"), "API_KEY=secret npm run dev");
    expect(sessionStorage.length).toBe(0);

    first.unmount();
    render(<ProjectBar {...props} />);
    expect((screen.getByLabelText("ローカルパスまたはGitリポジトリURL") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("起動コマンド") as HTMLInputElement).value).toBe("");
  });
});
