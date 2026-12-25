// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../lib/api";
import { Chat } from "./Chat";
import { App } from "../App";

const descriptor = { tag: "button", classes: [], attrs: {}, domPath: "main>button",
  source: { fileName: "/demo/App.tsx", lineNumber: 7 } };
const context = { conventions: ["AGENTS.md"], attachedTokens: ["src/index.css"] };
const files = ["App.tsx", "styles.css"];
beforeEach(() => {
  vi.spyOn(api, "getModels").mockResolvedValue({ models: [], default: "" });
  vi.spyOn(api, "editContext").mockResolvedValue(context);
  vi.spyOn(api, "projectFiles").mockResolvedValue({ ok: true, files, truncated: false });
  vi.spyOn(api, "editStream").mockResolvedValue({
    ok: true, proposalId: "multi", diff: "+new", files: files.map(file => ({ file, diff: "+new" })),
    sentContext: { ...context, targetFiles: files, imageCount: 0, patchMode: true },
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function pin(name = "styles.css") {
  fireEvent.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
  fireEvent.click(await screen.findByRole("option", { name }));
  fireEvent.keyDown(screen.getByRole("combobox", { name: "ファイルを検索" }), { key: "Escape" });
}
function send(value: string) {
  fireEvent.change(screen.getByLabelText("編集指示"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: /差分を生成/ }));
}

it("要素とピンを併用し、規約・トークン・画像枚数と IDE リンクを確認して送信する", async () => {
  render(<Chat root="/demo" selected={descriptor} hasKey />);
  await pin();
  const bar = within(screen.getByRole("group", { name: "送信コンテキスト" }));
  expect(api.editContext).toHaveBeenCalledWith("/demo");
  expect(bar.getByText(/AGENTS.md/)).toBeTruthy();
  expect(bar.getByText(/src\/index.css/)).toBeTruthy();
  expect(bar.getByText("画像 0 枚")).toBeTruthy();
  expect(screen.getByText("IDE で開く").getAttribute("href")).toBe("vscode://file/demo/App.tsx:7");
  send("配色を変更");
  await screen.findByText("パッチ");
  expect(vi.mocked(api.editStream).mock.calls[0][0]).toMatchObject({ descriptor, targetFiles: ["styles.css"] });
});

it("同じ複数ファイルは追い込み、ピン解除後は新規提案にする", async () => {
  vi.mocked(api.editContext).mockRejectedValue(Error("offline"));
  render(<Chat root="/demo" selected={descriptor} hasKey />);
  await pin();
  send("配色を変更");
  await screen.findByRole("tablist");
  await userEvent.click(screen.getByRole("tab", { name: /styles.css/ }));
  await waitFor(() => {
    expect(screen.getAllByText("IDE で開く").map(a => a.getAttribute("href"))).toContain("vscode://file/demo/styles.css");
  });
  send("もっと明るく");
  await screen.findByRole("tablist");
  expect(vi.mocked(api.editStream).mock.calls[1][0].previousProposalId).toBe("multi");
  fireEvent.click(screen.getByLabelText("styles.css を指定から外す"));
  send("別の変更");
  await screen.findByRole("tablist");
  expect(vi.mocked(api.editStream).mock.calls[2][0]).not.toHaveProperty("previousProposalId");
});

it("ファイルだけの複数提案でも対象を維持して続けられる", async () => {
  render(<Chat root="/demo" selected={null} hasKey />);
  await pin();
  fireEvent.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
  fireEvent.click(await screen.findByRole("option", { name: "App.tsx" }));
  fireEvent.keyDown(screen.getByRole("combobox", { name: "ファイルを検索" }), { key: "Escape" });
  send("変更");
  await screen.findByRole("tablist");
  send("余白を追加");
  await screen.findByRole("tablist");
  expect(vi.mocked(api.editStream).mock.calls[1][0]).toMatchObject({
    targetFiles: ["styles.css", "App.tsx"], previousProposalId: "multi",
  });
});

it("履歴から編集タブに戻って指示を再利用し、自動送信しない", async () => {
  const instruction = "余白を広げて\n文字を小さく";
  vi.spyOn(api, "status").mockResolvedValue({ info: {
    root: "/demo", name: "demo", framework: "Vite", runCommand: "", running: true,
    beforeProxyPort: 4111, afterProxyPort: 4222, targetPortBefore: null, targetPortAfter: null, gitMode: null,
  }, hasKey: true, logs: [] });
  vi.spyOn(api, "gitStatus").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "editHistory").mockResolvedValue({ history: [{
    id: "1", instruction, kind: "apply", relFile: "App.tsx", appliedAt: "2026-05-10T00:00:00Z",
  }] });
  render(<App />);
  await screen.findByTitle("変更後プレビュー");
  fireEvent.click(screen.getByRole("tab", { name: "履歴" }));
  fireEvent.click(await screen.findByText("指示を再利用"));
  expect(screen.getByRole("tab", { name: "編集" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByLabelText("編集指示")).toHaveProperty("value", instruction);
  expect(api.editStream).not.toHaveBeenCalled();
});

it("単一要素の候補を選ぶとソース位置とピン留めファイルを一緒に再送する", async () => {
  const onDeselect = vi.fn();
  const targetFiles = ["src/styles.css"];
  const candidate = { file: "/proj/src/App.tsx", relFile: "src/App.tsx", line: 12, preview: "<button>" };
  const selected = { ...descriptor, source: undefined };
  vi.mocked(api.projectFiles).mockResolvedValue({ ok: true, files: targetFiles, truncated: false });
  vi.mocked(api.editStream).mockResolvedValueOnce({ ok: false, candidates: [candidate] });
  render(<Chat root="/proj" selected={selected} onDeselect={onDeselect} hasKey />);
  await pin(targetFiles[0]);
  send("これを赤く");
  const pick = await screen.findByRole("button", { name: /src\/App.tsx/ });
  expect(vi.mocked(api.editStream).mock.calls[0][0]).toMatchObject({ descriptor: selected, targetFiles });
  expect(screen.queryByText(/複数要素の一部/)).toBeNull();
  fireEvent.click(pick);
  expect(onDeselect).not.toHaveBeenCalled();
  await screen.findByText("パッチ");
  expect(vi.mocked(api.editStream).mock.calls[1][0]).toMatchObject({
    instruction: "これを赤く", targetFiles,
    descriptor: { ...selected, source: { fileName: candidate.file, lineNumber: 12 } },
  });
});

const selectedWithoutSource = { ...descriptor, source: undefined };
const sourceCandidate = { file: "/demo/App.tsx", relFile: "App.tsx", line: 12, preview: "<button>" };

async function renderWithAmbiguousSource() {
  const editStream = vi.mocked(api.editStream).mockResolvedValueOnce({
    ok: false, code: "AMBIGUOUS_SOURCE", candidates: [sourceCandidate],
  });
  render(<Chat root="/demo" selected={selectedWithoutSource} hasKey />);
  await pin();
  return editStream;
}

it("候補表示中に undo しても候補をクリックするとソース位置付きで再送する", async () => {
  vi.spyOn(api, "status").mockResolvedValue({ info: null, hasKey: true, logs: [], undoDepth: 1 });
  vi.spyOn(api, "undoEdit").mockResolvedValue({ ok: true, relFile: "App.tsx", undoDepth: 0 });
  const editStream = await renderWithAmbiguousSource();
  send("これを赤く");
  await screen.findByRole("button", { name: /App\.tsx/ });
  fireEvent.click(screen.getByRole("button", { name: /undo/ }));
  await screen.findByText(/を元に戻しました/);

  fireEvent.click(screen.getByRole("button", { name: /App\.tsx/ }));
  expect(editStream).toHaveBeenCalledTimes(2);
  expect(editStream.mock.calls[1][0]).toMatchObject({
    instruction: "これを赤く",
    descriptor: { source: { fileName: sourceCandidate.file, lineNumber: sourceCandidate.line } },
    targetFiles: ["styles.css"],
  });
  await screen.findByText("パッチ");
});

it("候補確定後に複数ファイル提案の追加修正を外すと新規指示にソース位置を引き継がない", async () => {
  const editStream = await renderWithAmbiguousSource();
  send("これを赤く");
  fireEvent.click(await screen.findByRole("button", { name: /App\.tsx/ }));
  const checkbox = await screen.findByRole("checkbox", { name: "同じ対象の提案に追加修正する", checked: true });
  fireEvent.click(checkbox);

  send("次は青く");
  await screen.findByText("パッチ");
  const request = editStream.mock.calls[2][0];
  expect(request.previousProposalId).toBeUndefined();
  expect(request.descriptor).toEqual(selectedWithoutSource);
  expect(request.descriptor?.source).toBeUndefined();
});

it("候補確定後の追加修正にもソース位置、前の提案 ID、ピン留めファイルを送る", async () => {
  const editStream = await renderWithAmbiguousSource();
  send("これを赤く");
  fireEvent.click(await screen.findByRole("button", { name: /App\.tsx/ }));
  await screen.findByText("パッチ");

  send("もっと明るく");
  await screen.findByText("パッチ");
  expect(editStream.mock.calls[2][0]).toMatchObject({
    instruction: "もっと明るく",
    descriptor: { ...selectedWithoutSource, source: { fileName: sourceCandidate.file, lineNumber: 12 } },
    previousProposalId: "multi",
    targetFiles: ["styles.css"],
  });
});

it("却下した候補のソース位置は次の指示に引き継がない", async () => {
  const editStream = await renderWithAmbiguousSource();
  const rejectEdit = vi.spyOn(api, "rejectEdit").mockResolvedValue({ ok: true });
  send("これを赤く");
  fireEvent.click(await screen.findByRole("button", { name: /App\.tsx/ }));
  await screen.findByText("パッチ");
  expect(editStream.mock.calls[1][0].descriptor?.source).toEqual({
    fileName: sourceCandidate.file, lineNumber: sourceCandidate.line,
  });

  fireEvent.click(screen.getByRole("button", { name: "すべて却下" }));
  await screen.findByText("提案を却下しました");
  expect(rejectEdit).toHaveBeenCalledWith("multi", "/demo");

  send("次は青く");
  await screen.findByText("パッチ");
  const request = editStream.mock.calls[2][0];
  expect(request).toMatchObject({
    instruction: "次は青く",
    descriptor: selectedWithoutSource,
    targetFiles: ["styles.css"],
  });
});

it.each([
  ["成功", "パッチ"],
  ["提案エラー", "✗ 提案エラー"],
  ["通信エラー", "✗ 通信エラー"],
] as const)("候補再送が%sでも新しい下書きと添付画像を保持する", async (outcome, resultText) => {
  const editStream = await renderWithAmbiguousSource();
  if (outcome === "提案エラー") editStream.mockResolvedValueOnce({ ok: false, error: outcome });
  if (outcome === "通信エラー") editStream.mockRejectedValueOnce(new Error(outcome));

  const imageInput = screen.getByLabelText("添付する画像ファイル");
  fireEvent.change(imageInput, {
    target: { files: [new File(["original"], "original.png", { type: "image/png" })] },
  });
  await screen.findByAltText("添付画像 1: original.png");
  send("これを赤く");
  const pick = await screen.findByRole("button", { name: /App\.tsx/ });

  const instruction = screen.getByLabelText("編集指示");
  fireEvent.change(instruction, { target: { value: "次は青く" } });
  fireEvent.change(imageInput, {
    target: { files: [new File(["draft"], "draft.png", { type: "image/png" })] },
  });
  await screen.findByAltText("添付画像 1: draft.png");
  fireEvent.click(pick);
  await screen.findByText(resultText);

  expect(editStream.mock.calls[1][0]).toMatchObject({
    instruction: "これを赤く",
    images: [{ mediaType: "image/png", data: btoa("original") }],
  });
  expect(instruction).toHaveProperty("value", "次は青く");
  expect(screen.getByAltText("添付画像 1: draft.png")).toBeTruthy();
  expect(screen.getAllByAltText(/^添付画像/)).toHaveLength(1);
});

describe.each(["提案エラー", "通信エラー"])("候補再送の%s", (outcome) => {
  it.each([
    { draft: "空", draftText: "", draftImage: false },
    { draft: "テキストのみ", draftText: "次は青く", draftImage: false },
    { draft: "画像のみ", draftText: "", draftImage: true },
  ])("下書きが$draftのときに指示と画像の復元を判定する", async ({ draftText, draftImage }) => {
    const editStream = await renderWithAmbiguousSource();
    if (outcome === "提案エラー") editStream.mockResolvedValueOnce({ ok: false, error: outcome });
    else editStream.mockRejectedValueOnce(new Error(outcome));

    const originalText = "これを赤く";
    const originalImage = "添付画像 1: original.png";
    const newImage = "添付画像 1: draft.png";
    const imageInput = screen.getByLabelText("添付する画像ファイル");
    fireEvent.change(imageInput, {
      target: { files: [new File(["original"], "original.png", { type: "image/png" })] },
    });
    await screen.findByAltText(originalImage);
    send(originalText);
    const pick = await screen.findByRole("button", { name: /App\.tsx/ });

    const instruction = screen.getByLabelText("編集指示");
    expect(instruction).toHaveProperty("value", "");
    expect(screen.queryAllByAltText(/^添付画像/)).toHaveLength(0);
    if (draftText) fireEvent.change(instruction, { target: { value: draftText } });
    if (draftImage) {
      fireEvent.change(imageInput, {
        target: { files: [new File(["draft"], "draft.png", { type: "image/png" })] },
      });
      await screen.findByAltText(newImage);
    }

    fireEvent.click(pick);
    await screen.findByText(`✗ ${outcome}`);
    expect(editStream.mock.calls[1][0]).toMatchObject({
      instruction: originalText,
      images: [{ mediaType: "image/png", data: btoa("original") }],
    });
    const shouldRestore = !draftText && !draftImage;
    expect(instruction).toHaveProperty("value", shouldRestore ? originalText : draftText);
    const expectedImages = draftImage ? [newImage] : shouldRestore ? [originalImage] : [];
    expect(screen.queryAllByAltText(/^添付画像/).map((image) => image.getAttribute("alt"))).toEqual(expectedImages);
  });
});

it.each(["提案エラー", "通信エラー", "適用", "適用後の取り消し", "期限切れによる却下失敗"])(
  "%sの後は旧候補のソース位置を次の指示に引き継がない",
  async (outcome) => {
    const editStream = await renderWithAmbiguousSource();
    if (outcome === "提案エラー") editStream.mockResolvedValueOnce({ ok: false, error: outcome });
    if (outcome === "通信エラー") editStream.mockRejectedValueOnce(new Error(outcome));

    send("これを赤く");
    fireEvent.click(await screen.findByRole("button", { name: /App\.tsx/ }));
    expect(editStream.mock.calls[1][0].descriptor?.source).toEqual({
      fileName: sourceCandidate.file, lineNumber: sourceCandidate.line,
    });

    if (outcome === "提案エラー" || outcome === "通信エラー") {
      await screen.findByText(`✗ ${outcome}`);
    } else if (outcome === "期限切れによる却下失敗") {
      const expired = { ok: false, code: "PROPOSAL_EXPIRED", error: "期限切れ" };
      vi.spyOn(api, "rejectEdit").mockResolvedValue(expired);
      fireEvent.click(await screen.findByRole("button", { name: "すべて却下" }));
      await screen.findByText(/提案の期限が切れました/);
    } else {
      vi.spyOn(api, "applyEdit").mockResolvedValue({ ok: true, relFile: "App.tsx" });
      fireEvent.click(await screen.findByRole("button", { name: /承認して適用/ }));
      await screen.findByText(/に適用しました/);
      if (outcome === "適用後の取り消し") {
        vi.spyOn(api, "undoEdit").mockResolvedValue({ ok: true, relFile: "App.tsx" });
        fireEvent.click(screen.getByRole("button", { name: /undo/ }));
        await screen.findByText(/を元に戻しました/);
      }
    }

    send("次は青く");
    await screen.findByText("パッチ");
    const request = editStream.mock.calls[2][0];
    expect(request.descriptor).toEqual(selectedWithoutSource);
    expect(request.descriptor?.source).toBeUndefined();
  }
);
