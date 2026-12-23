// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { api } from "../lib/api";

vi.mock("./GitPanel.tsx", () => ({ GitPanel: () => null }));
const info = {
  root: "/demo", name: "demo", framework: "Vite", runCommand: "", running: true,
  beforeProxyPort: 4111, afterProxyPort: 4222, targetPortBefore: null, targetPortAfter: null, gitMode: null,
};
const descriptor = {
  tag: "button", classes: [], attrs: {}, domPath: "main>button",
  ancestors: [{ tag: "main", classes: [], domPath: "main" }],
  styles: { fontSize: "12px", contrastPassAA: false, contrastRatio: 2.1, padding: 42 },
};
const diff = "@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d";
const proposal = { ok: true, relFile: "a.ts", proposalId: "original", diff };
const frame = () => screen.getByTitle("変更後プレビュー") as HTMLIFrameElement;
function receive(type: string, payload: unknown, origin = "http://localhost:4222") {
  fireEvent(window, new MessageEvent("message", { data: { type, payload }, origin, source: frame().contentWindow }));
}
beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(api, "status").mockResolvedValue({ info, hasKey: true, logs: [] });
  vi.spyOn(api, "getModels").mockResolvedValue({ models: [], default: "" });
  vi.spyOn(api, "editStream").mockResolvedValue(proposal);
  vi.spyOn(api, "applyEdit").mockResolvedValue({ ok: true });
  await act(async () => { render(<App />); });
  vi.spyOn(frame().contentWindow!, "focus").mockImplementation(() => {});
  fireEvent.click(screen.getByLabelText("ここから選択(変更後)"));
  receive("uim:select", descriptor);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("パンくずで親へ移動し、複数要素の指示を送信して派生提案だけを承認する", async () => {
  const post = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => {});
  const derive = vi.spyOn(api, "editDerive").mockResolvedValue({ ...proposal, proposalId: "derived", partial: true });
  expect(screen.getByText(/AA 未達/).textContent).toContain("2.1:1");
  fireEvent.click(screen.getByText("main"));
  expect(post).toHaveBeenCalledWith({ type: "uim:select-path", domPath: "main" }, "http://localhost:4222");
  receive("uim:selected", { tag: "main", domPath: "main", classes: [], attrs: {} });
  fireEvent.click(screen.getByText("＋要素を追加"));
  receive("uim:select", descriptor);
  fireEvent.click(screen.getByText("余白を広げる"));
  expect(api.editStream).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(/差分を生成/));
  const hunk = await screen.findByLabelText("ハンク 1 を含める");
  const body = vi.mocked(api.editStream).mock.calls[0][0];
  expect(body.descriptor).toBeUndefined();
  expect(body.descriptors?.map(d => d.tag)).toEqual(["main", "button"]);
  expect(body.descriptors?.[1].styles?.padding).toBeUndefined();
  fireEvent.click(hunk);
  fireEvent.keyDown(screen.getByLabelText("編集指示"), { ctrlKey: true, key: "Enter" });
  expect(api.applyEdit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("選択部分で派生提案を作成"));
  await screen.findByText("部分適用");
  expect(derive).toHaveBeenCalledWith({ proposalId: "original", expectedRoot: "/demo",
    selections: [{ file: "a.ts", hunkIndices: [1] }] });
  await act(async () => { fireEvent.click(screen.getByText("承認して適用")); });
  expect(api.applyEdit).toHaveBeenCalledWith("derived", "/demo");
  vi.spyOn(api, "undoEdit").mockResolvedValue({ ok: true, redoDepth: 1 });
  vi.spyOn(api, "redoEdit").mockResolvedValue({ ok: true });
  await act(async () => { fireEvent.click(screen.getByText(/undo/)); });
  await act(async () => { fireEvent.click(screen.getByText(/redo/)); });
  const highlights = post.mock.calls.filter(([msg]) => msg.type === "uim:highlight");
  expect(highlights).toEqual(Array(3).fill([{ type: "uim:highlight", domPath: descriptor.domPath }, "http://localhost:4222"]));
});

it("実行時エラーは送信せず既存の指示に追記する", () => {
  const error = { kind: "hmr", message: "Oops", source: "App.tsx", line: 8, timestamp: 1000 };
  receive("uim:runtime-error", error, "http://localhost:4111");
  receive("uim:runtime-error", { ...error, timestamp: Infinity });
  expect(screen.queryByText(/Oops/)).toBeNull();
  receive("uim:runtime-error", error);
  fireEvent.click(screen.getByText("角を丸く"));
  fireEvent.click(screen.getByText("エラーを渡して修正案を作成"));
  expect((screen.getByLabelText("編集指示") as HTMLTextAreaElement).value).toMatch(/角を丸く.*Oops App.tsx:8/s);
  expect(api.editStream).not.toHaveBeenCalled();
  expect(api.applyEdit).not.toHaveBeenCalled();
});

