// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { App } from "./App";
import { api } from "./lib/api";
import type { ProjectInfo } from "./lib/types";

vi.mock("./lib/api", () => ({
  api: { status: vi.fn() },
  getErrorMessage: (error: unknown) =>
    error instanceof Error && error.message ? error.message : String(error),
}));

let chatMounts = 0;
vi.mock("./components/ProjectBar.tsx", () => ({
  ProjectBar: ({ info, setBusy, onInfo }: any) => (
    <section>
      <div>bar-root:{info?.root ?? "none"}</div>
      <button onClick={() => setBusy(true)}>set-busy</button>
      <button onClick={() => setBusy(false)}>unset-busy</button>
      <button onClick={() => onInfo({ ...infoB })}>open-b</button>
      <button onClick={() => onInfo(null)}>stop-project</button>
    </section>
  ),
}));
vi.mock("./components/BeforePreview.tsx", () => ({
  BeforePreview: ({ info }: any) => <div>before-port:{info?.beforeProxyPort ?? "none"}</div>,
}));
vi.mock("./components/AfterPreview.tsx", () => ({
  AfterPreview: ({ info }: any) => <div>after-port:{info?.afterProxyPort ?? "none"}</div>,
}));
vi.mock("./components/Chat.tsx", () => ({
  Chat: ({ projectBusy }: any) => {
    const id = useRef(0);
    useEffect(() => {
      id.current = ++chatMounts;
    }, []);
    return <div>chat-mounts:{chatMounts} project-busy:{String(Boolean(projectBusy))}</div>;
  },
}));
vi.mock("./components/GitPanel.tsx", () => ({
  GitPanel: ({ info, projectBusy }: any) => (
    <div>
      <div>git-root:{info?.root ?? "none"}</div>
      <div>git-busy:{String(Boolean(projectBusy))}</div>
    </div>
  ),
}));
vi.mock("./components/HistoryPanel.tsx", () => ({ HistoryPanel: () => null }));
vi.mock("./components/StatusPanel.tsx", () => ({
  StatusPanel: ({ status, offline }: any) => (
    <div>status-port:{status?.info?.afterProxyPort ?? "none"} offline:{String(offline)}</div>
  ),
}));

const info: ProjectInfo = {
  root: "/a",
  name: "a",
  framework: "Vite",
  runCommand: "npm run dev",
  running: true,
  beforeProxyPort: 6174,
  afterProxyPort: 6175,
  targetPortBefore: 5173,
  targetPortAfter: 5173,
  gitMode: "worktree",
};
const infoB: ProjectInfo = {
  ...info,
  root: "/b",
  name: "b",
  beforeProxyPort: 6274,
  afterProxyPort: 6275,
};
const resp = (i: ProjectInfo | null) => ({ info: i, hasKey: true, logs: [], undoDepth: 0 });

describe("App status polling is the single source of project info", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    chatMounts = 0;
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("updates preview ports when the polled status changes the port", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});
    expect(screen.getByText("after-port:6175")).not.toBeNull();

    vi.mocked(api.status).mockResolvedValue(resp({ ...info, afterProxyPort: 7000, beforeProxyPort: 7001 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText("after-port:7000")).not.toBeNull();
    expect(screen.getByText("before-port:7001")).not.toBeNull();
    expect(screen.getByText(/status-port:7000/)).not.toBeNull();
  });

  it("remounts Chat and updates GitPanel when the polled root changes", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});
    expect(screen.getByText(/chat-mounts:1 /)).not.toBeNull();

    vi.mocked(api.status).mockResolvedValue(resp({ ...info, root: "/b", name: "b" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText("git-root:/b")).not.toBeNull();
    expect(screen.getByText(/chat-mounts:2 /)).not.toBeNull();
  });

  it("does not let a stale poll overwrite info while a project is being opened", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});
    await act(async () => {
      screen.getByText("set-busy").click();
    });
    vi.mocked(api.status).mockResolvedValue(resp({ ...info, root: "/stale" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/git-root:\/a/)).not.toBeNull();
    expect(screen.getByText(/project-busy:true/)).not.toBeNull();
    expect(screen.getByText(/git-busy:true/)).not.toBeNull();
  });

  it("shows offline in the status panel when polling fails", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});
    vi.mocked(api.status).mockRejectedValue(new Error("down"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/offline:true/)).not.toBeNull();
  });

  it("recovers automatically on the next poll after a failure", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});
    vi.mocked(api.status).mockRejectedValueOnce(new Error("down"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/offline:true/)).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/offline:false/)).not.toBeNull();
  });

  it("does not stack polls while the previous status request is still pending", async () => {
    vi.mocked(api.status).mockResolvedValueOnce(resp(info));
    render(<App />);
    await act(async () => {});
    vi.mocked(api.status).mockClear();
    vi.mocked(api.status).mockReturnValue(new Promise<never>(() => {}));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12000);
    });
    expect(api.status).toHaveBeenCalledTimes(1);
  });

  it("keeps B displayed when a poll started for A resolves after switching to B and clearing busy", async () => {
    let resolvePollA!: (v: ReturnType<typeof resp>) => void;
    vi.mocked(api.status)
      .mockResolvedValueOnce(resp(info))
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolvePollA = resolve;
        })
      );
    render(<App />);
    await act(async () => {});
    expect(screen.getByText("git-root:/a")).not.toBeNull();

    // A のポーリングが開始され応答保留中
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    // B を開き終えて busy 解除
    await act(async () => {
      screen.getByText("set-busy").click();
    });
    await act(async () => {
      screen.getByText("open-b").click();
      screen.getByText("unset-busy").click();
    });
    expect(screen.getByText("git-root:/b")).not.toBeNull();

    // 保留されていた A のポーリング応答が後から返っても B のまま
    await act(async () => {
      resolvePollA(resp(info));
    });
    expect(screen.getByText("git-root:/b")).not.toBeNull();
    expect(screen.getByText("bar-root:/b")).not.toBeNull();
  });

  it("keeps B displayed when the initial status resolves with A after a later poll already applied B", async () => {
    let resolveInitialA!: (v: ReturnType<typeof resp>) => void;
    vi.mocked(api.status)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveInitialA = resolve;
        })
      )
      .mockResolvedValueOnce(resp(infoB));

    render(<App />);
    // 初回取得を 3 秒超保留 → 定期取得で B を表示
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText("git-root:/b")).not.toBeNull();

    // 初回取得の A が後から返っても B のまま
    await act(async () => {
      resolveInitialA(resp(info));
    });
    expect(screen.getByText("git-root:/b")).not.toBeNull();
    expect(screen.getByText("bar-root:/b")).not.toBeNull();
  });

  it("prunes other project instruction drafts on switch and clears all on stop", async () => {
    sessionStorage.clear();
    sessionStorage.setItem("uim:draft:instruction:/a", "draft A");
    sessionStorage.setItem("uim:draft:instruction:/stale", "stale");
    vi.mocked(api.status).mockResolvedValue(resp(info));

    render(<App />);
    await act(async () => {});
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("draft A");
    expect(sessionStorage.getItem("uim:draft:instruction:/stale")).toBeNull();

    await act(async () => {
      screen.getByText("open-b").click();
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBeNull();

    sessionStorage.setItem("uim:draft:instruction:/b", "draft B");
    await act(async () => {
      screen.getByText("stop-project").click();
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/b")).toBeNull();
    sessionStorage.clear();
  });
});
