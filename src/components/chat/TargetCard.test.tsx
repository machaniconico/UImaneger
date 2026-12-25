// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { DomDescriptor } from "../../lib/types.ts";
import { TargetCard } from "./TargetCard.tsx";

const descriptor: DomDescriptor = { tag: "button", classes: [], attrs: {}, domPath: "main>button" };
const source = { fileName: "/demo/src/App.tsx", lineNumber: 7 };

function renderTargetCard(selected: DomDescriptor) {
  render(<TargetCard selected={selected} root="/demo" descriptorCount={1}
    projectBusy={false} selectionModeActive={false} />);
}

afterEach(cleanup);

describe("TargetCard", () => {
  it("正確なソース位置と行番号付き IDE リンクを表示する", () => {
    renderTargetCard({ ...descriptor, source });

    expect(screen.getByText("ソース特定済み")).toBeTruthy();
    expect(screen.getByText("App.tsx:7")).toBeTruthy();
    expect(screen.getByRole("link", { name: "IDE で開く" }).getAttribute("href"))
      .toBe("vscode://file/demo/src/App.tsx:7");
  });

  it("概算のソース位置を表示し、IDE リンクはファイルのみを開く", () => {
    renderTargetCard({ ...descriptor, source: { ...source, approximate: true } });

    expect(screen.getByText("ソース候補（概算）").classList.contains("text-amber-300")).toBe(true);
    expect(screen.getByText("App.tsx（概算）")).toBeTruthy();
    expect(screen.queryByText("App.tsx（概算）7")).toBeNull();
    expect(screen.queryByText(/:7/)).toBeNull();
    expect(screen.getByRole("link", { name: "IDE で開く" }).getAttribute("href"))
      .toBe("vscode://file/demo/src/App.tsx");
  });

  it("ソース情報がなければ検索の案内を表示する", () => {
    renderTargetCard(descriptor);

    expect(screen.getByText("推定候補")).toBeTruthy();
    expect(screen.getByText("要素の特徴からソースを検索します")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "IDE で開く" })).toBeNull();
  });
});
