// @vitest-environment node
// Phase 2: 2-A 画像添付(Vision) / 2-B ファイル直接指定・複数ファイル提案・GET /api/project/files
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  statSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  api,
  __stores,
  EDIT_JSON_BODY_MAX_BYTES,
  JSON_BODY_MAX_BYTES,
  MAX_EDIT_FILE_BYTES,
  parseMultiFileOutput,
  withFileLock,
} from "./api.ts";
import { openProject, stopProject } from "../lib/state.ts";
import type { DomDescriptor } from "../lib/types.ts";

const claudeMock = vi.hoisted(() => {
  class TruncatedError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "TruncatedError";
    }
  }
  return { streamComplete: vi.fn(), TruncatedError };
});

const fsMock = vi.hoisted(() => ({
  actual: null as any,
  rename: vi.fn(),
  opendir: vi.fn(),
  open: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("../lib/claude.ts", async () => {
  const actual = await vi.importActual<typeof import("../lib/claude.ts")>(
    "../lib/claude.ts"
  );
  return {
    streamComplete: claudeMock.streamComplete,
    complete: vi.fn(),
    hasKey: () => true,
    stripCodeFence: actual.stripCodeFence,
    TruncatedError: claudeMock.TruncatedError,
  };
});

// stopProject() はセッション(root)を残すため、「未オープン」は getRoot を差し替えて再現する
const stateMock = vi.hoisted(() => ({ forceNoRoot: false }));
vi.mock("../lib/state.ts", async () => {
  const actual = await vi.importActual<typeof import("../lib/state.ts")>("../lib/state.ts");
  return {
    ...actual,
    getRoot: () => (stateMock.forceNoRoot ? null : actual.getRoot()),
  };
});

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<any>("node:fs/promises");
  fsMock.actual = actual;
  fsMock.rename.mockImplementation((...args: any[]) => actual.rename(...args));
  fsMock.opendir.mockImplementation((...args: any[]) => actual.opendir(...args));
  fsMock.open.mockImplementation((...args: any[]) => actual.open(...args));
  fsMock.writeFile.mockImplementation((...args: any[]) => actual.writeFile(...args));
  return {
    ...actual,
    rename: fsMock.rename,
    opendir: fsMock.opendir,
    open: fsMock.open,
    writeFile: fsMock.writeFile,
  };
});

const app = new Hono();
app.route("/api", api);

type Json = Record<string, any>;

const A_SRC = "export const A = 1;\n";
const B_SRC = ".b { color: red; }\n";
const C_SRC = "export const c = 3;\n";
const A_EDIT = "export const A = 2;\n";
const B_EDIT = ".b { color: blue; }\n";

let root: string;
let fileA: string;
let fileB: string;
let fileC: string;
const extraDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  extraDirs.push(dir);
  return dir;
}

async function postJson(path: string, body: unknown): Promise<{ res: Response; body: Json }> {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { res, body: (await res.json()) as Json };
}

async function getJson(path: string): Promise<{ res: Response; body: Json }> {
  const res = await app.request(path);
  return { res, body: (await res.json()) as Json };
}

async function postSse(path: string, body: unknown) {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const events = [...text.matchAll(/^data: ?(.*)$/gm)].map((m) => JSON.parse(m[1]));
  return { res, text, events };
}

const block = (path: string, content: string) =>
  `<<<UIM_FILE path="${path}">>>\n${content}\n<<<END_UIM_FILE>>>`;

function descriptorFor(fileName: string): DomDescriptor {
  return {
    tag: "button",
    id: "save-button",
    classes: ["primary-action"],
    attrs: { id: "save-button" },
    textSnippet: "Save",
    domPath: "#save-button",
    source: { fileName, lineNumber: 1, columnNumber: 1 },
  };
}

const lastPrompt = (): string => claudeMock.streamComplete.mock.calls.at(-1)![0];
const lastOpts = (): Json => claudeMock.streamComplete.mock.calls.at(-1)![1];

beforeEach(async () => {
  stateMock.forceNoRoot = false;
  claudeMock.streamComplete.mockReset();
  fsMock.rename.mockReset();
  fsMock.rename.mockImplementation((...args: any[]) => fsMock.actual.rename(...args));
  fsMock.opendir.mockReset();
  fsMock.opendir.mockImplementation((...args: any[]) => fsMock.actual.opendir(...args));
  fsMock.open.mockReset();
  fsMock.open.mockImplementation((...args: any[]) => fsMock.actual.open(...args));
  fsMock.writeFile.mockReset();
  fsMock.writeFile.mockImplementation((...args: any[]) => fsMock.actual.writeFile(...args));
  __stores.proposalStore.clear();
  __stores.undoStack.splice(0);
  __stores.redoStack.splice(0);
  __stores.historyLog.splice(0);
  __stores.inFlight.clear();

  root = mkTmp("uim-phase2-");
  mkdirSync(join(root, "src"), { recursive: true });
  fileA = join(root, "src", "App.tsx");
  fileB = join(root, "src", "styles.css");
  fileC = join(root, "src", "util.ts");
  writeFileSync(fileA, A_SRC, "utf8");
  writeFileSync(fileB, B_SRC, "utf8");
  writeFileSync(fileC, C_SRC, "utf8");
  await openProject(root, { command: "echo test-server-ready" });
});

