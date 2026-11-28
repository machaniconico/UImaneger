// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { StatusPanel } from "./StatusPanel";
import type { StatusResp } from "../lib/api";

const statusResp: StatusResp = {
  info: {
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
  },
  hasKey: true,
  logs: [],
};

describe("StatusPanel (props 駆動。取得は App が 1 か所で行う)", () => {
  afterEach(cleanup);

  it("APIキー有無 / framework / gitMode / 前後ポート / running を表示する", () => {
    render(<StatusPanel status={statusResp} offline={false} />);
    expect(screen.getByText("vite")).not.toBeNull();
    expect(screen.getByText("API key OK")).not.toBeNull();
    expect(screen.getByText(/git worktree/)).not.toBeNull();
    expect(screen.getByText(/5174/)).not.toBeNull();
    expect(screen.getByText(/5175/)).not.toBeNull();
    expect(screen.getByText(/running/)).not.toBeNull();
  });

  it("APIキー未設定時は「API key 未設定」を表示する", () => {
    render(<StatusPanel status={{ ...statusResp, hasKey: false }} offline={false} />);
    expect(screen.getByText("API key 未設定")).not.toBeNull();
  });

  it("offline のときは古い running / API key OK を消して「サーバに接続できません」を出す", () => {
    render(<StatusPanel status={statusResp} offline={true} />);
    expect(screen.getByRole("alert").textContent).toContain("サーバに接続できません");
    expect(screen.queryByText(/running/)).toBeNull();
    expect(screen.queryByText("API key OK")).toBeNull();
  });

  it("status が無ければプロジェクト未オープンを表示する", () => {
    render(<StatusPanel status={null} offline={false} />);
    expect(screen.getByText("プロジェクト未オープン")).not.toBeNull();
  });
});
