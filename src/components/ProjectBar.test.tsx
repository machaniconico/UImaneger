// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectBar } from "./ProjectBar";
import { api } from "../lib/api";
import type { ProjectInfo } from "../lib/types";
import { loadRecentProjects, saveRecentProject } from "../lib/recent-projects";

vi.mock("../lib/api", () => ({
  api: { open: vi.fn(), clone: vi.fn(), stop: vi.fn(), status: vi.fn(), subApps: vi.fn() },
  getErrorMessage: (error: unknown) =>
    error instanceof Error && error.message ? error.message : String(error),
}));

const runningInfo: ProjectInfo = {
  root: "/demo",
  name: "demo",
  framework: "vite",
  runCommand: "npm run dev",
  running: true,
  beforeProxyPort: 5174,
  afterProxyPort: 5175,
  targetPortBefore: 5173,
  targetPortAfter: 5173,
  gitMode: "worktree",
};

const stoppedInfo: ProjectInfo = {
  ...runningInfo,
  root: "/failed-target",
  name: "failed-target",
  running: false,
  beforeProxyPort: null,
  afterProxyPort: null,
};

function setup(overrides: Record<string, unknown> = {}) {
  const props = {
    info: runningInfo,
    hasKey: true,
    busy: false,
    setBusy: vi.fn(),
    onInfo: vi.fn(),
    onError: vi.fn(),
    onWarning: vi.fn(),
    selectMode: false,
    setSelectMode: vi.fn(),
    ...overrides,
  };
  render(<ProjectBar {...(props as any)} />);
  return props;
}