afterEach(async () => {
  stateMock.forceNoRoot = false;
  __stores.proposalStore.clear();
  __stores.undoStack.splice(0);
  __stores.redoStack.splice(0);
  __stores.historyLog.splice(0);
  __stores.inFlight.clear();
  await stopProject();
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64");
const image = (data = "iVBORw0KGgo=", mediaType = "image/png") => ({ mediaType, data });

// ===========================================================================
// 2-A 画像添付
// ===========================================================================
describe("2-A 画像添付 (Vision)", () => {
  const edit = (extra: Json) =>
    postJson("/api/edit", {
      descriptor: descriptorFor(fileA),
      instruction: "見た目を参考画像に寄せて",
      ...extra,
    });

  it("画像なしの編集は従来どおり opts に images を付けない", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { res, body } = await edit({});
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(lastOpts()).not.toHaveProperty("images");
    expect(lastPrompt()).not.toContain("添付画像");
  });

  it("/edit: 画像を streamComplete の images として渡し、プロンプトに画像の注意書きを足す", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const images = [image(), image("/9j/4AAQ", "image/jpeg")];
    const { res, body } = await edit({ images });
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(lastOpts().images).toEqual(images);
    expect(lastPrompt()).toContain("添付画像");
    expect(lastPrompt()).toContain("2 枚");
  });

  it("/edit/stream: 画像を同様に渡す", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const images = [image()];
    const { res, events } = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(fileA),
      instruction: "参考画像どおりに",
      images,
    });
    expect(res.status).toBe(200);
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
    expect(lastOpts().images).toEqual(images);
  });

  it("/edit/candidate: 画像を同様に渡す", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const images = [image("R0lGODlh", "image/gif")];
    const { res, body } = await postJson("/api/edit/candidate", {
      file: fileA,
      line: 1,
      instruction: "参考画像どおりに",
      images,
    });
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(lastOpts().images).toEqual(images);
  });

  it("上限ちょうど(3 枚・合計 1.5 MiB)は通す。body は通常の JSON 上限を超えても受け付ける", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const each = (1536 * 1024) / 3;
    const images = [image(b64(each)), image(b64(each)), image(b64(each))];
    const raw = JSON.stringify({
      descriptor: descriptorFor(fileA),
      instruction: "x",
      images,
    });
    expect(Buffer.byteLength(raw)).toBeGreaterThan(JSON_BODY_MAX_BYTES);
    expect(Buffer.byteLength(raw)).toBeLessThan(EDIT_JSON_BODY_MAX_BYTES);
    const { res, body } = await postJson("/api/edit", JSON.parse(raw));
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(lastOpts().images).toHaveLength(3);
  });

  const invalidCases: Array<[string, unknown, RegExp]> = [
    ["4 枚", [image(), image(), image(), image()], /3 枚まで/],
    ["配列でない", "abc", /配列/],
    ["許可外の MIME", [image("QUJD", "image/svg+xml")], /PNG \/ JPEG \/ WebP \/ GIF/],
    ["data: 接頭辞付き", [image("data:image/png;base64,QUJD")], /base64/],
    ["base64 でない文字", [image("not base64!!")], /base64/],
    ["長さが 4 の倍数でない", [image("QUJDR")], /base64/],
    ["空 data", [image("")], /データが空/],
    ["1 枚が 1 MiB 超", [image(b64(1024 * 1024 + 1))], /1 枚/],
    [
      "合計が 1.5 MiB 超",
      [image(b64(800 * 1024)), image(b64(800 * 1024))],
      /合計/,
    ],
  ];

  it.each(invalidCases)("/edit は不正な画像(%s)を 400 で拒否し生成を呼ばない", async (_name, images, message) => {
    const { res, body } = await edit({ images });
    expect(res.status).toBe(400);
    expect(body.error).toMatch(message);
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it.each(invalidCases)("/edit/stream は不正な画像(%s)をストリーム開始前の JSON 400 で拒否する", async (_name, images, message) => {
    const res = await app.request("/api/edit/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        descriptor: descriptorFor(fileA),
        instruction: "x",
        images,
      }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as Json).error).toMatch(message);
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it.each(invalidCases)("/edit/candidate は不正な画像(%s)を 400 で拒否する", async (_name, images, message) => {
    const { res, body } = await postJson("/api/edit/candidate", {
      file: fileA,
      instruction: "x",
      images,
    });
    expect(res.status).toBe(400);
    expect(body.error).toMatch(message);
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("画像を除いた本文が 2 MiB を超えれば 413(画像分の上乗せで大きな本文を通さない)", async () => {
    const { res, body } = await postJson("/api/edit", {
      descriptor: descriptorFor(fileA),
      instruction: "x".repeat(JSON_BODY_MAX_BYTES),
      images: [image()],
    });
    expect(res.status).toBe(413);
    expect(body.error).toContain("JSON body が大きすぎます");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("本文が画像分を含めた読み取り上限を超えても 413", async () => {
    const res = await app.request("/api/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"instruction":"${"x".repeat(EDIT_JSON_BODY_MAX_BYTES)}"}`,
    });
    expect(res.status).toBe(413);
  });
});

// ===========================================================================
// 2-B GET /api/project/files
// ===========================================================================
describe("2-B GET /api/project/files", () => {
  it("プロジェクト未オープンなら 400", async () => {
    stateMock.forceNoRoot = true;
    const { res, body } = await getJson("/api/project/files");
    expect(res.status).toBe(400);
    expect(body.error).toBe("プロジェクト未オープン");
  });

  it("expectedRoot が現在のプロジェクトと違えば 409", async () => {
    const { res } = await getJson(
      `/api/project/files?expectedRoot=${encodeURIComponent(join(root, "other"))}`
    );
    expect(res.status).toBe(409);
    const ok = await getJson(`/api/project/files?expectedRoot=${encodeURIComponent(root)}`);
    expect(ok.res.status).toBe(200);
  });

  it("相対パスをソートして返し、保護・生成物ディレクトリと隠し要素を含めない", async () => {
    mkdirSync(join(root, "src", "components"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, "dist"), { recursive: true });
    mkdirSync(join(root, "build"), { recursive: true });
    mkdirSync(join(root, "src", ".cache"), { recursive: true });
    mkdirSync(join(root, "packages", "ui", "node_modules", "x"), { recursive: true });
    writeFileSync(join(root, "src", "components", "Button.tsx"), "x", "utf8");
    writeFileSync(join(root, "src", "a-b.ts"), "x", "utf8");
    writeFileSync(join(root, "README.md"), "x", "utf8");
    writeFileSync(join(root, ".env"), "SECRET=1", "utf8");
    writeFileSync(join(root, ".gitignore"), "x", "utf8");
    writeFileSync(join(root, ".git", "config"), "x", "utf8");
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "x", "utf8");
    writeFileSync(join(root, "dist", "out.js"), "x", "utf8");
    writeFileSync(join(root, "build", "out.js"), "x", "utf8");
    writeFileSync(join(root, "src", ".cache", "t.ts"), "x", "utf8");
    writeFileSync(join(root, "packages", "ui", "node_modules", "x", "i.js"), "x", "utf8");
    writeFileSync(join(root, "packages", "ui", "index.ts"), "x", "utf8");

    const { res, body } = await getJson("/api/project/files");
    expect(res.status).toBe(200);
    expect(body.files).toEqual([
      "README.md",
      "packages/ui/index.ts",
      "src/App.tsx",
      "src/a-b.ts",
      "src/components/Button.tsx",
      "src/styles.css",
      "src/util.ts",
    ]);
    expect(body.files).toEqual([...body.files].sort());
    expect(body.truncated).toBe(false);
    expect(JSON.stringify(body)).not.toContain(root);
  });

  it("最大 500 件で打ち切り、truncated を返す(ソート順の先頭 500 件)", async () => {
    mkdirSync(join(root, "many"), { recursive: true });
    for (let i = 0; i < 520; i++) {
      writeFileSync(join(root, "many", `f${String(i).padStart(3, "0")}.txt`), "x", "utf8");
    }
    const { body } = await getJson("/api/project/files");
    expect(body.files).toHaveLength(500);
    expect(body.truncated).toBe(true);
    expect(body.files).toEqual([...body.files].sort());
    // "many/" は "src/" より前なので、先頭は many 配下
    expect(body.files[0]).toBe("many/f000.txt");
    expect(body.files).not.toContain("src/App.tsx");
  });

  it("q で相対パスを部分一致(大小無視)で絞り込む。上限は絞り込み後に適用する", async () => {
    mkdirSync(join(root, "many"), { recursive: true });
    for (let i = 0; i < 520; i++) {
      writeFileSync(join(root, "many", `f${String(i).padStart(3, "0")}.txt`), "x", "utf8");
    }
    const { body } = await getJson("/api/project/files?q=APP.TSX");
    expect(body.files).toEqual(["src/App.tsx"]);
    expect(body.truncated).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "symlink(root 外・root 内・ディレクトリ)は一覧に含めない",
    async () => {
      const outside = mkTmp("uim-phase2-outside-");
      writeFileSync(join(outside, "secret.txt"), "TOP SECRET", "utf8");
      mkdirSync(join(outside, "dir"), { recursive: true });
      writeFileSync(join(outside, "dir", "in.txt"), "x", "utf8");
      symlinkSync(join(outside, "secret.txt"), join(root, "src", "link-out.txt"));
      symlinkSync(join(outside, "dir"), join(root, "link-dir"));
      symlinkSync(fileA, join(root, "src", "link-in.tsx"));
      symlinkSync(join(root, ".git-missing"), join(root, "src", "dangling.txt"));

      const { body } = await getJson("/api/project/files");
      expect(body.files).toEqual(["src/App.tsx", "src/styles.css", "src/util.ts"]);
      expect(JSON.stringify(body)).not.toContain("secret");
    }
  );

  it.skipIf(process.platform === "win32")("改行(\\n / \\r)を含むファイル名・ディレクトリ名は一覧に含めない", async () => {
    writeFileSync(join(root, "src", "a\nb.ts"), "x", "utf8");
    writeFileSync(join(root, "src", "a\rb.ts"), "x", "utf8");
    mkdirSync(join(root, "bad\ndir"), { recursive: true });
    writeFileSync(join(root, "bad\ndir", "in.ts"), "x", "utf8");

    const { body } = await getJson("/api/project/files");
    expect(body.files).toEqual(["src/App.tsx", "src/styles.css", "src/util.ts"]);
  });

  it.skipIf(process.platform === "win32")("FIFO などの非通常ファイルは含めない", async () => {
    const fifo = join(root, "src", "pipe");
    const made = spawnSync("mkfifo", [fifo]);
    if (made.status !== 0) return;
    const { body } = await getJson("/api/project/files");
    expect(body.files).not.toContain("src/pipe");
    expect(body.files).toContain("src/App.tsx");
  });

  it("/api/files 系のルートは作られていない", async () => {
    for (const path of ["/api/files", "/api/files/read", "/api/files/write"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
    }
  });
});

// ===========================================================================
// 2-B 直接ファイル指定(1 ファイル)
// ===========================================================================
describe("2-B ファイル直接指定 (単一ファイル)", () => {
  it("/edit: 既存の proposal 形式のまま返し(files は付かない)、要素情報を含まないプロンプトで生成する", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { res, body } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx"],
      instruction: "定数を 2 にして",
    });
    expect(res.status).toBe(200);
    expect(body).toEqual({
      ok: true,
      sentContext: { targetFiles: ["src/App.tsx"], attachedTokens: [], conventions: [], imageCount: 0, patchMode: false },
      validation: { ok: true, blocking: false, issues: [] },
      proposalId: expect.any(String),
      file: fileA,
      relFile: "src/App.tsx",
      confidence: "high",
      diff: expect.stringContaining("+export const A = 2;"),
      summary: "src/App.tsx の提案を生成しました。",
    });
    expect(lastPrompt()).toContain("# 対象ファイル: src/App.tsx");
    expect(lastPrompt()).toContain("定数を 2 にして");
    expect(lastPrompt()).not.toContain("選択された要素");
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
  });

  it("提案 → 適用 → undo → redo が従来どおり動く", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { body: proposal } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx"],
      instruction: "x",
    });
    const applied = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(applied.res.status).toBe(200);
    expect(applied.body).toMatchObject({ ok: true, relFile: "src/App.tsx", undoDepth: 1 });
    expect(applied.body).not.toHaveProperty("relFiles");
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(__stores.undoStack[0]).not.toHaveProperty("files");

    expect((await postJson("/api/edit/undo", {})).res.status).toBe(200);
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect((await postJson("/api/edit/redo", {})).res.status).toBe(200);
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
  });

  it.skipIf(process.platform === "win32")(
    "提案生成後に A を同一内容の別ファイル B への root 内 symlink に差し替えて Apply すると 409 で拒否し、B を書き換えない",
    async () => {
      claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
      const { body: proposal } = await postJson("/api/edit", {
        targetFiles: ["src/App.tsx"],
        instruction: "x",
      });
      expect(proposal.ok).toBe(true);
      // A と同一内容の別ファイル B を作り、A をそれへの symlink に差し替える(内容照合は通ってしまう)
      const other = join(root, "src", "Other.tsx");
      writeFileSync(other, A_SRC, "utf8");
      unlinkSync(fileA);
      symlinkSync(other, fileA);

      const applied = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
      expect(applied.res.status).toBe(409);
      expect(applied.body.error).toContain("実体が提案時と変わっている");
      expect(readFileSync(other, "utf8")).toBe(A_SRC);
      expect(__stores.undoStack).toHaveLength(0);
    }
  );

  it.skipIf(process.platform === "win32")(
    "適用後に A を同一内容の別ファイルへの symlink に差し替えると Undo / Redo も 409 で拒否し、差し替え先を書き換えない",
    async () => {
      claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
      const { body: proposal } = await postJson("/api/edit", {
        targetFiles: ["src/App.tsx"],
        instruction: "x",
      });
      expect((await postJson("/api/edit/apply", { proposalId: proposal.proposalId })).res.status).toBe(200);
      const other = join(root, "src", "Other.tsx");
      writeFileSync(other, A_EDIT, "utf8");
      unlinkSync(fileA);
      symlinkSync(other, fileA);
      const undo = await postJson("/api/edit/undo", {});
      expect(undo.res.status).toBe(409);
      expect(readFileSync(other, "utf8")).toBe(A_EDIT);

      // 元に戻して Undo してから、今度は Redo 前に差し替える
      unlinkSync(fileA);
      writeFileSync(fileA, A_EDIT, "utf8");
      expect((await postJson("/api/edit/undo", {})).res.status).toBe(200);
      writeFileSync(other, A_SRC, "utf8");
      unlinkSync(fileA);
      symlinkSync(other, fileA);
      const redo = await postJson("/api/edit/redo", {});
      expect(redo.res.status).toBe(409);
      expect(readFileSync(other, "utf8")).toBe(A_SRC);
    }
  );

  it("画像つきでも直接指定できる", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const images = [image()];
    const { body } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx"],
      instruction: "x",
      images,
    });
    expect(body.ok).toBe(true);
    expect(lastOpts().images).toEqual(images);
  });

  it("/edit/stream: generating ステージにファイル名を載せて結果を返す", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { res, events } = await postSse("/api/edit/stream", {
      targetFiles: ["src/App.tsx"],
      instruction: "x",
    });
    expect(res.status).toBe(200);
    expect(events).toContainEqual({ type: "stage", stage: "generating", file: "src/App.tsx" });
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true, relFile: "src/App.tsx" });
  });

  it("同じファイルへの追い込み(previousProposalId)も使える", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { body: first } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx"],
      instruction: "x",
    });
    claudeMock.streamComplete.mockResolvedValueOnce("export const A = 3;\n");
    const second = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx"],
      instruction: "もっと",
      previousProposalId: first.proposalId,
    });
    expect(second.body.ok).toBe(true);
    expect(lastPrompt()).toContain("export const A = 2;");
    expect(lastPrompt()).toContain("前回の指示を反映済み");
  });

  const rejected: Array<[string, Json, number, RegExp]> = [
    ["空配列", { targetFiles: [] }, 400, /1〜5 件/],
    ["6 件", { targetFiles: ["a", "b", "c", "d", "e", "f"] }, 400, /1〜5 件/],
    ["配列でない", { targetFiles: "src/App.tsx" }, 400, /配列/],
    ["文字列でない要素", { targetFiles: [1] }, 400, /配列/],
    ["空文字", { targetFiles: ["  "] }, 400, /不正/],
    ["NUL を含む", { targetFiles: ["src/App.tsx\u0000.png"] }, 400, /不正/],
    ["改行 \\n を含む", { targetFiles: ["a\nb.ts"] }, 400, /改行/],
    ["改行 \\r を含む", { targetFiles: ["a\rb.ts"] }, 400, /改行/],
    ["絶対パス", { targetFiles: ["/etc/passwd"] }, 400, /相対パス/],
    ["root の外", { targetFiles: ["../outside.txt"] }, 403, /範囲外/],
    ["隠しファイル", { targetFiles: [".env"] }, 403, /隠しファイル/],
    ["node_modules", { targetFiles: ["node_modules/x/index.js"] }, 403, /node_modules/],
    ["存在しない", { targetFiles: ["src/nope.tsx"] }, 404, /存在しません/],
    ["ディレクトリ", { targetFiles: ["src"] }, 400, /通常ファイル/],
    ["重複", { targetFiles: ["src/App.tsx", "./src/App.tsx"] }, 400, /重複/],
    ["files との併用", { targetFiles: ["src/App.tsx"], files: ["src/App.tsx"] }, 400, /同時/],
  ];

  it.each(rejected)("/edit は不正な targetFiles(%s)を拒否し生成を呼ばない", async (_name, extra, status, message) => {
    mkdirSync(join(root, "node_modules", "x"), { recursive: true });
    writeFileSync(join(root, "node_modules", "x", "index.js"), "x", "utf8");
    writeFileSync(join(root, ".env"), "SECRET=1", "utf8");
    const { res, body } = await postJson("/api/edit", { instruction: "x", ...extra });
    expect(res.status).toBe(status);
    expect(body.error).toMatch(message);
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("/edit/stream は targetFiles の形の不正をストリーム開始前の JSON 400 で返す", async () => {
    const res = await app.request("/api/edit/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instruction: "x", targetFiles: [] }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("/edit/stream は存在しない・保護対象のファイルを結果イベントのエラーで返す", async () => {
    writeFileSync(join(root, ".env"), "SECRET=1", "utf8");
    const { events } = await postSse("/api/edit/stream", {
      targetFiles: [".env"],
      instruction: "x",
    });
    expect(events.at(-1)).toMatchObject({ type: "result", ok: false });
    expect(events.at(-1).error).toContain("隠しファイル");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("root 外を指す symlink は 403", async () => {
    const outside = mkTmp("uim-phase2-outside-");
    writeFileSync(join(outside, "secret.txt"), "TOP SECRET", "utf8");
    symlinkSync(join(outside, "secret.txt"), join(root, "src", "link.txt"));
    const { res } = await postJson("/api/edit", {
      targetFiles: ["src/link.txt"],
      instruction: "x",
    });
    expect(res.status).toBe(403);
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("UTF-8 でないファイルは提案を作らずエラーを返す", async () => {
    writeFileSync(join(root, "src", "bin.dat"), Buffer.from([0xff, 0xfe, 0x00, 0xc3, 0x28]));
    const { res, body } = await postJson("/api/edit", {
      targetFiles: ["src/bin.dat"],
      instruction: "x",
    });
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: false, relFile: "src/bin.dat" });
    expect(body.error).toContain("UTF-8");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("要素指定(descriptor)の従来フローは targetFiles なしでそのまま動く", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { res, body } = await postJson("/api/edit", {
      descriptor: descriptorFor(fileA),
      instruction: "x",
    });
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("files");
    expect(lastPrompt()).toContain("選択された要素");
  });

  it("descriptor も targetFiles も無ければ従来どおり descriptor 必須の 400", async () => {
    const { res, body } = await postJson("/api/edit", { instruction: "x" });
    expect(res.status).toBe(400);
    expect(body.error).toBe("descriptor が必要です。");
  });
});

// ===========================================================================
// 2-B 複数ファイル提案
// ===========================================================================
describe("2-B 複数ファイル編集", () => {
  const targetFiles = ["src/App.tsx", "src/styles.css"];

  async function proposeMulti(output?: string): Promise<Json> {
    claudeMock.streamComplete.mockResolvedValueOnce(
      output ?? `${block("src/App.tsx", A_EDIT)}\n\n${block("src/styles.css", B_EDIT)}`
    );
    const { res, body } = await postJson("/api/edit", {
      targetFiles,
      instruction: "色と定数を変えて",
    });
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    return body;
  }

  it("ファイルごとの unified diff を files に載せ、file / diff は代表互換フィールドとして返す", async () => {
    const proposal = await proposeMulti();
    expect(proposal.files).toHaveLength(2);
    expect(proposal.files[0]).toEqual({
      file: "src/App.tsx",
      diff: expect.stringContaining("--- a/src/App.tsx\n+++ b/src/App.tsx"),
    });
    expect(proposal.files[0].diff).toContain("+export const A = 2;");
    expect(proposal.files[1].file).toBe("src/styles.css");
    expect(proposal.files[1].diff).toContain("+.b { color: blue; }");
    expect(proposal.file).toBe(fileA);
    expect(proposal.relFile).toBe("src/App.tsx");
    expect(proposal.confidence).toBe("high");
    expect(proposal.diff).toBe(proposal.files[0].diff + proposal.files[1].diff);
    // 提案の段階ではディスクを書かない
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);
  });

  it("プロンプトに区切り形式の指示と各ファイル全文を含める", async () => {
    await proposeMulti();
    const prompt = lastPrompt();
    expect(prompt).toContain('<<<UIM_FILE path="src/App.tsx">>>');
    expect(prompt).toContain('<<<UIM_FILE path="src/styles.css">>>');
    expect(prompt).toContain("<<<END_UIM_FILE>>>");
    expect(prompt).toContain(A_SRC.trimEnd());
    expect(prompt).toContain("色と定数を変えて");
  });

  it("前置き・コードフェンスが付いても区切りの内側だけを採用し、変更のないファイルは files に含めない", async () => {
    const proposal = await proposeMulti(
      `変更しました。\n\`\`\`\n${block("src/App.tsx", A_EDIT)}\n${block("src/styles.css", B_SRC)}\n\`\`\``
    );
    expect(proposal.files.map((f: Json) => f.file)).toEqual(["src/App.tsx"]);
    expect(proposal.relFile).toBe("src/App.tsx");
  });

  it("末尾改行・CRLF・BOM を元ファイルに合わせて保つ", async () => {
    writeFileSync(fileA, `﻿line1\r\nline2\r\n`, "utf8");
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", "line1\nLINE2")}\n${block("src/styles.css", B_EDIT)}`
    );
    const { body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(body.ok).toBe(true);
    const applied = await postJson("/api/edit/apply", { proposalId: body.proposalId });
    expect(applied.res.status).toBe(200);
    expect(readFileSync(fileA, "utf8")).toBe("﻿line1\r\nLINE2\r\n");
  });

  it("依頼外のパス・同一パスの重複・閉じ忘れ・区切り無し・空ファイルは提案にせず保存もしない", async () => {
    const bad = [
      block("src/util.ts", "export const c = 4;\n"),
      `${block("src/App.tsx", A_EDIT)}\n${block("src/App.tsx", A_EDIT)}`,
      `<<<UIM_FILE path="src/App.tsx">>>\n${A_EDIT}`,
      "変更点はありません",
      `${block("src/App.tsx", "")}`,
    ];
    for (const output of bad) {
      claudeMock.streamComplete.mockResolvedValueOnce(output);
      const { res, body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
      expect(res.status).toBe(200);
      expect(body.ok, output).toBe(false);
      expect(body.error).toEqual(expect.any(String));
    }
    expect(__stores.proposalStore.size).toBe(0);
  });

  it("全ファイルが無変更なら『変更が生成されませんでした』", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", A_SRC)}\n${block("src/styles.css", B_SRC)}`
    );
    const { body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(body.ok).toBe(false);
    expect(body.error).toContain("変更が生成されませんでした");
  });

  it("元ファイルが区切り文字列を含む・UTF-8 でない場合は生成せずエラー", async () => {
    writeFileSync(fileB, "<<<END_UIM_FILE>>>\n", "utf8");
    const marker = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(marker.body.ok).toBe(false);
    expect(marker.body.error).toContain("区切り");

    writeFileSync(fileB, Buffer.from([0xff, 0xfe, 0xc3, 0x28]));
    const binary = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(binary.body.ok).toBe(false);
    expect(binary.body.error).toContain("src/styles.css");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("出力が切り詰められたら提案にしない", async () => {
    claudeMock.streamComplete.mockRejectedValueOnce(new claudeMock.TruncatedError("cut"));
    const { body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(body.ok).toBe(false);
    expect(body.error).toContain("大きすぎ");
  });

  it("targetFiles のいずれかが保護対象・範囲外・未実在なら全体を拒否する", async () => {
    writeFileSync(join(root, ".env"), "SECRET=1", "utf8");
    for (const [paths, status] of [
      [["src/App.tsx", ".env"], 403],
      [["src/App.tsx", "../x.txt"], 403],
      [["src/App.tsx", "src/missing.ts"], 404],
    ] as const) {
      const { res } = await postJson("/api/edit", { targetFiles: paths, instruction: "x" });
      expect(res.status).toBe(status);
    }
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("/edit/stream でも複数ファイル提案を返す", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", A_EDIT)}\n${block("src/styles.css", B_EDIT)}`
    );
    const { events } = await postSse("/api/edit/stream", { targetFiles, instruction: "x" });
    expect(events).toContainEqual({
      type: "stage",
      stage: "generating",
      file: "src/App.tsx, src/styles.css",
    });
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true });
    expect(events.at(-1).files).toHaveLength(2);
  });

  it("一括 Apply → 一括 Undo → 一括 Redo(Undo エントリは 1 件、履歴も 1 件ずつ)", async () => {
    const proposal = await proposeMulti();
    const applied = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(applied.res.status).toBe(200);
    expect(applied.body).toMatchObject({
      ok: true,
      relFile: "src/App.tsx",
      relFiles: ["src/App.tsx", "src/styles.css"],
      undoDepth: 1,
    });
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(readFileSync(fileB, "utf8")).toBe(B_EDIT);
    expect(__stores.undoStack).toHaveLength(1);
    expect(__stores.undoStack[0].files).toHaveLength(2);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(false);

    const undone = await postJson("/api/edit/undo", {});
    expect(undone.res.status).toBe(200);
    expect(undone.body).toMatchObject({
      ok: true,
      relFiles: ["src/App.tsx", "src/styles.css"],
      undoDepth: 0,
      redoDepth: 1,
    });
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);

    const redone = await postJson("/api/edit/redo", {});
    expect(redone.res.status).toBe(200);
    expect(redone.body).toMatchObject({ ok: true, undoDepth: 1, redoDepth: 0 });
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(readFileSync(fileB, "utf8")).toBe(B_EDIT);

    const history = (await getJson("/api/edit/history")).body.history as Json[];
    expect(history.map((h) => h.kind)).toEqual(["redo", "undo", "apply"]);
    expect(history[2]).toMatchObject({
      relFile: "src/App.tsx ほか1件",
      relFiles: ["src/App.tsx", "src/styles.css"],
    });
    expect(readdirSync(join(root, "src")).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  it("適用前にいずれかのファイルが変更されていたら(stale)何も書かず 409、提案は残る", async () => {
    const proposal = await proposeMulti();
    writeFileSync(fileB, ".b { color: green; }\n", "utf8");
    const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(409);
    expect(body.error).toContain("ファイルが変更されています");
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(readFileSync(fileB, "utf8")).toBe(".b { color: green; }\n");
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.historyLog).toHaveLength(0);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(true);
    expect(__stores.inFlight.size).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "適用前に 1 ファイルが保護パスを指す symlink へ差し替わっていたら、全ファイルを書かずに 403",
    async () => {
      const proposal = await proposeMulti();
      writeFileSync(join(root, ".hidden-target"), B_SRC, "utf8");
      unlinkSync(fileB);
      symlinkSync(join(root, ".hidden-target"), fileB);
      const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
      expect(res.status).toBe(403);
      expect(body.error).toContain("隠しファイル");
      expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
      expect(readFileSync(join(root, ".hidden-target"), "utf8")).toBe(B_SRC);
      expect(__stores.undoStack).toHaveLength(0);
    }
  );

  it.skipIf(process.platform === "win32")(
    "適用前に 1 ファイルが同一内容の root 内別ファイルへの symlink へ差し替わっていたら、全ファイルを書かずに 409",
    async () => {
      const proposal = await proposeMulti();
      const other = join(root, "src", "other.css");
      writeFileSync(other, B_SRC, "utf8");
      unlinkSync(fileB);
      symlinkSync(other, fileB);
      const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
      expect(res.status).toBe(409);
      expect(body.error).toContain("実体が提案時と変わっている");
      expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
      expect(readFileSync(other, "utf8")).toBe(B_SRC);
      expect(__stores.undoStack).toHaveLength(0);
    }
  );

  it("2 ファイル目の書き込みが失敗したら、書き込み済みの 1 ファイル目をロールバックする", async () => {
    const proposal = await proposeMulti();
    fsMock.rename.mockImplementation((from: string, to: string) =>
      to === fileB
        ? Promise.reject(Object.assign(new Error("simulated"), { code: "EIO", syscall: "rename" }))
        : fsMock.actual.rename(from, to)
    );
    const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(500);
    expect(body.error).toContain("ファイルを書き込めませんでした");
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);
    expect(readdirSync(join(root, "src")).filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.historyLog).toHaveLength(0);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(true);
    expect(__stores.inFlight.size).toBe(0);

    // 障害が直れば同じ提案をそのまま適用できる
    fsMock.rename.mockImplementation((...args: any[]) => fsMock.actual.rename(...args));
    const retry = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(retry.res.status).toBe(200);
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(readFileSync(fileB, "utf8")).toBe(B_EDIT);
  });

  it("ロールバック自体も失敗したら、戻せなかったファイル名を示して 500", async () => {
    const proposal = await proposeMulti();
    let renamesOfA = 0;
    fsMock.rename.mockImplementation((from: string, to: string) => {
      if (to === fileB) return Promise.reject(new Error("write failed"));
      if (to === fileA && ++renamesOfA >= 2) return Promise.reject(new Error("revert failed"));
      return fsMock.actual.rename(from, to);
    });
    const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(500);
    expect(body.error).toContain("元に戻せませんでした");
    expect(body).toMatchObject({ code: "ROLLBACK_INCOMPLETE", ok: false });
    expect(body.error).toContain("src/App.tsx");
    expect(__stores.undoStack).toHaveLength(0);
  });

  it("Undo は適用後にいずれかのファイルが変更されていたら何も戻さず 409(Undo エントリは残る)", async () => {
    const proposal = await proposeMulti();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    writeFileSync(fileA, "edited by hand\n", "utf8");
    const { res, body } = await postJson("/api/edit/undo", {});
    expect(res.status).toBe(409);
    expect(body.error).toContain("取り消せません");
    expect(readFileSync(fileA, "utf8")).toBe("edited by hand\n");
    expect(readFileSync(fileB, "utf8")).toBe(B_EDIT);
    expect(__stores.undoStack).toHaveLength(1);
    expect(__stores.redoStack).toHaveLength(0);
  });

  it("Undo の途中書き込みが失敗したら、戻し済みのファイルを適用後の内容へ戻す", async () => {
    const proposal = await proposeMulti();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    fsMock.rename.mockImplementation((from: string, to: string) =>
      to === fileB
        ? Promise.reject(Object.assign(new Error("simulated"), { code: "EIO", syscall: "rename" }))
        : fsMock.actual.rename(from, to)
    );
    const { res } = await postJson("/api/edit/undo", {});
    expect(res.status).toBe(500);
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(readFileSync(fileB, "utf8")).toBe(B_EDIT);
    expect(__stores.undoStack).toHaveLength(1);
    expect(__stores.redoStack).toHaveLength(0);
  });

  it("Redo は取り消し後にファイルが変更されていたら何も書かず 409", async () => {
    const proposal = await proposeMulti();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    await postJson("/api/edit/undo", {});
    writeFileSync(fileB, "manual\n", "utf8");
    const { res, body } = await postJson("/api/edit/redo", {});
    expect(res.status).toBe(409);
    expect(body.error).toContain("やり直せません");
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(__stores.redoStack).toHaveLength(1);
  });

  it("新しい適用で Redo スタックは破棄される(単一ファイル適用でも同じ)", async () => {
    const proposal = await proposeMulti();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    await postJson("/api/edit/undo", {});
    expect(__stores.redoStack).toHaveLength(1);
    claudeMock.streamComplete.mockResolvedValueOnce("export const c = 4;\n");
    const single = await postJson("/api/edit", { targetFiles: ["src/util.ts"], instruction: "x" });
    await postJson("/api/edit/apply", { proposalId: single.body.proposalId });
    expect(__stores.redoStack).toHaveLength(0);
    expect(__stores.undoStack).toHaveLength(1);
  });

  it("却下(reject)で複数ファイル提案を破棄でき、ディスクは変わらない", async () => {
    const proposal = await proposeMulti();
    const { res } = await postJson("/api/edit/reject", { proposalId: proposal.proposalId });
    expect(res.status).toBe(200);
    expect(__stores.proposalStore.size).toBe(0);
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(existsSync(fileB)).toBe(true);
  });

  it("5 ファイルまで指定できる(同時に適用して 1 つの Undo で戻る)", async () => {
    const names = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"];
    for (const n of names) writeFileSync(join(root, "src", n), `${n}\n`, "utf8");
    claudeMock.streamComplete.mockResolvedValueOnce(
      names.map((n) => block(`src/${n}`, `${n} edited\n`)).join("\n")
    );
    const { body } = await postJson("/api/edit", {
      targetFiles: names.map((n) => `src/${n}`),
      instruction: "x",
    });
    expect(body.files).toHaveLength(5);
    await postJson("/api/edit/apply", { proposalId: body.proposalId });
    for (const n of names) expect(readFileSync(join(root, "src", n), "utf8")).toBe(`${n} edited\n`);
    await postJson("/api/edit/undo", {});
    for (const n of names) expect(readFileSync(join(root, "src", n), "utf8")).toBe(`${n}\n`);
  });

  it("サブディレクトリのファイルも相対パスで扱える", async () => {
    mkdirSync(join(root, "src", "ui"), { recursive: true });
    writeFileSync(join(root, "src", "ui", "Card.tsx"), "card\n", "utf8");
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/ui/Card.tsx", "card2\n")}\n${block("src/App.tsx", A_EDIT)}`
    );
    const { body } = await postJson("/api/edit", {
      targetFiles: ["src/ui/Card.tsx", "src/App.tsx"],
      instruction: "x",
    });
    expect(body.files.map((f: Json) => f.file)).toEqual(["src/ui/Card.tsx", "src/App.tsx"]);
    expect(dirname(body.file)).toBe(join(root, "src", "ui"));
  });
});

// ===========================================================================
// Phase 2 レビュー(BLOCK 8 件)の回帰テスト
// ===========================================================================
const hasMkfifo =
  process.platform !== "win32" && spawnSync("sh", ["-c", "command -v mkfifo"]).status === 0;

/** FIFO への差し替えで待たされる実装でもテスト自体が固まらないよう、応答を時間で見張る。 */
async function postJsonWithin(
  path: string,
  body: unknown,
  ms = 5000
): Promise<{ res: Response; body: Json }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      postJson(path, body),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${path} が ${ms}ms 以内に応答しませんでした`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function replaceWithFifo(file: string): void {
  unlinkSync(file);
  const made = spawnSync("mkfifo", [file]);
  if (made.status !== 0) throw new Error("mkfifo に失敗しました");
}

describe("Phase 2 レビュー指摘の回帰 (1) GET /api/project/files は巨大ディレクトリを走査上限で打ち切る", () => {
  it("opendir で 1 エントリずつ読み、総走査 5,000 件に達したらハンドルを閉じて打ち切る", async () => {
    const big = join(root, "big");
    mkdirSync(big, { recursive: true });
    for (let i = 0; i < 5600; i++) writeFileSync(join(big, `f${String(i).padStart(5, "0")}.txt`), "", "utf8");

    const stats = { reads: 0, closes: 0 };
    fsMock.opendir.mockImplementation(async (...args: any[]) => {
      const dir = await fsMock.actual.opendir(...args);
      if (String(args[0]) === big) {
        const read = dir.read.bind(dir);
        dir.read = async () => {
          const entry = await read();
          if (entry) stats.reads++;
          return entry;
        };
        const close = dir.close.bind(dir);
        dir.close = async () => {
          stats.closes++;
          return close();
        };
      }
      return dir;
    });

    const { res, body } = await getJson("/api/project/files");
    expect(res.status).toBe(200);
    expect(body.truncated).toBe(true);
    expect(body.files.length).toBeLessThanOrEqual(500);
    expect(body.files).toEqual([...body.files].sort());
    expect(body.files[0]).toBe("big/f00000.txt");
    // 上限(5,000)を 1 件超えた時点で読み取りをやめている(全 5,600 件は読まない)
    expect(stats.reads).toBeGreaterThan(0);
    expect(stats.reads).toBeLessThanOrEqual(5001);
    expect(stats.closes).toBeGreaterThanOrEqual(1);
  });

  it("上限内の小さなディレクトリは従来どおりソート済みで返す(truncated なし)", async () => {
    const { body } = await getJson("/api/project/files");
    expect(body.files).toEqual(["src/App.tsx", "src/styles.css", "src/util.ts"]);
    expect(body.truncated).toBe(false);
  });
});

describe("Phase 2 レビュー指摘の回帰 (2) targetFiles は trim せず、バックスラッシュは POSIX で区切りにしない", () => {
  it("空文字・空白だけの要素は 400", async () => {
    for (const bad of ["", "   ", "\t"]) {
      const { res } = await postJson("/api/edit", { targetFiles: [bad], instruction: "x" });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    '" a.ts" と "a.ts" が共存しても、指定した方(先頭に空白のある方)だけを編集する',
    async () => {
      writeFileSync(join(root, "src", " a.ts"), "SPACE\n", "utf8");
      writeFileSync(join(root, "src", "a.ts"), "PLAIN\n", "utf8");
      claudeMock.streamComplete.mockResolvedValueOnce("SPACE edited\n");
      const { body } = await postJson("/api/edit", { targetFiles: ["src/ a.ts"], instruction: "x" });
      expect(body.ok).toBe(true);
      expect(body.relFile).toBe("src/ a.ts");
      expect(lastPrompt()).toContain("SPACE");
      expect(lastPrompt()).not.toContain("PLAIN");
      const applied = await postJson("/api/edit/apply", { proposalId: body.proposalId });
      expect(applied.res.status).toBe(200);
      expect(readFileSync(join(root, "src", " a.ts"), "utf8")).toBe("SPACE edited\n");
      expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("PLAIN\n");
    }
  );

  it.skipIf(process.platform === "win32")(
    '複数指定でも " a.ts" と "a.ts" を別ファイルとして扱い、応答パスも trim しない',
    async () => {
      writeFileSync(join(root, "src", " a.ts"), "SPACE\n", "utf8");
      writeFileSync(join(root, "src", "a.ts"), "PLAIN\n", "utf8");
      claudeMock.streamComplete.mockResolvedValueOnce(
        `${block("src/ a.ts", "SPACE edited\n")}\n${block("src/a.ts", "PLAIN edited\n")}`
      );
      const { body } = await postJson("/api/edit", {
        targetFiles: ["src/ a.ts", "src/a.ts"],
        instruction: "x",
      });
      expect(body.ok).toBe(true);
      expect(body.files.map((f: Json) => f.file)).toEqual(["src/ a.ts", "src/a.ts"]);
      await postJson("/api/edit/apply", { proposalId: body.proposalId });
      expect(readFileSync(join(root, "src", " a.ts"), "utf8")).toBe("SPACE edited\n");
      expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("PLAIN edited\n");
    }
  );

  it.skipIf(process.platform === "win32")(
    '"a\\b.ts"(バックスラッシュを含むファイル名)と "a/b.ts" は衝突しない',
    async () => {
      mkdirSync(join(root, "src", "a"), { recursive: true });
      writeFileSync(join(root, "src", "a", "b.ts"), "SLASH\n", "utf8");
      writeFileSync(join(root, "src", "a\\b.ts"), "BACKSLASH\n", "utf8");
      claudeMock.streamComplete.mockResolvedValueOnce(
        `${block("src/a\\b.ts", "BACKSLASH edited\n")}\n${block("src/a/b.ts", "SLASH edited\n")}`
      );
      const { body } = await postJson("/api/edit", {
        targetFiles: ["src/a\\b.ts", "src/a/b.ts"],
        instruction: "x",
      });
      expect(body.ok).toBe(true);
      expect(body.files.map((f: Json) => f.file)).toEqual(["src/a\\b.ts", "src/a/b.ts"]);
      await postJson("/api/edit/apply", { proposalId: body.proposalId });
      expect(readFileSync(join(root, "src", "a\\b.ts"), "utf8")).toBe("BACKSLASH edited\n");
      expect(readFileSync(join(root, "src", "a", "b.ts"), "utf8")).toBe("SLASH edited\n");
    }
  );

  it("応答の開き区切りのパスは trim せず、先頭の ./ だけを許容する", () => {
    const parsed = parseMultiFileOutput(
      `<<<UIM_FILE path=" a.ts">>>\nx\n<<<END_UIM_FILE>>>\n<<<UIM_FILE path="./b.ts">>>\ny\n<<<END_UIM_FILE>>>`
    );
    expect(parsed).toEqual({
      ok: true,
      files: [
        { path: " a.ts", content: "x" },
        { path: "b.ts", content: "y" },
      ],
    });
  });
});

describe("Phase 2 レビュー指摘の回帰 (3) 直接指定ファイルの読み込みサイズ上限", () => {
  it("単一ファイル: 上限を超えるファイルは Claude を呼ばずに 413 と日本語エラー", async () => {
    writeFileSync(join(root, "src", "huge.txt"), Buffer.alloc(MAX_EDIT_FILE_BYTES + 1, 0x61));
    const { res, body } = await postJson("/api/edit", {
      targetFiles: ["src/huge.txt"],
      instruction: "x",
    });
    expect(res.status).toBe(413);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("大きすぎる");
    expect(body.error).toContain("src/huge.txt");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
    expect(__stores.proposalStore.size).toBe(0);
  });

  it("複数ファイル: 1 つでも上限超過なら全体を 413 で拒否する", async () => {
    writeFileSync(join(root, "src", "huge.txt"), Buffer.alloc(MAX_EDIT_FILE_BYTES + 1, 0x61));
    const { res, body } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx", "src/huge.txt"],
      instruction: "x",
    });
    expect(res.status).toBe(413);
    expect(body.error).toContain("src/huge.txt");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("ちょうど上限のファイルは読める", async () => {
    const exact = Buffer.alloc(MAX_EDIT_FILE_BYTES, 0x61);
    writeFileSync(join(root, "src", "exact.txt"), exact);
    claudeMock.streamComplete.mockResolvedValueOnce("small\n");
    const { res, body } = await postJson("/api/edit", {
      targetFiles: ["src/exact.txt"],
      instruction: "x",
    });
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
  });

  it("/edit/stream でも上限超過は結果イベントのエラーで返す", async () => {
    writeFileSync(join(root, "src", "huge.txt"), Buffer.alloc(MAX_EDIT_FILE_BYTES + 1, 0x61));
    const { events } = await postSse("/api/edit/stream", {
      targetFiles: ["src/huge.txt"],
      instruction: "x",
    });
    expect(events.at(-1)).toMatchObject({ type: "result", ok: false });
    expect(events.at(-1).error).toContain("大きすぎる");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });
});

describe("Phase 2 レビュー指摘の回帰 (4) CRLF 応答の解析", () => {
  it("開き区切りの直後・閉じ区切りの直前の CRLF を除去する(末尾に CR が残らない)", () => {
    expect(
      parseMultiFileOutput('<<<UIM_FILE path="a">>>\r\nhead\r\n<<<END_UIM_FILE>>>')
    ).toEqual({ ok: true, files: [{ path: "a", content: "head" }] });
  });

  it("複数行・複数ブロックの CRLF 応答でも各行末の CR を持ち込まない", () => {
    const raw =
      '<<<UIM_FILE path="a">>>\r\nl1\r\nl2\r\n<<<END_UIM_FILE>>>\r\n\r\n<<<UIM_FILE path="b">>>\r\nx\r\n\r\n<<<END_UIM_FILE>>>\r\n';
    expect(parseMultiFileOutput(raw)).toEqual({
      ok: true,
      files: [
        { path: "a", content: "l1\nl2" },
        { path: "b", content: "x\n" },
      ],
    });
  });

  it("LF の応答は従来どおり(内容中の孤立した CR は保つ)", () => {
    expect(
      parseMultiFileOutput('<<<UIM_FILE path="a">>>\nkeep\rme\n<<<END_UIM_FILE>>>')
    ).toEqual({ ok: true, files: [{ path: "a", content: "keep\rme" }] });
  });

  it("CRLF の応答から作った提案を適用しても、ファイルに余分な CR が入らない", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(
      '<<<UIM_FILE path="src/App.tsx">>>\r\nexport const A = 2;\r\n<<<END_UIM_FILE>>>\r\n<<<UIM_FILE path="src/styles.css">>>\r\n.b { color: blue; }\r\n<<<END_UIM_FILE>>>\r\n'
    );
    const { body } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx", "src/styles.css"],
      instruction: "x",
    });
    expect(body.ok).toBe(true);
    await postJson("/api/edit/apply", { proposalId: body.proposalId });
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(readFileSync(fileB, "utf8")).toBe(B_EDIT);
  });
});

describe("Phase 2 レビュー指摘の回帰 (5) 本文中の閉じ区切りで切り詰め成功にしない", () => {
  it("head / 閉じ区切り / tail / 閉じ区切り は切り詰めずにエラー", () => {
    const parsed = parseMultiFileOutput(
      '<<<UIM_FILE path="a">>>\nhead\n<<<END_UIM_FILE>>>\ntail\n<<<END_UIM_FILE>>>'
    );
    expect(parsed.ok).toBe(false);
  });

  it("head / 閉じ区切り / tail(2 つ目の閉じ区切り無し)もエラー", () => {
    const parsed = parseMultiFileOutput(
      '<<<UIM_FILE path="a">>>\nhead\n<<<END_UIM_FILE>>>\ntail'
    );
    expect(parsed.ok).toBe(false);
  });

  it("開き区切りの無い閉じ区切り(余剰)はエラー", () => {
    expect(
      parseMultiFileOutput('<<<UIM_FILE path="a">>>\nx\n<<<END_UIM_FILE>>>\n<<<END_UIM_FILE>>>').ok
    ).toBe(false);
    expect(parseMultiFileOutput("head\n<<<END_UIM_FILE>>>\ntail").ok).toBe(false);
  });

  it("ブロック同士の間の空行・コードフェンス・最初のブロックより前の前置きは許容する", () => {
    const parsed = parseMultiFileOutput(
      '変更しました。\n```\n<<<UIM_FILE path="a">>>\nx\n<<<END_UIM_FILE>>>\n\n  \n<<<UIM_FILE path="b">>>\ny\n<<<END_UIM_FILE>>>\n```\n'
    );
    expect(parsed).toEqual({
      ok: true,
      files: [
        { path: "a", content: "x" },
        { path: "b", content: "y" },
      ],
    });
  });

  it("ブロックの後ろに説明文が付いた応答は提案にせず保存もしない", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", A_EDIT)}\n以上です。\n${block("src/styles.css", B_EDIT)}`
    );
    const { res, body } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx", "src/styles.css"],
      instruction: "x",
    });
    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(__stores.proposalStore.size).toBe(0);
  });

  it("API: 本文中に閉じ区切りが現れて以降が切り詰められる応答は失敗にする", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(
      block("src/App.tsx", "head\n<<<END_UIM_FILE>>>\ntail")
    );
    const { body } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx", "src/styles.css"],
      instruction: "x",
    });
    expect(body.ok).toBe(false);
    expect(body.error).toEqual(expect.any(String));
    expect(__stores.proposalStore.size).toBe(0);
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
  });
});

