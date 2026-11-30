// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DiffView } from "./DiffView";

afterEach(cleanup);

describe("DiffView large diffs", () => {
  const big = Array.from({ length: 1000 }, (_, i) => `+line ${i}`).join("\n");

  it("renders only the first 400 lines and expands on demand", async () => {
    const { container } = render(<DiffView diff={big} onApply={() => {}} onReject={() => {}} />);
    expect(container.querySelectorAll("pre > div").length).toBe(400);
    await userEvent.setup().click(screen.getByRole("button", { name: "残り 600 行を表示" }));
    expect(container.querySelectorAll("pre > div").length).toBe(1000);
    expect(screen.queryByRole("button", { name: /残り/ })).toBeNull();
  });

  it("shows no expand button for diffs at or under the limit", () => {
    const small = Array.from({ length: 400 }, (_, i) => `+l${i}`).join("\n");
    render(<DiffView diff={small} onApply={() => {}} onReject={() => {}} />);
    expect(screen.queryByRole("button", { name: /残り/ })).toBeNull();
  });

  it("does not collapse a 400-line diff with a trailing newline, and collapses 401 lines", () => {
    const exactWithTrailingNewline =
      Array.from({ length: 400 }, (_, i) => `+l${i}`).join("\n") + "\n";
    const { rerender } = render(
      <DiffView diff={exactWithTrailingNewline} onApply={() => {}} onReject={() => {}} />
    );
    expect(screen.queryByRole("button", { name: /残り/ })).toBeNull();
    expect(screen.getByRole("button", { name: "承認して適用" })).not.toBeNull();

    const overByOne =
      Array.from({ length: 401 }, (_, i) => `+l${i}`).join("\n") + "\n";
    rerender(<DiffView diff={overByOne} onApply={() => {}} onReject={() => {}} />);
    expect(screen.getByRole("button", { name: "残り 1 行を表示" })).not.toBeNull();
  });

  it("gives the truncated file name a title", () => {
    const f = "src/" + "very-long-directory/".repeat(10) + "file.tsx";
    render(<DiffView diff="+a" relFile={f} onApply={() => {}} onReject={() => {}} />);
    expect(screen.getByTitle(f)).not.toBeNull();
  });

  it("clarifies full-diff apply in button label and aria-describedby while collapsed, and restores normal label after expanding", async () => {
    render(<DiffView diff={big} onApply={() => {}} onReject={() => {}} />);
    const collapsedApply = screen.getByRole("button", {
      name: "全 1000 行を承認して適用（うち 600 行は未表示）",
    });
    const describedBy = collapsedApply.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const note = document.getElementById(describedBy!);
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain("600");
    expect(note?.textContent).toContain("1000");

    await userEvent.setup().click(screen.getByRole("button", { name: "残り 600 行を表示" }));
    const expandedApply = screen.getByRole("button", { name: "承認して適用" });
    expect(expandedApply.getAttribute("aria-describedby")).toBeNull();
  });

  it("moves keyboard focus to the diff <pre> when expanding a collapsed diff", async () => {
    const { container } = render(<DiffView diff={big} onApply={() => {}} onReject={() => {}} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "残り 600 行を表示" }));
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(document.activeElement).toBe(pre);
  });
});
