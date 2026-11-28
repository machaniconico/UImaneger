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

  it("gives the truncated file name a title", () => {
    const f = "src/" + "very-long-directory/".repeat(10) + "file.tsx";
    render(<DiffView diff="+a" relFile={f} onApply={() => {}} onReject={() => {}} />);
    expect(screen.getByTitle(f)).not.toBeNull();
  });
});