describe.skipIf(!hasMkfifo)("Phase 2 レビュー指摘の回帰 (6) 提案後に FIFO へ置換されても待たず、履歴ロックを離す", () => {
  const targetFiles = ["src/App.tsx", "src/styles.css"];

  async function proposeSingle(): Promise<Json> {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { body } = await postJson("/api/edit", { targetFiles: ["src/App.tsx"], instruction: "x" });
    expect(body.ok).toBe(true);
    return body;
  }
  async function proposeMulti(): Promise<Json> {
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", A_EDIT)}\n${block("src/styles.css", B_EDIT)}`
    );
    const { body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(body.ok).toBe(true);
    return body;
  }
  /** 履歴ロックが解放されていること(ロックを取る別リクエストがすぐ応答する)。 */
  async function expectHistoryLockReleased() {
    const { res } = await postJsonWithin("/api/edit/redo", {});
    expect(res.status).toBe(404);
    expect(__stores.inFlight.size).toBe(0);
  }

  it("単一 Apply: 対象が FIFO なら待たずに 409(提案は残り、ロックも解放される)", async () => {
    const proposal = await proposeSingle();
    replaceWithFifo(fileA);
    const { res, body } = await postJsonWithin("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(409);
    expect(body.error).toContain("通常ファイル");
    expect(statSync(fileA).isFIFO()).toBe(true);
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(true);
    await expectHistoryLockReleased();
  });

  it("一括 Apply: いずれかが FIFO なら何も書かず待たずに 409", async () => {
    const proposal = await proposeMulti();
    replaceWithFifo(fileB);
    const { res, body } = await postJsonWithin("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(409);
    expect(body.error).toContain("通常ファイル");
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(statSync(fileB).isFIFO()).toBe(true);
    expect(__stores.undoStack).toHaveLength(0);
    await expectHistoryLockReleased();
  });

  it("単一 Undo / Redo: 対象が FIFO なら待たずに 409", async () => {
    const proposal = await proposeSingle();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    replaceWithFifo(fileA);
    const undo = await postJsonWithin("/api/edit/undo", {});
    expect(undo.res.status).toBe(409);
    expect(undo.body.error).toContain("通常ファイル");
    expect(__stores.undoStack).toHaveLength(1);

    // 通常ファイルへ戻して Undo し、再び FIFO にして Redo
    unlinkSync(fileA);
    writeFileSync(fileA, A_EDIT, "utf8");
    expect((await postJsonWithin("/api/edit/undo", {})).res.status).toBe(200);
    replaceWithFifo(fileA);
    const redo = await postJsonWithin("/api/edit/redo", {});
    expect(redo.res.status).toBe(409);
    expect(redo.body.error).toContain("通常ファイル");
    expect(__stores.redoStack).toHaveLength(1);
    expect(__stores.inFlight.size).toBe(0);
  });

  it("一括 Undo / Redo: いずれかが FIFO なら何も書かず待たずに 409", async () => {
    const proposal = await proposeMulti();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    replaceWithFifo(fileB);
    const undo = await postJsonWithin("/api/edit/undo", {});
    expect(undo.res.status).toBe(409);
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(__stores.undoStack).toHaveLength(1);

    unlinkSync(fileB);
    writeFileSync(fileB, B_EDIT, "utf8");
    expect((await postJsonWithin("/api/edit/undo", {})).res.status).toBe(200);
    replaceWithFifo(fileA);
    const redo = await postJsonWithin("/api/edit/redo", {});
    expect(redo.res.status).toBe(409);
    expect(__stores.redoStack).toHaveLength(1);
    expect(statSync(fileA).isFIFO()).toBe(true);
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);
    // Redo の取り消し対象が残っているので、ロックを取る Undo(適用履歴は空 = 404)が即応答すればロックは解放済み
    expect((await postJsonWithin("/api/edit/undo", {})).res.status).toBe(404);
    expect(__stores.inFlight.size).toBe(0);
  });
});

describe("Phase 2 レビュー指摘の回帰 (7) 書き込み中の外部編集を上書き・破壊しない", () => {
  const targetFiles = ["src/App.tsx", "src/styles.css"];

  async function proposeMulti(): Promise<Json> {
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", A_EDIT)}\n${block("src/styles.css", B_EDIT)}`
    );
    const { body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(body.ok).toBe(true);
    return body;
  }

  it("A の書き込み中に B が外部編集されたら、B を上書きせず中止し、A は元へ戻す(409)", async () => {
    const proposal = await proposeMulti();
    let hooked = false;
    fsMock.rename.mockImplementation(async (from: string, to: string) => {
      const result = await fsMock.actual.rename(from, to);
      if (to === fileA && !hooked) {
        hooked = true;
        writeFileSync(fileB, "edited externally\n", "utf8");
      }
      return result;
    });
    const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(409);
    expect(body.error).toContain("ファイルが変更されています");
    expect(readFileSync(fileB, "utf8")).toBe("edited externally\n");
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.historyLog).toHaveLength(0);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(true);
    expect(readdirSync(join(root, "src")).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  it("B の書き込みが失敗し、その間に A が外部編集されていたら、A の外部変更を消さずに失敗を返す", async () => {
    const proposal = await proposeMulti();
    let hooked = false;
    fsMock.rename.mockImplementation(async (from: string, to: string) => {
      if (to === fileB) {
        return Promise.reject(Object.assign(new Error("simulated"), { code: "EIO", syscall: "rename" }));
      }
      const result = await fsMock.actual.rename(from, to);
      if (to === fileA && !hooked) {
        hooked = true;
        writeFileSync(fileA, "A edited externally\n", "utf8");
      }
      return result;
    });
    const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(500);
    expect(body.error).toContain("元に戻せませんでした");
    expect(body).toMatchObject({ code: "ROLLBACK_INCOMPLETE", ok: false });
    expect(body.error).toContain("src/App.tsx");
    expect(readFileSync(fileA, "utf8")).toBe("A edited externally\n");
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.historyLog).toHaveLength(0);
  });

  it("書き込み失敗時、自分が書いた内容のままのファイルだけを元へ戻す(従来のロールバックは維持)", async () => {
    const proposal = await proposeMulti();
    fsMock.rename.mockImplementation((from: string, to: string) =>
      to === fileB
        ? Promise.reject(Object.assign(new Error("simulated"), { code: "EIO", syscall: "rename" }))
        : fsMock.actual.rename(from, to)
    );
    const { res } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(500);
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);
  });

  it("Undo の途中で外部編集されたファイルも上書きしない(409、元に戻した分は適用後へ戻す)", async () => {
    const proposal = await proposeMulti();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    let hooked = false;
    fsMock.rename.mockImplementation(async (from: string, to: string) => {
      const result = await fsMock.actual.rename(from, to);
      if (to === fileA && !hooked) {
        hooked = true;
        writeFileSync(fileB, "edited externally\n", "utf8");
      }
      return result;
    });
    const { res } = await postJson("/api/edit/undo", {});
    expect(res.status).toBe(409);
    expect(readFileSync(fileB, "utf8")).toBe("edited externally\n");
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(__stores.undoStack).toHaveLength(1);
    expect(__stores.redoStack).toHaveLength(0);
  });
});

describe("Phase 2 レビュー(gpt-6.3-astra)指摘の回帰 [P0-1] 読込直前の symlink 差し替え(TOCTOU)で外部ファイルを送らない", () => {
  const targetFiles = ["src/App.tsx", "src/styles.css"];
  // nosemgrep: ajinabraham.njsscan.generic.hardcoded_secrets.node_secret -- テスト用のダミー文字列
  const SECRET = "TOP SECRET OUTSIDE CONTENT\n";
  let outsideDir: string;
  let secretFile: string;

  beforeEach(() => {
    outsideDir = mkTmp("uim-outside-");
    secretFile = join(outsideDir, "styles.css");
    writeFileSync(secretFile, SECRET, "utf8");
  });

  async function expectRejectedWithoutLeak() {
    const { res, body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("src/styles.css");
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
    expect(__stores.proposalStore.size).toBe(0);
  }

  it("先行ファイル(A)の読込中に後続ファイル(B)をルート外への symlink に差し替えても、外部の内容を Claude に送らない", async () => {
    let swapped = false;
    fsMock.open.mockImplementation(async (path: any, ...rest: any[]) => {
      if (!swapped && String(path) === fileA) {
        swapped = true;
        unlinkSync(fileB);
        symlinkSync(secretFile, fileB);
      }
      return fsMock.actual.open(path, ...rest);
    });
    await expectRejectedWithoutLeak();
    expect(swapped).toBe(true);
  });

  it("realpath 検査の後・open の直前に B 自体が symlink へ差し替わっても O_NOFOLLOW で拒否する", async () => {
    let swapped = false;
    fsMock.open.mockImplementation(async (path: any, ...rest: any[]) => {
      if (!swapped && String(path) === fileB) {
        swapped = true;
        unlinkSync(fileB);
        symlinkSync(secretFile, fileB);
      }
      return fsMock.actual.open(path, ...rest);
    });
    await expectRejectedWithoutLeak();
    expect(swapped).toBe(true);
  });

  it.runIf(process.platform === "linux")(
    "open の直前に親ディレクトリがルート外への symlink に差し替わっても、開いた fd の実体(/proc/self/fd)で拒否する",
    async () => {
      let swapped = false;
      fsMock.open.mockImplementation(async (path: any, ...rest: any[]) => {
        if (!swapped && String(path) === fileB) {
          swapped = true;
          const srcDir = join(root, "src");
          renameSync(srcDir, join(root, "src-moved"));
          symlinkSync(outsideDir, srcDir);
        }
        return fsMock.actual.open(path, ...rest);
      });
      await expectRejectedWithoutLeak();
      expect(swapped).toBe(true);
    }
  );

  it("単一ファイルでも検査後の symlink 差し替えで外部の内容を送らない", async () => {
    let swapped = false;
    fsMock.open.mockImplementation(async (path: any, ...rest: any[]) => {
      if (!swapped && String(path) === fileB) {
        swapped = true;
        unlinkSync(fileB);
        symlinkSync(secretFile, fileB);
      }
      return fsMock.actual.open(path, ...rest);
    });
    const { body } = await postJson("/api/edit", { targetFiles: ["src/styles.css"], instruction: "x" });
    expect(body.ok).toBe(false);
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("差し替えが無ければ従来どおり読める(ルート内 symlink も可)", async () => {
    unlinkSync(fileB);
    writeFileSync(join(root, "src", "real.css"), B_SRC, "utf8");
    symlinkSync(join(root, "src", "real.css"), fileB);
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", A_EDIT)}\n${block("src/styles.css", B_EDIT)}`
    );
    const { body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(body.ok).toBe(true);
    expect(lastPrompt()).toContain(B_SRC.trimEnd());
  });
});

describe("Phase 2 レビュー(gpt-6.3-astra)指摘の回帰 [P1-2] 一時ファイル書込中の外部編集を rename で上書きしない", () => {
  const targetFiles = ["src/App.tsx", "src/styles.css"];

  async function proposeMulti(): Promise<Json> {
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", A_EDIT)}\n${block("src/styles.css", B_EDIT)}`
    );
    const { body } = await postJson("/api/edit", { targetFiles, instruction: "x" });
    expect(body.ok).toBe(true);
    return body;
  }

  /** target の一時ファイル(`<target>.tmp-*`)を書き終えた直後に onTmpWritten を(n 回目だけ)呼ぶ。 */
  function hookTmpWrite(target: string, onTmpWritten: () => void, nth = 1) {
    let count = 0;
    fsMock.writeFile.mockImplementation(async (path: any, ...rest: any[]) => {
      const result = await fsMock.actual.writeFile(path, ...rest);
      if (String(path).startsWith(`${target}.tmp-`) && ++count === nth) onTmpWritten();
      return result;
    });
  }

  const tmpLeftovers = () => readdirSync(join(root, "src")).filter((n) => n.includes(".tmp-"));

  it("一括 Apply: B の一時ファイル書込中に B が外部編集されたら上書きせず 409、A は元へ戻す", async () => {
    const proposal = await proposeMulti();
    hookTmpWrite(fileB, () => writeFileSync(fileB, "edited during tmp write\n", "utf8"));
    const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(409);
    expect(body.error).toContain("ファイルが変更されています");
    expect(readFileSync(fileB, "utf8")).toBe("edited during tmp write\n");
    expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(true);
    expect(tmpLeftovers()).toEqual([]);
  });

  it("一括 Apply: A(先頭)の一時ファイル書込中に A が外部編集されても上書きせず 409、何も書かない", async () => {
    const proposal = await proposeMulti();
    hookTmpWrite(fileA, () => writeFileSync(fileA, "A edited during tmp write\n", "utf8"));
    const { res } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(409);
    expect(readFileSync(fileA, "utf8")).toBe("A edited during tmp write\n");
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);
    expect(tmpLeftovers()).toEqual([]);
  });

  it("ロールバック: 戻し用一時ファイルの書込中に A が外部編集されたら戻さず、未変更として報告する", async () => {
    const proposal = await proposeMulti();
    fsMock.rename.mockImplementation((from: string, to: string) =>
      to === fileB
        ? Promise.reject(Object.assign(new Error("simulated"), { code: "EIO", syscall: "rename" }))
        : fsMock.actual.rename(from, to)
    );
    // A の一時ファイルは 1 回目が適用、2 回目がロールバック
    hookTmpWrite(fileA, () => writeFileSync(fileA, "A edited during rollback\n", "utf8"), 2);
    const { res, body } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(500);
    expect(body.error).toContain("元に戻せませんでした");
    expect(body).toMatchObject({ code: "ROLLBACK_INCOMPLETE", ok: false });
    expect(body.error).toContain("src/App.tsx(外部で変更されたため未変更)");
    expect(readFileSync(fileA, "utf8")).toBe("A edited during rollback\n");
    expect(readFileSync(fileB, "utf8")).toBe(B_SRC);
    expect(tmpLeftovers()).toEqual([]);
  });

  it("一括 Undo / Redo でも一時ファイル書込中の外部編集を上書きしない", async () => {
    const proposal = await proposeMulti();
    expect((await postJson("/api/edit/apply", { proposalId: proposal.proposalId })).res.status).toBe(200);
    hookTmpWrite(fileB, () => writeFileSync(fileB, "edited during undo\n", "utf8"));
    const undo = await postJson("/api/edit/undo", {});
    expect(undo.res.status).toBe(409);
    expect(readFileSync(fileB, "utf8")).toBe("edited during undo\n");
    expect(readFileSync(fileA, "utf8")).toBe(A_EDIT);
    expect(__stores.undoStack).toHaveLength(1);
    expect(tmpLeftovers()).toEqual([]);
  });

  it("単一 Apply / Undo / Redo でも一時ファイル書込中の外部編集を上書きせず 409", async () => {
    claudeMock.streamComplete.mockResolvedValueOnce(A_EDIT);
    const { body: proposal } = await postJson("/api/edit", { targetFiles: ["src/App.tsx"], instruction: "x" });
    expect(proposal.ok).toBe(true);
    hookTmpWrite(fileA, () => writeFileSync(fileA, "external 1\n", "utf8"));
    const apply = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(apply.res.status).toBe(409);
    expect(readFileSync(fileA, "utf8")).toBe("external 1\n");
    expect(__stores.undoStack).toHaveLength(0);

    // 元へ戻して適用 → Undo 中の外部編集
    writeFileSync(fileA, A_SRC, "utf8");
    fsMock.writeFile.mockImplementation((...args: any[]) => fsMock.actual.writeFile(...args));
    expect((await postJson("/api/edit/apply", { proposalId: proposal.proposalId })).res.status).toBe(200);
    hookTmpWrite(fileA, () => writeFileSync(fileA, "external 2\n", "utf8"));
    const undo = await postJson("/api/edit/undo", {});
    expect(undo.res.status).toBe(409);
    expect(readFileSync(fileA, "utf8")).toBe("external 2\n");
    expect(__stores.undoStack).toHaveLength(1);

    // 適用後の内容へ戻して Undo → Redo 中の外部編集
    writeFileSync(fileA, A_EDIT, "utf8");
    fsMock.writeFile.mockImplementation((...args: any[]) => fsMock.actual.writeFile(...args));
    expect((await postJson("/api/edit/undo", {})).res.status).toBe(200);
    hookTmpWrite(fileA, () => writeFileSync(fileA, "external 3\n", "utf8"));
    const redo = await postJson("/api/edit/redo", {});
    expect(redo.res.status).toBe(409);
    expect(readFileSync(fileA, "utf8")).toBe("external 3\n");
    expect(__stores.redoStack).toHaveLength(1);
    expect(tmpLeftovers()).toEqual([]);
  });
});

describe("Phase 2 レビュー(gpt-6.3-astra)指摘の回帰 [P1-3] diff に現れない変更を裏で書き換えない", () => {
  it('A="a\\rb"→"a\\nb"(diff 空)・B=通常変更: diff 一覧と実際に書き換わるファイル集合が一致する', async () => {
    writeFileSync(fileA, "a\rb", "utf8");
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", "a\nb")}\n${block("src/styles.css", B_EDIT)}`
    );
    const { body: proposal } = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx", "src/styles.css"],
      instruction: "x",
    });
    expect(proposal.ok).toBe(true);
    const listed = (proposal.files as Json[]).map((f) => f.file);
    expect(listed).toEqual(["src/styles.css"]);
    for (const f of proposal.files as Json[]) expect(f.diff).not.toBe("");
    expect(proposal.relFile).toBe("src/styles.css");

    const before = { "src/App.tsx": readFileSync(fileA), "src/styles.css": readFileSync(fileB) };
    const { res } = await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    expect(res.status).toBe(200);
    const changed = Object.entries(before)
      .filter(([rel, bytes]) => !readFileSync(join(root, rel)).equals(bytes))
      .map(([rel]) => rel);
    expect(changed).toEqual(listed);
    expect(readFileSync(fileA, "utf8")).toBe("a\rb");
    expect(readFileSync(fileB, "utf8")).toBe(B_EDIT);
  });

  it("diff に現れない変更しか無ければ提案にしない(複数・単一とも『変更が生成されませんでした』)", async () => {
    writeFileSync(fileA, "a\rb", "utf8");
    claudeMock.streamComplete.mockResolvedValueOnce(
      `${block("src/App.tsx", "a\nb")}\n${block("src/styles.css", B_SRC)}`
    );
    const multi = await postJson("/api/edit", {
      targetFiles: ["src/App.tsx", "src/styles.css"],
      instruction: "x",
    });
    expect(multi.body.ok).toBe(false);
    expect(multi.body.error).toContain("変更が生成されませんでした");

    claudeMock.streamComplete.mockResolvedValueOnce("a\nb");
    const single = await postJson("/api/edit", { targetFiles: ["src/App.tsx"], instruction: "x" });
    expect(single.body.ok).toBe(false);
    expect(single.body.error).toContain("変更が生成されませんでした");
    expect(__stores.proposalStore.size).toBe(0);
    expect(readFileSync(fileA, "utf8")).toBe("a\rb");
  });
});

