// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { App } from "./App";
import { api } from "./lib/api";
import { instructionDraftKey, readDraft, writeDraft } from "./lib/draft";
import type { ProjectInfo } from "./lib/types";

vi.mock("./lib/api", () => ({
  api: { status: vi.fn() },
  getErrorMessage: (error: unknown) =>
    error instanceof Error && error.message ? error.message : String(error),
}));

let chatMounts = 0;
let beforeMounts = 0;
let afterMounts = 0;
let statusPanelRenders = 0;
vi.mock("./components/ProjectBar.tsx", () => ({
  ProjectBar: ({ info, setBusy, onInfo, onStopped, onError }: any) => (
    <section>
      <div>bar-root:{info?.root ?? "none"}</div>
      <button onClick={() => setBusy(true)}>set-busy</button>
      <button onClick={() => setBusy(false)}>unset-busy</button>
      <button onClick={() => onInfo({ ...infoB })}>open-b</button>
      <button onClick={() => onInfo({ ...info, running: true })}>reopen-a</button>
      <button
        onClick={() => {
          onStopped?.();
          onInfo({ ...info, running: false });
        }}
      >
        stop-keep-root
      </button>
      <button onClick={() => onInfo({ ...info, running: false })}>reconcile-stopped</button>
      <button
        onClick={() => {
          onStopped?.();
          onInfo(null);
        }}
      >
        stop-project
      </button>
      <button onClick={() => onError("起動失敗")}>emit-open-error</button>
    </section>
  ),
}));
vi.mock("./components/BeforePreview.tsx", () => ({
  BeforePreview: ({ info }: any) => {
    const id = useRef(0);
    if (id.current === 0) id.current = ++beforeMounts;
    return (
      <div>
        before-port:{info?.beforeProxyPort ?? "none"} before-mount:{id.current}
      </div>
    );
  },
}));
vi.mock("./components/AfterPreview.tsx", () => ({
  AfterPreview: ({ info }: any) => {
    const id = useRef(0);
    if (id.current === 0) id.current = ++afterMounts;
    return (
      <div>
        after-port:{info?.afterProxyPort ?? "none"} after-mount:{id.current}
      </div>
    );
  },
}));
vi.mock("./components/Chat.tsx", () => ({
  Chat: ({ projectBusy, root, clearDraftNonce = 0 }: any) => {
    const id = useRef(0);
    const key = root ? instructionDraftKey(root) : "";
    const [draft, setDraft] = useState(() => (key ? readDraft(key) : ""));
    const lastNonce = useRef(clearDraftNonce);
    useEffect(() => {
      id.current = ++chatMounts;
    }, []);
    useEffect(() => {
      if (clearDraftNonce !== lastNonce.current) {
        lastNonce.current = clearDraftNonce;
        setDraft("");
      }
    }, [clearDraftNonce]);
    useEffect(() => {
      if (key) writeDraft(key, draft);
    }, [key, draft]);
    return (
      <div>
        <div>
          chat-mounts:{chatMounts} project-busy:{String(Boolean(projectBusy))}
        </div>
        <input
          aria-label="mock-chat-draft"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      </div>
    );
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
  StatusPanel: ({ status, offline }: any) => {
    statusPanelRenders++;
    return (
      <div>status-port:{status?.info?.afterProxyPort ?? "none"} offline:{String(offline)}</div>
    );
  },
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
    beforeMounts = 0;
    afterMounts = 0;
    statusPanelRenders = 0;
    sessionStorage.clear();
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
    expect(screen.getByText(/after-port:6175/)).not.toBeNull();

    vi.mocked(api.status).mockResolvedValue(resp({ ...info, afterProxyPort: 7000, beforeProxyPort: 7001 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/after-port:7000/)).not.toBeNull();
    expect(screen.getByText(/before-port:7001/)).not.toBeNull();
    expect(screen.getByText(/status-port:7000/)).not.toBeNull();
  });

  it("remounts Chat and updates GitPanel when the polled root changes", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});
    const mountsBeforeSwitch = chatMounts;
    expect(mountsBeforeSwitch).toBeGreaterThan(0);

    vi.mocked(api.status).mockResolvedValue(resp({ ...info, root: "/b", name: "b" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText("git-root:/b")).not.toBeNull();
    expect(chatMounts).toBe(mountsBeforeSwitch + 1);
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

  it("remounts both previews when polled root changes even if preview ports stay the same", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});
    const beforeAtA = screen.getByText(/before-mount:/).textContent;
    const afterAtA = screen.getByText(/after-mount:/).textContent;

    // 同じポートのまま別タブで root だけ A -> B に切り替わったケース
    vi.mocked(api.status).mockResolvedValue(
      resp({ ...info, root: "/b", name: "b" })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/before-mount:/).textContent).not.toBe(beforeAtA);
    expect(screen.getByText(/after-mount:/).textContent).not.toBe(afterAtA);
  });

  it("clears instruction draft in both sessionStorage and Chat memory when stop returns running:false with same root", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});

    fireEvent.change(screen.getByLabelText("mock-chat-draft"), {
      target: { value: "未送信の下書き" },
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("未送信の下書き");
    const mountsBeforeStop = chatMounts;

    await act(async () => {
      screen.getByText("stop-keep-root").click();
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBeNull();
    expect((screen.getByLabelText("mock-chat-draft") as HTMLInputElement).value).toBe("");
    // Stop で Chat を再マウントしない(提案・ログを維持)
    expect(chatMounts).toBe(mountsBeforeStop);

    await act(async () => {
      screen.getByText("reopen-a").click();
    });
    expect((screen.getByLabelText("mock-chat-draft") as HTMLInputElement).value).toBe("");
  });

  it("clears startupFailed and startup error when background polling recovers, without clearing unrelated errors", async () => {
    vi.mocked(api.status).mockRejectedValue(new Error("down"));
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(screen.getByRole("alert")).not.toBeNull();
    expect(screen.getByRole("button", { name: "再試行" })).not.toBeNull();

    // 定期ポーリングが成功したら起動時エラーと再試行ボタンを消す
    vi.mocked(api.status).mockResolvedValue(resp(info));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "再試行" })).toBeNull();

    // 一方で open 失敗など無関係なエラーは定期ポーリング成功で消さない
    await act(async () => {
      screen.getByText("emit-open-error").click();
    });
    expect(screen.getByRole("alert").textContent).toContain("起動失敗");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByRole("alert").textContent).toContain("起動失敗");
  });

  it("does not let a stale initial success clear offline set by a newer failed poll", async () => {
    let resolveInitialA!: (v: ReturnType<typeof resp>) => void;
    vi.mocked(api.status)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveInitialA = resolve;
        })
      )
      .mockRejectedValueOnce(new Error("down"));

    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/offline:true/)).not.toBeNull();

    // 古い初回応答が後から成功しても offline と未読込状態のまま
    await act(async () => {
      resolveInitialA(resp(info));
    });
    expect(screen.getByText(/offline:true/)).not.toBeNull();
    expect(screen.getByText("git-root:none")).not.toBeNull();
  });

  it("preserves instruction draft and Chat state when polling reports running:false for the same root (preview crash)", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});

    fireEvent.change(screen.getByLabelText("mock-chat-draft"), {
      target: { value: "クラッシュ前の下書き" },
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("クラッシュ前の下書き");

    // 同一 root のまま dev server クラッシュ等でポーリングが running:false を返しても下書き・Chat を保持
    vi.mocked(api.status).mockResolvedValue(resp({ ...info, running: false }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("クラッシュ前の下書き");
    expect((screen.getByLabelText("mock-chat-draft") as HTMLInputElement).value).toBe("クラッシュ前の下書き");
  });

  it("keeps retrying and shows startupFailed when a background poll fails before the delayed initial status fails", async () => {
    let rejectInitial!: (e: Error) => void;
    vi.mocked(api.status)
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          rejectInitial = reject;
        })
      )
      .mockRejectedValue(new Error("down"));

    render(<App />);
    // 3 秒後の定期ポーリングが先に失敗して offline になる
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByText(/offline:true/)).not.toBeNull();

    // その後、遅延していた初回要求およびリトライも全失敗する
    await act(async () => {
      rejectInitial(new Error("initial down"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(screen.getByRole("alert")).not.toBeNull();
    expect(screen.getByRole("button", { name: "再試行" })).not.toBeNull();
  });

  it("preserves instruction draft when reconcileInfo reports running:false for the same root without explicit stop", async () => {
    vi.mocked(api.status).mockResolvedValue(resp(info));
    render(<App />);
    await act(async () => {});

    fireEvent.change(screen.getByLabelText("mock-chat-draft"), {
      target: { value: "再オープン失敗時の下書き" },
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("再オープン失敗時の下書き");

    await act(async () => {
      screen.getByText("reconcile-stopped").click();
    });
    expect(sessionStorage.getItem("uim:draft:instruction:/a")).toBe("再オープン失敗時の下書き");
    expect((screen.getByLabelText("mock-chat-draft") as HTMLInputElement).value).toBe("再オープン失敗時の下書き");
  });

  it("stops startup retries after a background poll succeeds during retry wait", async () => {
    // 0ms(失敗) -> 500ms(失敗) -> 1500ms(失敗) -> 3000ms 定期ポーリング(成功) -> 3500ms 待機明け
    vi.mocked(api.status)
      .mockRejectedValueOnce(new Error("fail-0"))
      .mockRejectedValueOnce(new Error("fail-1"))
      .mockRejectedValueOnce(new Error("fail-2"))
      .mockResolvedValueOnce(resp(info))
      .mockRejectedValue(new Error("should-not-be-called-by-retry"));

    render(<App />);
    // 1500ms 時点で 3 回目の初回取得が失敗し 2000ms の待機に入る
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(api.status).toHaveBeenCalledTimes(3);

    // 3000ms 時点で定期ポーリングが成功し復旧
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1400);
    });
    expect(api.status).toHaveBeenCalledTimes(4);
    expect(screen.getByText("git-root:/a")).not.toBeNull();
    expect(screen.getByText(/offline:false/)).not.toBeNull();

    // 3500ms 時点でリトライ待機が明けても、既に成功済みなので余計なリトライを発行しない
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(api.status).toHaveBeenCalledTimes(4);
    expect(screen.getByText(/offline:false/)).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not re-render when a poll returns an identical status payload", async () => {
    vi.mocked(api.status).mockImplementation(async () => resp({ ...info }));
    render(<App />);
    await act(async () => {});
    const rendersAfterInitial = statusPanelRenders;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(statusPanelRenders).toBe(rendersAfterInitial);
  });
});
