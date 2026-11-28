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

  it("restores the path and run command after a reload (remount)", async () => {
    const user = userEvent.setup();
    const first = render(<ProjectBar {...props} />);
    await user.type(screen.getByLabelText("ローカルパスまたはGitリポジトリURL"), "/work/app");
    await user.click(screen.getByText("起動設定"));
    await user.type(screen.getByLabelText("起動コマンド"), "npm run dev");
    first.unmount();
    render(<ProjectBar {...props} />);
    expect((screen.getByLabelText("ローカルパスまたはGitリポジトリURL") as HTMLInputElement).value).toBe("/work/app");
    expect((screen.getByLabelText("起動コマンド") as HTMLInputElement).value).toBe("npm run dev");
  });

  it("still works when sessionStorage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const user = userEvent.setup();
    render(<ProjectBar {...props} />);
    await user.type(screen.getByLabelText("ローカルパスまたはGitリポジトリURL"), "/x");
    expect((screen.getByLabelText("ローカルパスまたはGitリポジトリURL") as HTMLInputElement).value).toBe("/x");
  });
});