describe("ProjectBar.stop()", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("パス入力にアクセシブル名を持つ", () => {
    setup();

    expect(
      screen.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" })
    ).not.toBeNull();
  });

  it("要素選択トグルの押下状態を aria-pressed で伝える", () => {
    setup();

    expect(
      screen.getByRole("button", { name: "要素を選択" }).getAttribute("aria-pressed")
    ).toBe("false");

    cleanup();
    setup({ selectMode: true });

    expect(
      screen.getByRole("button", { name: "選択中…" }).getAttribute("aria-pressed")
    ).toBe("true");
  });

  it("busy 中は停止ボタンと選択トグルが無効化され、停止 API を呼ばない", async () => {
    const user = userEvent.setup();
    const props = setup({ busy: true });

    const selectButton = screen.getByRole("button", { name: "要素を選択" });
    const stopButton = screen.getByRole("button", { name: "停止" });

    expect(selectButton).toHaveProperty("disabled", true);
    expect(stopButton).toHaveProperty("disabled", true);

    await user.click(selectButton);
    await user.click(stopButton);

    expect(props.setSelectMode).not.toHaveBeenCalled();
    expect(api.stop).not.toHaveBeenCalled();
    expect(props.setBusy).not.toHaveBeenCalled();
    expect(props.onError).not.toHaveBeenCalled();
  });

  it("停止成功時: onInfo が呼ばれ onError がクリアされ busy が解除される", async () => {
    const user = userEvent.setup();
    vi.mocked(api.stop).mockResolvedValue({ info: null });
    const props = setup();

    await user.click(screen.getByRole("button", { name: "停止" }));

    expect(api.stop).toHaveBeenCalled();
    await waitFor(() => expect(props.onInfo).toHaveBeenCalledWith(null));
    expect(props.onError).toHaveBeenCalledWith(""); // 開始時クリア
    expect(props.setBusy).toHaveBeenCalledWith(true);
    // finally で必ず false に戻す
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(false));
  });

  // R4 で追加した catch 経路の回帰テスト
  it("停止失敗時(reject): onError にメッセージが渡り busy が解除される(UIが固まらない)", async () => {
    const user = userEvent.setup();
    vi.mocked(api.stop).mockRejectedValue(new Error("stop boom"));
    const props = setup();

    await user.click(screen.getByRole("button", { name: "停止" }));

    await waitFor(() =>
      expect(props.onError).toHaveBeenCalledWith(expect.stringContaining("stop boom"))
    );
    // finally で busy 解除(永久固まり防止)
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(false));
  });

  it("open が res.error を返したら status を再取得して onInfo に反映する", async () => {
    const user = userEvent.setup();
    vi.mocked(api.open).mockResolvedValue({ error: "起動失敗" });
    vi.mocked(api.status).mockResolvedValue({
      info: stoppedInfo,
      hasKey: true,
      logs: [],
    });
    const props = setup();

    await user.type(
      screen.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }),
      "/bad/project"
    );
    await user.click(screen.getByRole("button", { name: "開く" }));

    await waitFor(() => expect(api.status).toHaveBeenCalled());
    expect(props.onError).toHaveBeenCalledWith("起動失敗");
    expect(props.onInfo).toHaveBeenCalledWith(stoppedInfo);
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(false));
  });

  it("clone が reject したら status を再取得して onInfo に反映する", async () => {
    const user = userEvent.setup();
    vi.mocked(api.clone).mockRejectedValue(new Error("clone boom"));
    vi.mocked(api.status).mockResolvedValue({
      info: stoppedInfo,
      hasKey: true,
      logs: [],
    });
    const props = setup();

    await user.type(
      screen.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }),
      "https://github.com/example/repo.git"
    );
    await user.click(screen.getByRole("button", { name: "Clone & 起動" }));

    await waitFor(() => expect(api.status).toHaveBeenCalled());
    expect(props.onError).toHaveBeenCalledWith(
      expect.stringContaining("clone boom")
    );
    expect(props.onInfo).toHaveBeenCalledWith(stoppedInfo);
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(false));
  });

  it("IME 合成中の Enter では open/clone せず、通常 Enter では open する", async () => {
    vi.mocked(api.open).mockResolvedValue({ info: runningInfo });
    const props = setup({ info: null });
    const input = screen.getByRole("textbox", {
      name: "ローカルパスまたはGitリポジトリURL",
    });

    fireEvent.change(input, { target: { value: "/demo/project" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(api.open).not.toHaveBeenCalled();
    expect(props.setBusy).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(api.open).toHaveBeenCalledWith("/demo/project", undefined)
    );
    expect(props.onInfo).toHaveBeenCalledWith(runningInfo);
    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(false));
  });

  it("passes an optional run command through the normal UI flow", async () => {
    const user = userEvent.setup();
    vi.mocked(api.open).mockResolvedValue({ info: runningInfo });
    setup({ info: null });

    await user.type(
      screen.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }),
      "/demo/custom"
    );
    await user.type(
      screen.getByRole("textbox", { name: "起動コマンド" }),
      "cargo run"
    );
    await user.click(screen.getByRole("button", { name: "開く" }));

    await waitFor(() =>
      expect(api.open).toHaveBeenCalledWith("/demo/custom", "cargo run")
    );
  });

  it.each([
    "ssh://git@github.com/example/repo.git",
    "git://github.com/example/repo.git",
  ])("routes %s through the clone API", async (repo) => {
    const user = userEvent.setup();
    vi.mocked(api.clone).mockResolvedValue({ info: runningInfo });
    setup({ info: null });

    await user.type(
      screen.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }),
      repo
    );
    await user.click(screen.getByRole("button", { name: "Clone & 起動" }));

    await waitFor(() => expect(api.clone).toHaveBeenCalledWith(repo, undefined));
    expect(api.open).not.toHaveBeenCalled();
  });

  it("shows a dependency-install warning while retaining the opened project", async () => {
    const user = userEvent.setup();
    vi.mocked(api.clone).mockResolvedValue({
      info: runningInfo,
      warning: "依存関係のインストールに失敗しました",
    });
    const props = setup({ info: null });

    await user.type(
      screen.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }),
      "https://github.com/example/repo.git"
    );
    await user.click(screen.getByRole("button", { name: "Clone & 起動" }));

    await waitFor(() => expect(props.onInfo).toHaveBeenCalledWith(runningInfo));
    expect(props.onWarning).toHaveBeenLastCalledWith(
      "依存関係のインストールに失敗しました"
    );
    expect(props.onError).not.toHaveBeenCalledWith(
      "依存関係のインストールに失敗しました"
    );
  });

  it("HTTP エラー時はサーバーの JP error を HTTP prefix なしで表示する", async () => {
    const originalFetch = globalThis.fetch;
    const { api: realApi } = await vi.importActual<typeof import("../lib/api")>(
      "../lib/api"
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "指定されたパスを開けませんでした" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      )
    );

    let message = "";
    try {
      await realApi.status();
    } catch (e: any) {
      message = String(e?.message || e);
    }

    expect(message).toBe("指定されたパスを開けませんでした");
    expect(message).not.toContain("HTTP 400:");
    if (originalFetch) vi.stubGlobal("fetch", originalFetch);
  });

  it("停止中(他操作の busy)に「起動中…」を出さず、開く操作中だけ出す", async () => {
    setup({ busy: true });
    expect(screen.queryByText("起動中…")).toBeNull();
    expect(screen.getByRole("button", { name: "開く" })).not.toBeNull();
  });
});

