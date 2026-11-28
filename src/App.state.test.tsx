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
  ProjectBar: ({ info, setBusy }: any) => (
    <section>
      <div>bar-root:{info?.root ?? "none"}</div>
      <button onClick={() => setBusy(true)}>set-busy</button>
      <button onClick={() => setBusy(false)}>unset-busy</button>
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
  GitPanel: ({ info }: any) => <div>git-root:{info?.root ?? "none"}</div>,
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
    expect(screen.getByText("git-root:/a")).not.toBeNull();
    expect(screen.getByText(/project-busy:true/)).not.toBeNull();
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
});
