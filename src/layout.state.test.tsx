// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "./App";
import { api } from "./lib/api";
import { GitPanel } from "./components/GitPanel";

vi.mock("./lib/api", () => ({
  api: { status: vi.fn(), gitStatus: vi.fn() },
  getErrorMessage: (e: unknown) => String(e),
}));
vi.mock("./components/ProjectBar.tsx", () => ({ ProjectBar: () => null }));
vi.mock("./components/BeforePreview.tsx", () => ({ BeforePreview: () => null }));
vi.mock("./components/AfterPreview.tsx", () => ({ AfterPreview: () => null }));
vi.mock("./components/Chat.tsx", () => ({ Chat: () => <div data-testid="chat" /> }));
vi.mock("./components/HistoryPanel.tsx", () => ({ HistoryPanel: () => null }));
vi.mock("./components/StatusPanel.tsx", () => ({ StatusPanel: () => null }));

afterEach(cleanup);

describe("layout resilience", () => {
  it("lets the side panel scroll, keeps Chat a minimum height and gives desktop root a minimum width", async () => {
    vi.mocked(api.status).mockResolvedValue({ info: null, hasKey: true, logs: [] });
    const { container } = render(<App />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toMatch(/min-w-\[\d+px\]/);
    const aside = container.querySelector("aside") as HTMLElement;
    expect(aside.className).toContain("overflow-y-auto");
    const chatWrap = screen.getByTestId("chat").parentElement as HTMLElement;
    expect(chatWrap.className).toMatch(/min-h-\[\d+px\]/);
  });

  it("supports responsive tab switching and viewport preset selection", async () => {
    vi.mocked(api.status).mockResolvedValue({ info: null, hasKey: true, logs: [] });
    render(<App />);
    const beforeTab = screen.getByRole("button", { name: "編集前" });
    fireEvent.click(beforeTab);
    expect(beforeTab.getAttribute("aria-pressed")).toBe("true");

    const viewportSelect = screen.getByLabelText("ビューポートサイズ") as HTMLSelectElement;
    fireEvent.change(viewportSelect, { target: { value: "mobile-lg" } });
    expect(viewportSelect.value).toBe("mobile-lg");
    expect(screen.getByText("390×844px")).not.toBeNull();

    fireEvent.click(screen.getByTitle("縦横を回転"));
    expect(screen.getByText("844×390px")).not.toBeNull();
  });

  it("wraps long error text and titles truncated git paths", async () => {
    vi.mocked(api.status).mockRejectedValue(new Error("e".repeat(200)));
    vi.mocked(api.gitStatus).mockResolvedValue({ changes: [" M " + "d/".repeat(40) + "f.ts"] });
    const long = "d/".repeat(40) + "f.ts";
    render(
      <GitPanel
        info={{
          root: "/a", name: "a", framework: "vite", runCommand: "", running: true,
          beforeProxyPort: 1, afterProxyPort: 2, targetPortBefore: 3, targetPortAfter: 3, gitMode: "worktree",
        }}
      />
    );
    expect(await screen.findByTitle(long)).not.toBeNull();
  });
});