describe("ProjectBar の最近のプロジェクトとサブアプリ", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(api.subApps).mockResolvedValue({ root: "/demo", apps: [] });
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  const pathInput = () =>
    screen.getByRole("textbox", { name: "ローカルパスまたはGitリポジトリURL" }) as HTMLInputElement;
  const commandInput = () => screen.getByLabelText("起動コマンド", { selector: "input" }) as HTMLInputElement;
  const recentList = () => screen.queryByRole("list", { name: "最近のプロジェクト" });

  function seed(...paths: string[]) {
    for (const path of paths) {
      saveRecentProject({ path, framework: "Vite", runCommand: `run ${path}` });
    }
  }

  it("起動に成功したらローカルパスとユーザ指定のコマンドを履歴に保存する", async () => {
    const user = userEvent.setup();
    vi.mocked(api.clone).mockResolvedValue({ info: { ...runningInfo, root: "/ws/repo" } });
    setup({ info: null });

    await user.type(pathInput(), "https://token@example.com/repo.git{Enter}");

    await waitFor(() => expect(loadRecentProjects()).toHaveLength(1));
    // URL(認証情報)は残さない。自動検出で開いた場合のコマンドは空
    expect(loadRecentProjects()[0]).toMatchObject({
      path: "/ws/repo",
      framework: "vite",
      runCommand: "",
    });
  });

  it("起動に失敗したら履歴に保存しない", async () => {
    const user = userEvent.setup();
    vi.mocked(api.open).mockResolvedValue({ error: "失敗" });
    vi.mocked(api.status).mockResolvedValue({ info: null } as any);
    const props = setup({ info: null });

    await user.type(pathInput(), "/broken{Enter}");

    await waitFor(() => expect(props.setBusy).toHaveBeenLastCalledWith(false));
    expect(loadRecentProjects()).toEqual([]);
  });

  it("入力欄のフォーカスで一覧を表示し、Esc で閉じる", async () => {
    const user = userEvent.setup();
    seed("/a");
    setup({ info: null });
    expect(recentList()).toBeNull();

    await user.click(pathInput());
    expect(recentList()).not.toBeNull();

    await user.keyboard("{Escape}");
    expect(recentList()).toBeNull();
    expect(document.activeElement).toBe(pathInput());
  });

  it("トグルボタンで開閉し、状態を aria-expanded で伝える", async () => {
    const user = userEvent.setup();
    seed("/a");
    setup({ info: null });
    const toggle = screen.getByRole("button", { name: /最近のプロジェクト/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await user.click(toggle);
    expect(recentList()).toBeNull();
  });

  it("履歴のクリックでパスと起動コマンドを復元して開く", async () => {
    const user = userEvent.setup();
    seed("/a", "/b");
    vi.mocked(api.open).mockResolvedValue({ info: { ...runningInfo, root: "/a" } });
    setup({ info: null });

    await user.click(pathInput());
    await user.click(screen.getByRole("button", { name: "履歴から開く: /a" }));

    expect(api.open).toHaveBeenCalledWith("/a", "run /a");
    expect(pathInput().value).toBe("/a");
    expect(commandInput().value).toBe("run /a");
    expect(recentList()).toBeNull();
    await waitFor(() => expect(loadRecentProjects()[0].path).toBe("/a"));
  });

  it("履歴の末尾スペースを含むパスが trim されずに api.open に渡される", async () => {
    const user = userEvent.setup();
    // saveRecentProject は path を trim し得るので、保存済み履歴を直接仕込む
    localStorage.setItem(
      "uim:recent-projects",
      JSON.stringify([
        {
          path: "/work/apps/demo ",
          framework: "Vite",
          runCommand: "run demo",
          lastOpenedAt: new Date().toISOString(),
        },
      ])
    );
    vi.mocked(api.open).mockResolvedValue({ info: { ...runningInfo, root: "/work/apps/demo " } });
    setup({ info: null });

    await user.click(pathInput());
    await user.click(screen.getByRole("button", { name: /履歴から開く: \/work\/apps\/demo/ }));

    expect(api.open).toHaveBeenCalledWith("/work/apps/demo ", "run demo");
  });

  describe("選択した末尾スペース付きパスの再実行", () => {
    const spacedPath = "/repo/apps/web ";
    function seedSpaced() {
      localStorage.setItem(
        "uim:recent-projects",
        JSON.stringify([
          { path: spacedPath, framework: "Vite", runCommand: "", lastOpenedAt: new Date().toISOString() },
        ])
      );
      vi.mocked(api.open).mockResolvedValue({ info: { ...runningInfo, root: spacedPath } });
    }
    async function pickSpaced(user: ReturnType<typeof userEvent.setup>) {
      setup({ info: null });
      await user.click(pathInput());
      await user.click(screen.getByRole("button", { name: /履歴から開く: \/repo\/apps\/web/ }));
      await waitFor(() => expect(api.open).toHaveBeenCalledTimes(1));
    }

    it("選択後に入力を変えず「開く」を再押下しても末尾スペースが保持される", async () => {
      const user = userEvent.setup();
      seedSpaced();
      await pickSpaced(user);

      await user.click(screen.getByRole("button", { name: "開く" }));

      await waitFor(() => expect(api.open).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.open).mock.calls[1][0]).toBe(spacedPath);
    });

    it("選択後に入力を変えず Enter を再押下しても末尾スペースが保持される", async () => {
      const user = userEvent.setup();
      seedSpaced();
      await pickSpaced(user);

      await user.click(pathInput());
      await user.keyboard("{Enter}");

      await waitFor(() => expect(api.open).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.open).mock.calls[1][0]).toBe(spacedPath);
    });

    it("選択後に 1 文字編集したら trim される", async () => {
      const user = userEvent.setup();
      seedSpaced();
      await pickSpaced(user);

      await user.click(pathInput());
      await user.keyboard("{End}x{Backspace}{Enter}");

      await waitFor(() => expect(api.open).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.open).mock.calls[1][0]).toBe("/repo/apps/web");
    });
  });

  it("手入力のパスは前後の空白を trim して api.open に渡す", async () => {
    const user = userEvent.setup();
    vi.mocked(api.open).mockResolvedValue({ info: { ...runningInfo, root: "/x" } });
    setup({ info: null });

    await user.type(pathInput(), "  /x  {Enter}");

    expect(api.open).toHaveBeenCalledWith("/x", undefined);
  });

  it("空白だけの手入力では api.open を呼ばない", async () => {
    const user = userEvent.setup();
    setup({ info: null });

    await user.type(pathInput(), "   {Enter}");

    expect(api.open).not.toHaveBeenCalled();
  });

  it("個別の削除ボタンはその 1 件だけを消し、開かない", async () => {
    const user = userEvent.setup();
    seed("/a", "/b");
    setup({ info: null });

    await user.click(pathInput());
    await user.click(screen.getByRole("button", { name: "履歴から削除: /a" }));

    expect(loadRecentProjects().map((p) => p.path)).toEqual(["/b"]);
    expect(screen.queryByRole("button", { name: "履歴から開く: /a" })).toBeNull();
    expect(recentList()).not.toBeNull();
    expect(api.open).not.toHaveBeenCalled();
  });

  const apps = [
    { name: "web", relPath: "apps/web", path: "/mono/apps/web", framework: "Vite" },
    { name: "docs", relPath: "apps/docs", path: "/mono/apps/docs", framework: "Astro" },
  ];

  it("monorepo ルートの起動に失敗しても候補を出し、ワンクリックで開ける", async () => {
    const user = userEvent.setup();
    vi.mocked(api.open).mockResolvedValueOnce({ error: "起動方法を自動検出できませんでした" });
    vi.mocked(api.status).mockResolvedValue({ info: null } as any);
    vi.mocked(api.subApps).mockResolvedValue({ root: "/mono", apps });
    setup({ info: null });

    await user.type(pathInput(), "/mono{Enter}");
    const button = await screen.findByRole("button", {
      name: "サブアプリを開く: apps/web (Vite)",
    });
    expect(api.subApps).toHaveBeenCalledWith("/mono");

    vi.mocked(api.open).mockResolvedValue({
      info: { ...runningInfo, root: "/mono/apps/web" },
    });
    await user.click(button);
    expect(api.open).toHaveBeenLastCalledWith("/mono/apps/web", undefined);
  });

  it("末尾スペースを含むサブアプリ候補パスが trim されずに api.open に渡される", async () => {
    const user = userEvent.setup();
    const spaced = [{ name: "demo", relPath: "apps/demo", path: "/work/apps/demo ", framework: "Vite" }];
    vi.mocked(api.open).mockResolvedValueOnce({ error: "起動方法を自動検出できませんでした" });
    vi.mocked(api.status).mockResolvedValue({ info: null } as any);
    vi.mocked(api.subApps).mockResolvedValue({ root: "/work", apps: spaced });
    setup({ info: null });

    await user.type(pathInput(), "/work{Enter}");
    const button = await screen.findByRole("button", { name: "サブアプリを開く: apps/demo (Vite)" });
    vi.mocked(api.open).mockResolvedValue({ info: { ...runningInfo, root: "/work/apps/demo " } });
    await user.click(button);

    expect(api.open).toHaveBeenLastCalledWith("/work/apps/demo ", undefined);
  });

  it("末尾スペースを含む候補を選択後、入力を変えずに「開く」を再押下しても末尾スペースが保持されたまま api.open に渡される", async () => {
    const user = userEvent.setup();
    const spaced = [{ name: "demo", relPath: "apps/demo", path: "/work/apps/demo ", framework: "Vite" }];
    vi.mocked(api.open).mockResolvedValueOnce({ error: "起動方法を自動検出できませんでした" });
    vi.mocked(api.status).mockResolvedValue({ info: null } as any);
    vi.mocked(api.subApps).mockResolvedValue({ root: "/work", apps: spaced });
    setup({ info: null });

    await user.type(pathInput(), "/work{Enter}");
    const candidate = await screen.findByRole("button", { name: "サブアプリを開く: apps/demo (Vite)" });
    // 候補から開いても起動に失敗し、入力欄に生パスが残った状態で再実行する
    vi.mocked(api.open).mockResolvedValue({ error: "起動に失敗しました" });
    await user.click(candidate);
    await waitFor(() => expect(api.open).toHaveBeenCalledTimes(2));
    expect(pathInput().value).toBe("/work/apps/demo ");

    await user.click(screen.getByRole("button", { name: "開く" }));

    await waitFor(() => expect(api.open).toHaveBeenCalledTimes(3));
    expect(vi.mocked(api.open).mock.calls[2][0]).toBe("/work/apps/demo ");
  });

  it("開いているサブアプリを示し、別のサブアプリへの切替候補を保つ", async () => {
    vi.mocked(api.subApps).mockResolvedValue({ root: "/mono", apps });
    const props = {
      hasKey: true,
      busy: false,
      setBusy: vi.fn(),
      onInfo: vi.fn(),
      onError: vi.fn(),
      onWarning: vi.fn(),
      selectMode: false,
      setSelectMode: vi.fn(),
    };
    const { rerender } = render(
      <ProjectBar {...props} info={{ ...runningInfo, root: "/mono" }} />
    );
    await screen.findByRole("region", { name: "サブアプリ候補" });

    rerender(<ProjectBar {...props} info={{ ...runningInfo, root: "/mono/apps/docs" }} />);

    expect(
      screen
        .getByRole("button", { name: "サブアプリを開く: apps/docs (Astro)" })
        .getAttribute("aria-current")
    ).toBe("true");
    expect(api.subApps).toHaveBeenCalledTimes(1);
  });

  it("候補が無いプロジェクトでは欄を出さない", async () => {
    setup();
    await waitFor(() => expect(api.subApps).toHaveBeenCalledWith("/demo"));
    expect(screen.queryByRole("region", { name: "サブアプリ候補" })).toBeNull();
  });

  it("clone 後の起動に失敗しても clone 先の候補を出し、ワンクリックで開ける", async () => {
    const user = userEvent.setup();
    vi.mocked(api.clone).mockResolvedValue({
      error: "起動方法を自動検出できませんでした",
      cloneRoot: "/mono",
    });
    vi.mocked(api.status).mockResolvedValue({ info: null } as any);
    vi.mocked(api.subApps).mockResolvedValue({ root: "/mono", apps });
    setup({ info: null });

    await user.type(pathInput(), "https://example.test/mono.git{Enter}");
    const button = await screen.findByRole("button", {
      name: "サブアプリを開く: apps/web (Vite)",
    });
    expect(api.subApps).toHaveBeenCalledWith("/mono");

    vi.mocked(api.open).mockResolvedValue({
      info: { ...runningInfo, root: "/mono/apps/web" },
    });
    await user.click(button);
    expect(api.open).toHaveBeenLastCalledWith("/mono/apps/web", undefined);
  });
});
