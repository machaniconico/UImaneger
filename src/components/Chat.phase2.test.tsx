// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Chat } from "./Chat";
import { api } from "../lib/api";
import type { DomDescriptor, EditProposal } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    getModels: vi.fn(),
    status: vi.fn(),
    editStream: vi.fn(),
    editCandidate: vi.fn(),
    applyEdit: vi.fn(),
    rejectEdit: vi.fn(),
    undoEdit: vi.fn(),
    redoEdit: vi.fn(),
    projectFiles: vi.fn(),
    streamFrame: vi.fn(),
  },
  getErrorMessage: (e: unknown) => (e instanceof Error && e.message ? e.message : String(e)),
}));

const descriptor: DomDescriptor = {
  tag: "button",
  id: "btn",
  classes: [],
  attrs: {},
  textSnippet: "Click",
  domPath: "html>body>button",
};

const single: EditProposal = {
  ok: true,
  proposalId: "p1",
  diff: "+a\n-b",
  relFile: "src/App.tsx",
  confidence: "high",
};

const multi: EditProposal = {
  ok: true,
  proposalId: "m1",
  relFile: "src/App.tsx",
  confidence: "high",
  diff: "--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-a\n+A\n--- a/src/styles.css\n+++ b/src/styles.css\n@@ -1 +1 @@\n-b\n+B\n",
  files: [
    { file: "src/App.tsx", diff: "--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-a\n+A\n" },
    { file: "src/styles.css", diff: "--- a/src/styles.css\n+++ b/src/styles.css\n@@ -1 +1 @@\n-b\n+B\n" },
  ],
};

const MIB = 1024 * 1024;
const imageFile = (name = "shot.png", bytes = 8, type = "image/png") =>
  new File([new Uint8Array(bytes).fill(1)], name, { type });
const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64");

function fileInput(): HTMLInputElement {
  return screen.getByLabelText("添付する画像ファイル") as HTMLInputElement;
}

async function attach(user: ReturnType<typeof userEvent.setup>, ...files: File[]) {
  await user.upload(fileInput(), files);
}