describe("Phase 2 レビュー(gpt-6.3-astra)指摘の回帰 [P1-4] U+2028 / U+2029 を含むファイル名の開き区切り", () => {
  for (const sepChar of [" ", " "]) {
    const name = `a${sepChar}b.ts`;
    const code = sepChar.codePointAt(0)!.toString(16).toUpperCase();

    it(`parseMultiFileOutput: ["${`a\\u${code}b.ts`}", "c.ts"] を解析できる`, () => {
      const parsed = parseMultiFileOutput(`${block(name, "x")}\n${block("c.ts", "y")}`);
      expect(parsed).toEqual({
        ok: true,
        files: [
          { path: name, content: "x" },
          { path: "c.ts", content: "y" },
        ],
      });
    });

    it(`API: targetFiles ["${`a\\u${code}b.ts`}", "c.ts"] で複数ファイル提案を作れる`, async () => {
      writeFileSync(join(root, name), "export const x = 1;\n", "utf8");
      writeFileSync(join(root, "c.ts"), "export const c = 1;\n", "utf8");
      claudeMock.streamComplete.mockResolvedValueOnce(
        `${block(name, "export const x = 2;\n")}\n${block("c.ts", "export const c = 2;\n")}`
      );
      const { body } = await postJson("/api/edit", { targetFiles: [name, "c.ts"], instruction: "x" });
      expect(body.ok).toBe(true);
      expect((body.files as Json[]).map((f) => f.file)).toEqual([name, "c.ts"]);
    });
  }
});