it("添付を重ねて濃度を変え、添付を残して解除できる", async () => {
  fireEvent.change(screen.getByLabelText("添付する画像ファイル"), {
    target: { files: [new File(["abc"], "test.png", { type: "image/png" })] },
  });
  fireEvent.click(await screen.findByText("プレビューに重ねる"));
  fireEvent.change(screen.getByLabelText("参考画像の不透明度"), { target: { value: "22" } });
  expect(screen.getByAltText("参考画像").style.opacity).toBe("0.22");
  fireEvent.click(screen.getByLabelText("参考画像を解除"));
  expect(screen.queryByAltText("参考画像")).toBeNull();
  expect(screen.getByAltText(/添付画像 1/)).toBeTruthy();
});

it("5件で追加を止め、個別解除後は追加を再開できる", () => {
  const add = screen.getByText("＋要素を追加") as HTMLButtonElement;
  for (let i = 1; i < 5; i++) {
    fireEvent.click(add);
    receive("uim:select", { ...descriptor, domPath: "#item" + i });
  }
  expect(add.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText("選択要素 3 button を解除"));
  expect(add.disabled).toBe(false);
  fireEvent.click(add);
  receive("uim:cancel", null);
  expect(screen.getByText("4/5")).toBeTruthy();
});

it("派生失敗時は部分選択を保持して再試行を許可する", async () => {
  const derive = vi.spyOn(api, "editDerive").mockRejectedValueOnce(new Error("作成エラー"))
    .mockResolvedValueOnce({ ...proposal, partial: true, proposalId: "retry" });
  fireEvent.click(screen.getByText("文字を大きく"));
  fireEvent.click(screen.getByText(/差分を生成/));
  const hunk = await screen.findByLabelText("ハンク 2 を含める") as HTMLInputElement;
  fireEvent.click(hunk);
  fireEvent.click(screen.getByText("選択部分で派生提案を作成"));
  await screen.findByText(/作成エラー/);
  expect(hunk.checked).toBe(false);
  fireEvent.click(screen.getByText("選択部分で派生提案を作成"));
  await screen.findByText("部分適用");
  expect(derive.mock.calls[1]).toEqual(derive.mock.calls[0]);
  expect(api.applyEdit).not.toHaveBeenCalled();
});

it("複数要素の低確度候補は最後の要素だけで再送せず、ファイル指定に切り替える", async () => {
  const pick = vi.spyOn(api, "editCandidate").mockResolvedValue(proposal);
  vi.mocked(api.editStream).mockResolvedValueOnce({ ok: false, candidates: [
    { file: "/demo/src/A.tsx", line: 1, preview: "A" },
    { file: "/demo/src/B.tsx", line: 2, preview: "B" },
  ] });
  fireEvent.click(screen.getByText("＋要素を追加"));
  receive("uim:select", { ...descriptor, domPath: "#B" });
  fireEvent.click(screen.getByText("角を丸く"));
  fireEvent.click(screen.getByText(/差分を生成/));
  fireEvent.click(await screen.findByText("src/B.tsx"));
  expect(pick).not.toHaveBeenCalled();
  expect(screen.getByText(/複数要素の一部を特定できませんでした/)).toBeTruthy();
  expect(screen.queryByText("＋要素を追加")).toBeNull();
  fireEvent.click(screen.getByText("src/A.tsx"));
  expect(api.editStream).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(screen.getByText(/差分を生成/)); });
  const [first, second] = vi.mocked(api.editStream).mock.calls;
  expect(first[0].descriptors?.map(d => d.domPath)).toEqual([descriptor.domPath, "#B"]);
  expect(second[0].targetFiles).toEqual(["src/B.tsx", "src/A.tsx"]);
  expect(second[0].descriptor).toBeUndefined();
  expect(second[0].descriptors).toBeUndefined();
  expect(pick).not.toHaveBeenCalled();
});

it("編集前のエラーを無視し、適用時に変更後のエラーと解除済みの強調を残さない", () => {
  const before = screen.getByTitle("編集前プレビュー") as HTMLIFrameElement;
  const payload = { kind: "error", message: "Oops", timestamp: 1 };
  fireEvent(window, new MessageEvent("message", { data: { type: "uim:runtime-error", payload },
    origin: "http://localhost:4111", source: before.contentWindow }));
  expect(screen.queryByText(/Oops/)).toBeNull();
  receive("uim:runtime-error", payload);
  expect(screen.getByText(/Oops/)).toBeTruthy();
  const post = vi.spyOn(frame().contentWindow!, "postMessage");
  fireEvent.click(screen.getByLabelText("選択要素 1 button を解除"));
  fireEvent(window, new CustomEvent("uim:applied"));
  expect(screen.queryByText(/Oops/)).toBeNull();
  expect(post.mock.calls.some(([msg]) => msg.type === "uim:highlight")).toBe(false);
});
