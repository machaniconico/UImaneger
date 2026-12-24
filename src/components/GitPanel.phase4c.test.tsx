// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { api } from "../lib/api";
import { GitPanel } from "./GitPanel";

const info = {
  root: "/proj", name: "proj", framework: "vite", runCommand: "", running: true,
  beforeProxyPort: 5174, afterProxyPort: 5175, targetPortBefore: null, targetPortAfter: null,
  gitMode: "worktree" as const,
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([
  { code: "R ", path: "src/b.ts", files: ["src/b.ts", "src/a.ts"] },
  { code: "C ", path: "src/c.ts", files: ["src/c.ts"] },
])("部分コミットでは rename の場合だけ旧パスを含める ($code)", async ({ code, path, files }) => {
  vi.spyOn(api, "gitStatus").mockResolvedValue({
    changes: [], entries: [{ code, path, origPath: "src/a.ts", protected: false }],
  });
  vi.spyOn(api, "gitCommit").mockResolvedValue({ ok: true });
  render(<GitPanel info={info} />);
  fireEvent.click(await screen.findByLabelText(path + " をコミット対象に選択"));
  fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: " edit " } });
  fireEvent.click(screen.getByText("選択した 1 件をコミット"));
  await screen.findByText("コミットしました");
  expect(api.gitCommit).toHaveBeenCalledWith("edit", "/proj", files);
  expect(screen.getByRole("link", { name: path + " を IDE で開く" })).toBeTruthy();
});

async function selectRenameWithRecreatedSource() {
  vi.spyOn(api, "gitStatus").mockResolvedValue({
    changes: [],
    entries: [
      { code: "R ", path: "b.ts", origPath: "a.ts", protected: false },
      { code: "??", path: "a.ts", protected: false },
    ],
  });
  vi.spyOn(api, "gitCommit").mockResolvedValue({ ok: true });
  render(<GitPanel info={info} />);
  fireEvent.click(await screen.findByLabelText("b.ts をコミット対象に選択"));
  fireEvent.change(screen.getByLabelText("Commit message"), { target: { value: "rename" } });
}

it("リネーム元に新規ファイルがあるとき、リネーム先だけのコミットを拒否する", async () => {
  await selectRenameWithRecreatedSource();
  fireEvent.click(screen.getByText("選択した 1 件をコミット"));
  expect(api.gitCommit).not.toHaveBeenCalled();
  expect((await screen.findByRole("alert")).textContent).toContain("a.ts も選択してください");
});

it("リネーム先とリネーム元の新規ファイルを両方選択するとコミットできる", async () => {
  await selectRenameWithRecreatedSource();
  fireEvent.click(screen.getByLabelText("a.ts をコミット対象に選択"));
  fireEvent.click(screen.getByText("選択した 2 件をコミット"));
  await screen.findByText("コミットしました");
  expect(api.gitCommit).toHaveBeenCalledWith("rename", "/proj", ["b.ts", "a.ts"]);
});