describe("Phase 2 レビュー(gpt-6.3-astra)指摘の回帰: 複数ファイルのロック取得中の symlink 差し替え", () => {
  const withTimeout = <T,>(p: Promise<T>, ms: number, label: string): Promise<T> =>
    Promise.race([
      p,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`${label}: ${ms}ms 以内に終わらない(デッドロック)`)), ms)
      ),
    ]);

  it.skipIf(process.platform === "win32")(
    "複数ファイルのロック取得中に B を A への symlink に差し替えてもデッドロックせず 409 で即終了し、履歴ロックも解放される",
    async () => {
      claudeMock.streamComplete.mockResolvedValueOnce(
        `${block("src/App.tsx", A_EDIT)}\n\n${block("src/styles.css", A_EDIT)}`
      );
      writeFileSync(fileB, A_SRC, "utf8");
      const proposed = await postJson("/api/edit", {
        targetFiles: ["src/App.tsx", "src/styles.css"],
        instruction: "定数を変えて",
      });
      expect(proposed.body.ok).toBe(true);

      // 昇順で先に取られる A(App.tsx)のロックを外から握り、apply を A のロック待ちで止める
      let releaseA!: () => void;
      const holdA = new Promise<void>((r) => (releaseA = r));
      let heldA!: () => void;
      const aHeld = new Promise<void>((r) => (heldA = r));
      const holder = withFileLock(fileA, async () => {
        heldA();
        await holdA;
      });
      await aHeld;

      const applying = postJson("/api/edit/apply", { proposalId: proposed.body.proposalId });
      await new Promise((r) => setTimeout(r, 100));
      // A のロック待ちの間に B を A(同一内容)への symlink に差し替えてから A を解放する。
      // 取得時に realpath を再解決すると B の鍵が A と同じになり、自分自身を待ち続ける。
      unlinkSync(fileB);
      symlinkSync(fileA, fileB);
      releaseA();
      await holder;

      const { res, body } = await withTimeout(applying, 3000, "apply");
      expect(res.status).toBe(409);
      expect(body.error).toContain("実体が提案時と変わっている");
      expect(readFileSync(fileA, "utf8")).toBe(A_SRC);
      expect(__stores.undoStack).toHaveLength(0);

      // 履歴ロックが解放されていれば、後続の履歴操作もすぐ応答する
      const undo = await withTimeout(postJson("/api/edit/undo", {}), 3000, "undo");
      expect(undo.res.status).toBe(404);
      // ファイルロックも解放されている
      await withTimeout(withFileLock(fileA, async () => {}), 3000, "lock A");
    }
  );
});