async function sendText(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(screen.getByRole("textbox", { name: "編集指示" }), text);
  await user.click(screen.getByRole("button", { name: /差分を生成/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  vi.mocked(api.getModels).mockResolvedValue({ models: [], default: "" });
  vi.mocked(api.status).mockResolvedValue({ info: null, hasKey: true, logs: [], undoDepth: 0, redoDepth: 0 });
  vi.mocked(api.projectFiles).mockResolvedValue({
    ok: true,
    files: ["README.md", "src/App.tsx", "src/styles.css"],
    truncated: false,
  });
});
afterEach(cleanup);

describe("Chat 画像添付 (2-A)", () => {
  it("ファイル選択でサムネイルが出て、送信時に images を編集リクエストへ載せ、送信後は消える", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(single);
    render(<Chat selected={descriptor} hasKey />);
    await attach(user, imageFile("ref.png", 8));
    const thumb = await screen.findByAltText("添付画像 1: ref.png");
    expect(thumb.getAttribute("src")).toBe("data:image/png;base64,AQEBAQEBAQE=");
    expect(screen.getByText("1/3 枚・ペースト/ドロップも可")).not.toBeNull();

    await sendText(user, "この画像のように");
    expect(api.editStream).toHaveBeenCalledWith(
      {
        descriptor,
        instruction: "この画像のように",
        images: [{ mediaType: "image/png", data: "AQEBAQEBAQE=" }],
      },
      expect.any(Object),
      expect.any(Object)
    );
    await screen.findByRole("button", { name: "承認して適用" });
    expect(screen.queryByAltText(/添付画像/)).toBeNull();
  });

  it("画像なしの送信には images キーを付けない", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(single);
    render(<Chat selected={descriptor} hasKey />);
    await sendText(user, "赤く");
    expect(vi.mocked(api.editStream).mock.calls[0][0]).not.toHaveProperty("images");
  });

  it("削除ボタンで個別に外せる", async () => {
    const user = userEvent.setup();
    render(<Chat selected={descriptor} hasKey />);
    await attach(user, imageFile("a.png"), imageFile("b.jpg", 8, "image/jpeg"));
    expect(await screen.findByAltText("添付画像 2: b.jpg")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "添付画像 1(a.png)を削除" }));
    expect(screen.queryByAltText("添付画像 1: a.png")).toBeNull();
    expect(screen.getByAltText("添付画像 1: b.jpg")).not.toBeNull();
    expect(screen.getByText("1/3 枚・ペースト/ドロップも可")).not.toBeNull();
  });

  it("クリップボードの画像ペーストで添付し、テキストのペーストは奪わない", async () => {
    render(<Chat selected={descriptor} hasKey />);
    const textarea = screen.getByRole("textbox", { name: "編集指示" });
    const file = imageFile("clip.png");
    const imagePaste = createEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        files: [file],
      },
    });
    fireEvent(textarea, imagePaste);
    expect(imagePaste.defaultPrevented).toBe(true);
    expect(await screen.findByAltText("添付画像 1: clip.png")).not.toBeNull();

    const textPaste = createEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        files: [],
      },
    });
    fireEvent(textarea, textPaste);
    expect(textPaste.defaultPrevented).toBe(false);
  });

  it("ドラッグ&ドロップで添付でき、ドラッグ中は枠が強調される", async () => {
    render(<Chat selected={descriptor} hasKey />);
    const box = screen.getByRole("textbox", { name: "編集指示" }).parentElement!;
    const file = imageFile("drop.webp", 8, "image/webp");
    fireEvent.dragOver(box, { dataTransfer: { types: ["Files"], files: [file] } });
    expect(box.className).toContain("ring-accent-500/40");
    fireEvent.drop(box, { dataTransfer: { types: ["Files"], files: [file] } });
    expect(await screen.findByAltText("添付画像 1: drop.webp")).not.toBeNull();
    expect(box.className).not.toContain("ring-accent-500/40");
  });

  it("ファイル以外のドラッグ(テキスト等)は無視する", () => {
    render(<Chat selected={descriptor} hasKey />);
    const box = screen.getByRole("textbox", { name: "編集指示" }).parentElement!;
    fireEvent.dragOver(box, { dataTransfer: { types: ["text/plain"], files: [] } });
    expect(box.className).not.toContain("ring-accent-500/40");
  });

  it("対応外の形式は日本語でエラー表示し、添付しない", async () => {
    render(<Chat selected={descriptor} hasKey />);
    fireEvent.change(fileInput(), { target: { files: [imageFile("logo.svg", 8, "image/svg+xml")] } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("「logo.svg」は対応していない形式です(PNG / JPEG / WebP / GIF のみ)");
    expect(screen.queryByRole("list", { name: "添付画像" })).toBeNull();
  });

  it("1 枚 1 MiB を超える画像は日本語でエラー表示する", async () => {
    render(<Chat selected={descriptor} hasKey />);
    fireEvent.change(fileInput(), { target: { files: [imageFile("big.png", MIB + 1)] } });
    expect((await screen.findByRole("alert")).textContent).toContain("「big.png」は大きすぎます(1 枚 1 MiB まで)");
  });

  it("合計 1.5 MiB を超える追加はエラーにし、先に添付した分は残す", async () => {
    render(<Chat selected={descriptor} hasKey />);
    fireEvent.change(fileInput(), {
      target: { files: [imageFile("a.png", MIB), imageFile("b.png", MIB)] },
    });
    expect((await screen.findByRole("alert")).textContent).toContain("合計が 1.5 MiB を超える");
    expect(screen.getByAltText("添付画像 1: a.png")).not.toBeNull();
    expect(screen.queryByAltText("添付画像 2: b.png")).toBeNull();
  });

  it("4 枚目は 3 枚まで のエラーで、添付ボタンも無効になる", async () => {
    render(<Chat selected={descriptor} hasKey />);
    fireEvent.change(fileInput(), {
      target: { files: [imageFile("1.png"), imageFile("2.png"), imageFile("3.png"), imageFile("4.png")] },
    });
    expect((await screen.findByRole("alert")).textContent).toContain("画像は 3 枚まで添付できます");
    expect(screen.getAllByRole("img")).toHaveLength(3);
    expect((screen.getByRole("button", { name: /画像を添付/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("エラーは次に正常な追加または削除をすると消える", async () => {
    const user = userEvent.setup();
    render(<Chat selected={descriptor} hasKey />);
    fireEvent.change(fileInput(), { target: { files: [imageFile("x.svg", 8, "image/svg+xml")] } });
    await screen.findByRole("alert");
    // 同じ input に続けて追加(fireEvent は files を差し替え可能な別 input 相当として扱う)
    fireEvent.change(fileInput(), { target: { files: [imageFile("ok.png")] } });
    await screen.findByAltText("添付画像 1: ok.png");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(fileInput(), { target: { files: [imageFile("y.svg", 8, "image/svg+xml")] } });
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "添付画像 1(ok.png)を削除" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("貼り付けが連続しても取りこぼさず順に添付する", async () => {
    render(<Chat selected={descriptor} hasKey />);
    const textarea = screen.getByRole("textbox", { name: "編集指示" });
    for (const name of ["p1.png", "p2.png"]) {
      const file = imageFile(name);
      fireEvent.paste(textarea, {
        clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }], files: [file] },
      });
    }
    await screen.findByAltText("添付画像 2: p2.png");
    expect(screen.getByAltText("添付画像 1: p1.png")).not.toBeNull();
  });

  describe("非同期読み込み中の削除(古い一覧から復活させない)", () => {
    /** 名前が `slowName` のファイルだけ、release() を呼ぶまで読み込みを完了させない。 */
    function holdReading(slowName: string) {
      const original = FileReader.prototype.readAsDataURL;
      const held: { release: (() => void) | null } = { release: null };
      const spy = vi
        .spyOn(FileReader.prototype, "readAsDataURL")
        .mockImplementation(function (this: FileReader, blob: Blob) {
          if ((blob as File).name === slowName) {
            held.release = () => original.call(this, blob);
            return;
          }
          return original.call(this, blob);
        });
      return { held, restore: () => spy.mockRestore() };
    }

    it("A 添付済み → B 読込中に A を削除 → B 読込完了後は A が復活せず B だけになる", async () => {
      const user = userEvent.setup();
      const { held, restore } = holdReading("b.png");
      try {
        render(<Chat selected={descriptor} hasKey />);
        await attach(user, imageFile("a.png"));
        await screen.findByAltText("添付画像 1: a.png");

        await attach(user, imageFile("b.png"));
        await waitFor(() => expect(held.release).not.toBeNull());
        // B の読み込み中に A を削除する
        await user.click(screen.getByRole("button", { name: "添付画像 1(a.png)を削除" }));
        expect(screen.queryByAltText(/添付画像/)).toBeNull();

        held.release!();
        await screen.findByAltText("添付画像 1: b.png");
        expect(screen.queryByAltText("添付画像 1: a.png")).toBeNull();
        expect(screen.queryByAltText(/a\.png/)).toBeNull();
        expect(screen.getAllByRole("img")).toHaveLength(1);
        expect(screen.getByText("1/3 枚・ペースト/ドロップも可")).not.toBeNull();
      } finally {
        restore();
      }
    });

    it("B 読込中に A を削除した後の送信には B だけを載せる(合計バイト数も削除後の一覧が基準)", async () => {
      const user = userEvent.setup();
      vi.mocked(api.editStream).mockResolvedValue(single);
      const { held, restore } = holdReading("b.png");
      try {
        render(<Chat selected={descriptor} hasKey />);
        await attach(user, imageFile("a.png", MIB / 2));
        await screen.findByAltText("添付画像 1: a.png");

        await attach(user, imageFile("b.png", (9 * MIB) / 10));
        await waitFor(() => expect(held.release).not.toBeNull());
        await user.click(screen.getByRole("button", { name: "添付画像 1(a.png)を削除" }));

        held.release!();
        await screen.findByAltText("添付画像 1: b.png");
        expect(screen.queryByRole("alert")).toBeNull();

        await sendText(user, "この画像のように");
        const sent = vi.mocked(api.editStream).mock.calls[0][0] as { images?: Array<{ data: string }> };
        expect(sent.images).toHaveLength(1);
        expect(sent.images![0].data).toHaveLength(Math.ceil(((9 * MIB) / 10 / 3)) * 4);
      } finally {
        restore();
      }
    });

    it("レビュー指摘の回帰: 画像の読込中は送信ボタンも Ctrl+Enter も送信できず、読込完了後に送れる", async () => {
      const user = userEvent.setup();
      vi.mocked(api.editStream).mockResolvedValue(single);
      const { held, restore } = holdReading("b.png");
      try {
        render(<Chat selected={descriptor} hasKey />);
        await attach(user, imageFile("a.png"));
        await screen.findByAltText("添付画像 1: a.png");
        await attach(user, imageFile("b.png"));
        await waitFor(() => expect(held.release).not.toBeNull());

        const textbox = screen.getByRole("textbox", { name: "編集指示" });
        await user.type(textbox, "この画像のように");
        const sendButton = screen.getByRole("button", { name: /差分を生成/ }) as HTMLButtonElement;
        expect(sendButton.disabled).toBe(true);
        await user.click(sendButton);
        fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
        fireEvent.keyDown(textbox, { key: "Enter", metaKey: true });
        expect(api.editStream).not.toHaveBeenCalled();
        expect((textbox as HTMLTextAreaElement).value).toBe("この画像のように");
        expect(screen.getByAltText("添付画像 1: a.png")).not.toBeNull();

        held.release!();
        await screen.findByAltText("添付画像 2: b.png");
        await waitFor(() => expect(sendButton.disabled).toBe(false));
        await user.click(sendButton);
        expect(api.editStream).toHaveBeenCalledTimes(1);
        const sent = vi.mocked(api.editStream).mock.calls[0][0] as { images?: unknown[] };
        expect(sent.images).toHaveLength(2);
      } finally {
        restore();
      }
    });

    it("レビュー指摘の回帰: A 添付・B 読込中の送信は待たされ、B 読込後に送って通信失敗しても A と B の両方を戻す", async () => {
      const user = userEvent.setup();
      vi.mocked(api.editStream).mockRejectedValue(new Error("network down"));
      const { held, restore } = holdReading("b.png");
      try {
        render(<Chat selected={descriptor} hasKey />);
        await attach(user, imageFile("a.png"));
        await screen.findByAltText("添付画像 1: a.png");
        await attach(user, imageFile("b.png"));
        await waitFor(() => expect(held.release).not.toBeNull());
        const textbox = screen.getByRole("textbox", { name: "編集指示" });
        await user.type(textbox, "直して");
        fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
        expect(api.editStream).not.toHaveBeenCalled();

        held.release!();
        await screen.findByAltText("添付画像 2: b.png");
        const sendButton = screen.getByRole("button", { name: /差分を生成/ }) as HTMLButtonElement;
        await waitFor(() => expect(sendButton.disabled).toBe(false));
        await user.click(sendButton);
        expect(await screen.findByText("✗ network down")).not.toBeNull();
        const sent = vi.mocked(api.editStream).mock.calls[0][0] as { images?: unknown[] };
        expect(sent.images).toHaveLength(2);
        // 失敗後の復元で B が消えない(A・B とも入力欄へ戻る)
        expect(screen.getByAltText("添付画像 1: a.png")).not.toBeNull();
        expect(screen.getByAltText("添付画像 2: b.png")).not.toBeNull();
        expect(screen.getAllByRole("img")).toHaveLength(2);
        expect((textbox as HTMLTextAreaElement).value).toBe("直して");
      } finally {
        restore();
      }
    });
  });

  it("生成が失敗したら指示文と画像を入力欄へ戻す(再送できる)", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue({ ok: false, error: "変更が生成されませんでした" });
    render(<Chat selected={descriptor} hasKey />);
    await attach(user, imageFile("keep.png"));
    await screen.findByAltText("添付画像 1: keep.png");
    await sendText(user, "直して");
    await waitFor(() =>
      expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("直して")
    );
    expect(await screen.findByAltText("添付画像 1: keep.png")).not.toBeNull();
  });

  it("通信エラーでも画像を入力欄へ戻す", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockRejectedValue(new Error("network down"));
    render(<Chat selected={descriptor} hasKey />);
    await attach(user, imageFile("keep.png"));
    await screen.findByAltText("添付画像 1: keep.png");
    await sendText(user, "直して");
    expect(await screen.findByText("✗ network down")).not.toBeNull();
    expect(screen.getByAltText("添付画像 1: keep.png")).not.toBeNull();
  });

  it("候補選択(editCandidate)にも直前の指示の画像を渡す", async () => {
    const user = userEvent.setup();
    const candidate = { file: "src/App.tsx", line: 3, preview: "const x = 1" };
    vi.mocked(api.editStream).mockResolvedValue({ ok: false, candidates: [candidate] });
    vi.mocked(api.editCandidate).mockResolvedValue(single);
    render(<Chat selected={descriptor} hasKey root="/a" />);
    await attach(user, imageFile("ref.png"));
    await screen.findByAltText("添付画像 1: ref.png");
    await sendText(user, "赤く");
    await user.click(await screen.findByRole("button", { name: /const x = 1/ }));
    expect(api.editCandidate).toHaveBeenCalledWith(
      candidate,
      descriptor,
      "赤く",
      undefined,
      expect.any(AbortSignal),
      "/a",
      [{ mediaType: "image/png", data: "AQEBAQEBAQE=" }]
    );
  });

  it("画像付き送信 → 候補選択 → editCandidate 失敗時に指示文と画像の両方を入力欄へ戻す", async () => {
    const user = userEvent.setup();
    const candidate = { file: "src/App.tsx", line: 3, preview: "const x = 1" };
    vi.mocked(api.editStream).mockResolvedValue({ ok: false, candidates: [candidate] });
    vi.mocked(api.editCandidate).mockResolvedValue({ ok: false, error: "生成失敗" });
    render(<Chat selected={descriptor} hasKey root="/a" />);
    await attach(user, imageFile("ref.png"));
    await screen.findByAltText("添付画像 1: ref.png");
    await sendText(user, "赤く");
    await user.click(await screen.findByRole("button", { name: /const x = 1/ }));
    expect(await screen.findByText("✗ 生成失敗")).not.toBeNull();
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("赤く");
    expect(screen.getByAltText("添付画像 1: ref.png")).not.toBeNull();
    expect(screen.getAllByAltText(/^添付画像/)).toHaveLength(1);
  });

  it("候補選択の editCandidate が例外で失敗しても指示文と画像を入力欄へ戻す", async () => {
    const user = userEvent.setup();
    const candidate = { file: "src/App.tsx", line: 3, preview: "const x = 1" };
    vi.mocked(api.editStream).mockResolvedValue({ ok: false, candidates: [candidate] });
    vi.mocked(api.editCandidate).mockRejectedValue(new Error("network down"));
    render(<Chat selected={descriptor} hasKey root="/a" />);
    await attach(user, imageFile("ref.png"));
    await screen.findByAltText("添付画像 1: ref.png");
    await sendText(user, "赤く");
    await user.click(await screen.findByRole("button", { name: /const x = 1/ }));
    expect(await screen.findByText("✗ network down")).not.toBeNull();
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("赤く");
    expect(screen.getByAltText("添付画像 1: ref.png")).not.toBeNull();
  });

  it("画像添付 → 候補選択で通信例外 → 復元画像を削除 → 候補再選択で、削除済み画像が送信されない", async () => {
    const user = userEvent.setup();
    const candidate = { file: "src/App.tsx", line: 3, preview: "const x = 1" };
    vi.mocked(api.editStream).mockResolvedValue({ ok: false, candidates: [candidate] });
    vi.mocked(api.editCandidate)
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(single);
    render(<Chat selected={descriptor} hasKey root="/a" />);
    await attach(user, imageFile("ref.png"));
    await screen.findByAltText("添付画像 1: ref.png");
    await sendText(user, "赤く");
    const pick = await screen.findByRole("button", { name: /const x = 1/ });
    await user.click(pick);
    expect(await screen.findByText("✗ network down")).not.toBeNull();
    // 復元された画像を削除する
    await user.click(screen.getByRole("button", { name: "添付画像 1(ref.png)を削除" }));
    expect(screen.queryAllByAltText(/^添付画像/)).toHaveLength(0);
    // 候補を再選択しても、削除済みの画像は送らない
    await user.click(screen.getByRole("button", { name: /const x = 1/ }));
    await waitFor(() => expect(api.editCandidate).toHaveBeenCalledTimes(2));
    const args = vi.mocked(api.editCandidate).mock.calls[1];
    expect(args.slice(0, 3)).toEqual([candidate, descriptor, "赤く"]);
    expect(args[6]).toBeUndefined();
    expect(JSON.stringify(args)).not.toContain("AQEBAQEBAQE=");
  });

  describe("画面スクショ", () => {
    const frame = (dataBase64: string, mimeType: "image/png" | "image/jpeg" = "image/png") => ({
      ok: true,
      frame: { mimeType, dataBase64, width: 10, height: 10, capturedAt: 1 },
    });

    it("StreamPreview 未接続ではボタンを出さない", () => {
      render(<Chat selected={descriptor} hasKey />);
      expect(screen.queryByRole("button", { name: /画面スクショ/ })).toBeNull();
    });

    it("接続中はボタンが出て、現在フレームを添付できる", async () => {
      const user = userEvent.setup();
      vi.mocked(api.streamFrame).mockResolvedValue(frame("iVBORw0KGgo="));
      vi.mocked(api.editStream).mockResolvedValue(single);
      render(<Chat selected={descriptor} hasKey streamConnected />);
      await user.click(screen.getByRole("button", { name: "画面スクショを添付" }));
      expect(await screen.findByAltText("添付画像 1: 画面スクショ")).not.toBeNull();
      await sendText(user, "この画面を直して");
      expect(vi.mocked(api.editStream).mock.calls[0][0]).toMatchObject({
        images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
      });
    });

    it("フレームが 1 MiB を超え、縮小もできないときは日本語でエラー表示する", async () => {
      const user = userEvent.setup();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        vi.mocked(api.streamFrame).mockResolvedValue(frame(b64(MIB + 1)));
        render(<Chat selected={descriptor} hasKey streamConnected />);
        await user.click(screen.getByRole("button", { name: "画面スクショを添付" }));
        await vi.advanceTimersByTimeAsync(5000);
        expect((await screen.findByRole("alert")).textContent).toContain("画面スクショが大きすぎる");
        expect(screen.queryByRole("list", { name: "添付画像" })).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("フレーム取得に失敗したらエラーを表示する", async () => {
      const user = userEvent.setup();
      vi.mocked(api.streamFrame).mockRejectedValue(new Error("接続が切れました"));
      render(<Chat selected={descriptor} hasKey streamConnected />);
      await user.click(screen.getByRole("button", { name: "画面スクショを添付" }));
      expect((await screen.findByRole("alert")).textContent).toContain(
        "画面スクショを取得できませんでした: 接続が切れました"
      );
    });

    it("3 枚添付済みならスクショボタンも無効", async () => {
      render(<Chat selected={descriptor} hasKey streamConnected />);
      fireEvent.change(fileInput(), {
        target: { files: [imageFile("1.png"), imageFile("2.png"), imageFile("3.png")] },
      });
      await screen.findByAltText("添付画像 3: 3.png");
      expect((screen.getByRole("button", { name: "画面スクショを添付" }) as HTMLButtonElement).disabled).toBe(true);
    });
  });
});

describe("Chat ファイル直接指定 (2-B)", () => {
  async function pickFiles(user: ReturnType<typeof userEvent.setup>, ...names: string[]) {
    await user.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
    for (const name of names) await user.click(await screen.findByRole("option", { name }));
  }

  it("要素未選択で、ファイルを選ぶまで入力欄は無効。選ぶと有効になる", async () => {
    const user = userEvent.setup();
    render(<Chat selected={null} hasKey />);
    const textarea = screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(textarea.placeholder).toBe("先に要素を選択、またはファイルを指定");
    await pickFiles(user, "src/App.tsx");
    expect(textarea.disabled).toBe(false);
    expect(textarea.placeholder).toContain("指定したファイル");
  });

  it("descriptor なしで targetFiles を送り、提案対象にファイル名を出す", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(single);
    render(<Chat selected={null} hasKey root="/proj" />);
    await pickFiles(user, "src/App.tsx");
    await user.keyboard("{Escape}");
    await sendText(user, "見出しを大きく");
    expect(api.editStream).toHaveBeenCalledWith(
      { targetFiles: ["src/App.tsx"], instruction: "見出しを大きく", expectedRoot: "/proj" },
      expect.any(Object),
      expect.any(Object)
    );
    expect(vi.mocked(api.editStream).mock.calls[0][0]).not.toHaveProperty("descriptor");
    expect(await screen.findByText(/提案対象:/)).not.toBeNull();
    expect(screen.getByText(/提案対象:/).textContent).toContain("src/App.tsx");
    expect(screen.getByRole("button", { name: "承認して適用" })).not.toBeNull();
  });

  it("要素を選択しても指定した targetFiles を一緒に送る", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(single);
    const { rerender } = render(<Chat selected={null} hasKey />);
    await pickFiles(user, "src/App.tsx");
    await user.keyboard("{Escape}");
    rerender(<Chat selected={descriptor} hasKey />);
    expect(screen.getByRole("button", { name: /ファイルを直接指定/ })).toHaveProperty("disabled", false);
    await sendText(user, "赤く");
    const body = vi.mocked(api.editStream).mock.calls[0][0];
    expect(body).toMatchObject({ descriptor });
    expect(body.targetFiles).toEqual(["src/App.tsx"]);
  });

  it("画像つきでもファイル直接指定で送れる", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(single);
    render(<Chat selected={null} hasKey />);
    await pickFiles(user, "src/styles.css");
    await user.keyboard("{Escape}");
    await attach(user, imageFile("ref.png"));
    await screen.findByAltText("添付画像 1: ref.png");
    await sendText(user, "この配色で");
    expect(vi.mocked(api.editStream).mock.calls[0][0]).toMatchObject({
      targetFiles: ["src/styles.css"],
      images: [{ mediaType: "image/png", data: "AQEBAQEBAQE=" }],
    });
  });

  it("同じ 1 ファイルへの続けての指示は previousProposalId で追い込み、ファイルが変われば付けない", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue(single);
    render(<Chat selected={null} hasKey />);
    await pickFiles(user, "src/App.tsx");
    await user.keyboard("{Escape}");
    await sendText(user, "もっと大きく");
    await screen.findByRole("button", { name: "承認して適用" });
    await sendText(user, "さらに");
    expect(vi.mocked(api.editStream).mock.calls[1][0]).toMatchObject({
      targetFiles: ["src/App.tsx"],
      previousProposalId: "p1",
    });
    await screen.findByRole("button", { name: "承認して適用" });

    await user.click(screen.getByRole("button", { name: /ファイルを直接指定/ }));
    await user.click(await screen.findByRole("option", { name: "README.md" }));
    await user.keyboard("{Escape}");
    await sendText(user, "別の変更");
    expect(vi.mocked(api.editStream).mock.calls[2][0]).not.toHaveProperty("previousProposalId");
  });

  describe("複数ファイル提案", () => {
    async function proposeMulti(user: ReturnType<typeof userEvent.setup>, root = "/proj") {
      vi.mocked(api.editStream).mockResolvedValue(multi);
      render(<Chat selected={null} hasKey root={root} />);
      await pickFiles(user, "src/App.tsx", "src/styles.css");
      await user.keyboard("{Escape}");
      await sendText(user, "配色を統一");
      await screen.findByRole("tablist", { name: "変更ファイル" });
    }

    it("2 ファイルの targetFiles を送り、タブでファイルごとの差分を確認できる", async () => {
      const user = userEvent.setup();
      await proposeMulti(user);
      expect(vi.mocked(api.editStream).mock.calls[0][0]).toMatchObject({
        targetFiles: ["src/App.tsx", "src/styles.css"],
      });
      expect(screen.getByText(/提案対象:/).textContent).toContain("src/App.tsx, src/styles.css");
      const tabs = screen.getAllByRole("tab");
      expect(tabs).toHaveLength(2);
      expect(screen.getByRole("tabpanel").textContent).toContain("+A");
      await user.click(tabs[1]);
      expect(screen.getByRole("tabpanel").textContent).toContain("+B");
    });

    it("一括 Apply → 一括 Undo → 一括 Redo。ログに全ファイル名を出す", async () => {
      const user = userEvent.setup();
      vi.mocked(api.applyEdit).mockResolvedValue({
        ok: true,
        relFile: "src/App.tsx",
        relFiles: ["src/App.tsx", "src/styles.css"],
        undoDepth: 1,
      });
      vi.mocked(api.undoEdit).mockResolvedValue({
        ok: true,
        relFile: "src/App.tsx",
        relFiles: ["src/App.tsx", "src/styles.css"],
        undoDepth: 0,
        redoDepth: 1,
      });
      vi.mocked(api.redoEdit).mockResolvedValue({
        ok: true,
        relFile: "src/App.tsx",
        relFiles: ["src/App.tsx", "src/styles.css"],
        undoDepth: 1,
        redoDepth: 0,
      });
      await proposeMulti(user);

      await user.click(screen.getByRole("button", { name: "全 2 ファイルを承認して適用" }));
      expect(api.applyEdit).toHaveBeenCalledWith("m1", "/proj");
      const log = screen.getByRole("log");
      await waitFor(() =>
        expect(log.textContent).toContain("✓ src/App.tsx, src/styles.css に適用しました")
      );
      expect(screen.queryByRole("tablist")).toBeNull();

      await user.click(await screen.findByRole("button", { name: /undo/ }));
      await waitFor(() =>
        expect(log.textContent).toContain("↩ src/App.tsx, src/styles.css を元に戻しました")
      );
      await user.click(await screen.findByRole("button", { name: /redo/ }));
      await waitFor(() =>
        expect(log.textContent).toContain("↪ src/App.tsx, src/styles.css をやり直しました")
      );
    });

    it("すべて却下で 1 回の reject になり、提案が消える", async () => {
      const user = userEvent.setup();
      vi.mocked(api.rejectEdit).mockResolvedValue({ ok: true });
      await proposeMulti(user);
      await user.click(screen.getByRole("button", { name: "すべて却下" }));
      expect(api.rejectEdit).toHaveBeenCalledTimes(1);
      expect(api.rejectEdit).toHaveBeenCalledWith("m1", "/proj");
      await waitFor(() => expect(screen.queryByRole("tablist")).toBeNull());
    });

    it("Apply が stale で失敗したら提案を保持し、エラーを表示する(再提案できる)", async () => {
      const user = userEvent.setup();
      vi.mocked(api.applyEdit).mockResolvedValue({
        ok: false,
        error: "ファイルが変更されています。再提案してください。",
      });
      await proposeMulti(user);
      await user.click(screen.getByRole("button", { name: "全 2 ファイルを承認して適用" }));
      expect(await screen.findByText("✗ ファイルが変更されています。再提案してください。")).not.toBeNull();
      expect(screen.getByRole("tablist")).not.toBeNull();
    });

    it("複数ファイル提案への続けての指示は previousProposalId を付けずに再提案する", async () => {
      const user = userEvent.setup();
      await proposeMulti(user);
      await user.type(screen.getByRole("textbox", { name: "編集指示" }), "もう少し");
      await user.click(screen.getByRole("button", { name: /差分を生成/ }));
      await waitFor(() => expect(api.editStream).toHaveBeenCalledTimes(2));
      expect(vi.mocked(api.editStream).mock.calls[1][0]).not.toHaveProperty("previousProposalId");
    });

    it("Cmd+Enter(入力欄の外)で複数ファイル提案を適用できる", async () => {
      const user = userEvent.setup();
      vi.mocked(api.applyEdit).mockResolvedValue({ ok: true, relFile: "src/App.tsx", relFiles: ["src/App.tsx", "src/styles.css"], undoDepth: 1 });
      await proposeMulti(user);
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
      await waitFor(() => expect(api.applyEdit).toHaveBeenCalledWith("m1", "/proj"));
    });
  });

  it("ファイル指定時のサーバエラー(保護パスなど)は日本語のまま表示し、指示文を戻す", async () => {
    const user = userEvent.setup();
    vi.mocked(api.editStream).mockResolvedValue({
      ok: false,
      error: ".git・node_modules・隠しファイルは編集できません",
    });
    render(<Chat selected={null} hasKey />);
    await pickFiles(user, "src/App.tsx");
    await user.keyboard("{Escape}");
    await sendText(user, "x");
    expect(await screen.findByText(/✗ \.git・node_modules・隠しファイルは編集できません/)).not.toBeNull();
    expect((screen.getByRole("textbox", { name: "編集指示" }) as HTMLTextAreaElement).value).toBe("x");
    expect(within(screen.getByRole("list", { name: "指定したファイル" })).getByText("src/App.tsx")).not.toBeNull();
  });
});
