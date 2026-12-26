// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import {
  api,
  __stores,
  __limits,
  clientErrorMessage,
  redactLocalPaths,
  isSafeGitRepoUrl,
  isTrustedRunCommandHost,
  isLoopbackBindHost,
  JSON_BODY_MAX_BYTES,
  atomicWrite,
  WriteTargetRejectedError,
  withFileLock,
  decodeGitStatusLine,
} from "./api.ts";
import * as pathPolicy from "../lib/path-policy.ts";
import * as state from "../lib/state.ts";
import { openProject, stopProject } from "../lib/state.ts";
import { env } from "../lib/env.ts";
import { LlmProviderError } from "../lib/llm-provider.ts";
import type { DomDescriptor } from "../lib/types.ts";

const claudeMock = vi.hoisted(() => {
  class TruncatedError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "TruncatedError";
    }
  }

  return {
    complete: vi.fn(),
    streamComplete: vi.fn(),
    TruncatedError,
  };
});

const fsPromisesMock = vi.hoisted(() => ({
  actual: null as any,
  open: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  rename: vi.fn(),
  unlink: vi.fn(),
}));

vi.mock("../lib/claude.ts", async () => {
  const actual = await vi.importActual<typeof import("../lib/claude.ts")>(
    "../lib/claude.ts"
  );
  return {
    complete: claudeMock.complete,
    streamComplete: claudeMock.streamComplete,
    hasKey: () => true,
    stripCodeFence: actual.stripCodeFence,
    TruncatedError: claudeMock.TruncatedError,
  };
});

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<any>("node:fs/promises");
  fsPromisesMock.actual = actual;
  fsPromisesMock.open.mockImplementation((...args: any[]) =>
    actual.open(...args)
  );
  fsPromisesMock.readFile.mockImplementation((...args: any[]) =>
    actual.readFile(...args)
  );
  fsPromisesMock.writeFile.mockImplementation((...args: any[]) =>
    actual.writeFile(...args)
  );
  fsPromisesMock.mkdir.mockImplementation((...args: any[]) =>
    actual.mkdir(...args)
  );
  fsPromisesMock.rename.mockImplementation((...args: any[]) =>
    actual.rename(...args)
  );
  fsPromisesMock.unlink.mockImplementation((...args: any[]) =>
    actual.unlink(...args)
  );
  return {
    ...actual,
    open: fsPromisesMock.open,
    readFile: fsPromisesMock.readFile,
    writeFile: fsPromisesMock.writeFile,
    mkdir: fsPromisesMock.mkdir,
    rename: fsPromisesMock.rename,
    unlink: fsPromisesMock.unlink,
  };
});

const app = new Hono();
app.route("/api", api);

const originalContent = [
  "import React from \"react\";",
  "",
  "export function App() {",
  "  const label = \"Save now\";",
  "",
  "  return (",
  "    <main>",
  "      <button id=\"save-button\" className=\"primary-action\">",
  "        {label}",
  "      </button>",
  "    </main>",
  "  );",
  "}",
].join("\n");

const editedContent = originalContent.replace(
  "const label = \"Save now\";",
  "const label = \"Saved successfully\";"
);

function toCrLf(content: string): string {
  return content.replace(/\n/g, "\r\n");
}

function countBareLf(content: string): number {
  let count = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n" && (i === 0 || content[i - 1] !== "\r")) {
      count++;
    }
  }
  return count;
}

interface JsonResponse<T = Record<string, unknown>> {
  res: Response;
  body: T;
}

interface ProposalBody {
  ok: true;
  proposalId: string;
  file: string;
  relFile: string;
  line?: number;
  confidence: string;
  diff: string;
}

let root: string;
let filePath: string;

function descriptorFor(fileName: string): DomDescriptor {
  return {
    tag: "button",
    id: "save-button",
    classes: ["primary-action"],
    attrs: {
      id: "save-button",
      class: "primary-action",
    },
    textSnippet: "Save now",
    domPath: "#save-button",
    source: {
      fileName,
      lineNumber: 8,
      columnNumber: 7,
    },
  };
}

async function postJson<T = Record<string, unknown>>(
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<JsonResponse<T>> {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    res,
    body: (await res.json()) as T,
  };
}

async function getJson<T = Record<string, unknown>>(
  path: string
): Promise<JsonResponse<T>> {
  const res = await app.request(path);
  return {
    res,
    body: (await res.json()) as T,
  };
}

async function postRaw<T = Record<string, unknown>>(
  path: string,
  body: string,
  contentType = "application/json"
): Promise<JsonResponse<T>> {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  return {
    res,
    body: (await res.json()) as T,
  };
}

async function postSse(
  path: string,
  body: unknown
): Promise<{ res: Response; events: Array<Record<string, unknown>> }> {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const events = [...text.matchAll(/^data: ?(.*)$/gm)].map((match) =>
    JSON.parse(match[1])
  );
  return { res, events };
}

async function requestProposal(proposed = editedContent): Promise<ProposalBody> {
  claudeMock.complete.mockResolvedValueOnce(proposed);
  const { res, body } = await postJson<ProposalBody>("/api/edit", {
    descriptor: descriptorFor(filePath),
    instruction: "Change the button label.",
  });

  expect(res.status).toBe(200);
  expect(body.ok).toBe(true);
  return body;
}

function resetFsPromiseMocks(): void {
  const actual = fsPromisesMock.actual;
  fsPromisesMock.open.mockReset();
  fsPromisesMock.readFile.mockReset();
  fsPromisesMock.writeFile.mockReset();
  fsPromisesMock.mkdir.mockReset();
  fsPromisesMock.rename.mockReset();
  fsPromisesMock.unlink.mockReset();
  fsPromisesMock.open.mockImplementation((...args: any[]) =>
    actual.open(...args)
  );
  fsPromisesMock.readFile.mockImplementation((...args: any[]) =>
    actual.readFile(...args)
  );
  fsPromisesMock.writeFile.mockImplementation((...args: any[]) =>
    actual.writeFile(...args)
  );
  fsPromisesMock.mkdir.mockImplementation((...args: any[]) =>
    actual.mkdir(...args)
  );
  fsPromisesMock.rename.mockImplementation((...args: any[]) =>
    actual.rename(...args)
  );
  fsPromisesMock.unlink.mockImplementation((...args: any[]) =>
    actual.unlink(...args)
  );
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function gitAvailable(): boolean {
  try {
    return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}

function runGit(args: string[], cwd = root): ReturnType<typeof spawnSync> {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_SYSTEM: process.platform === "win32" ? "NUL" : "/dev/null",
    },
  });
}

function initGitRepo(dir: string): boolean {
  const commands = [
    ["init"],
    ["config", "user.name", "test"],
    ["config", "user.email", "test@example.com"],
    ["add", "."],
    ["commit", "-m", "init"],
  ];
  return commands.every((args) => runGit(args, dir).status === 0);
}

beforeEach(async () => {
  resetFsPromiseMocks();
  claudeMock.complete.mockReset();
  claudeMock.streamComplete.mockReset();
  claudeMock.streamComplete.mockImplementation(
    (
      prompt: string,
      opts: unknown,
      onProgress?: (info: { chars: number; tail: string }) => void
    ) =>
      claudeMock.complete(prompt, opts, onProgress)
  );
  __stores.proposalStore.clear();
  __stores.undoStack.splice(0);
  __stores.redoStack.splice(0);
  __stores.historyLog.splice(0);
  __stores.inFlight.clear();

  // tmpdir が symlink の環境(macOS の /var → /private/var)や 8.3 短縮名の環境(Windows の RUNNER~1)でも、
  // atomicWrite が書く実体パス(realpathSync.native)とテストの filePath(fs モックの比較対象)が一致するよう、
  // root は製品と同じ .native で解決した実体パスで作る。JS 版の realpathSync は 8.3 名を展開しない。
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "uim-api-")));
  mkdirSync(join(root, "src"), { recursive: true });
  filePath = join(root, "src", "App.tsx");
  writeFileSync(filePath, originalContent, "utf8");

  await openProject(root, { command: "echo test-server-ready" });
});

afterEach(async () => {
  __stores.proposalStore.clear();
  __stores.undoStack.splice(0);
  __stores.redoStack.splice(0);
  __stores.historyLog.splice(0);
  __stores.inFlight.clear();
  resetFsPromiseMocks();
  await stopProject();
  rmSync(root, { recursive: true, force: true });
});

describe("project security helpers", () => {
  it("accepts only safe git clone URL formats", () => {
    expect(isSafeGitRepoUrl("https://github.com/example/repo.git")).toBe(true);
    expect(isSafeGitRepoUrl("ssh://git@github.com/example/repo.git")).toBe(true);
    expect(isSafeGitRepoUrl("git://github.com/example/repo.git")).toBe(false);
    expect(isSafeGitRepoUrl("git@github.com:example/repo.git")).toBe(true);

    expect(isSafeGitRepoUrl("ext::sh -c id")).toBe(false);
    expect(isSafeGitRepoUrl("file:///tmp/repo")).toBe(false);
    expect(isSafeGitRepoUrl("file::/tmp/repo")).toBe(false);
    expect(isSafeGitRepoUrl("-c protocol.ext.allow=always")).toBe(false);
    expect(isSafeGitRepoUrl("")).toBe(false);
  });

  it("requires an explicit Host for runCommand and ignores the command alias", async () => {
    const missingHost = await postJson("/api/project/open", { path: "", runCommand: "echo test" });
    expect(missingHost.res.status).toBe(403);
    const alias = await postJson("/api/project/open", { path: "", command: "echo test" });
    expect(alias.res.status).toBe(400);
  });

  it("accepts runCommand only from local Host values", () => {
    expect(isTrustedRunCommandHost("localhost")).toBe(true);
    expect(isTrustedRunCommandHost("localhost:5173")).toBe(true);
    expect(isTrustedRunCommandHost("127.0.0.1:8787")).toBe(true);
    expect(isTrustedRunCommandHost("[::1]:8787")).toBe(true);
    expect(isTrustedRunCommandHost("app.localhost:8787")).toBe(true);

    expect(isTrustedRunCommandHost(undefined)).toBe(false);
    expect(isTrustedRunCommandHost("")).toBe(false);
    expect(isTrustedRunCommandHost("example.com")).toBe(false);
    expect(isTrustedRunCommandHost("localhost.example.com")).toBe(false);
    expect(isTrustedRunCommandHost("[::1].example.com:8787")).toBe(false);
  });

  it("allows custom commands only when the server itself is loopback-bound", () => {
    expect(isLoopbackBindHost(undefined)).toBe(true);
    expect(isLoopbackBindHost("127.0.0.1")).toBe(true);
    expect(isLoopbackBindHost("::1")).toBe(true);
    expect(isLoopbackBindHost("0.0.0.0")).toBe(false);
    expect(isLoopbackBindHost("192.168.1.10")).toBe(false);
  });

  it("rejects a custom command on a non-loopback bind even with a local Host header", async () => {
    const previous = process.env.UIM_HOST;
    process.env.UIM_HOST = "0.0.0.0";
    try {
      const result = await postJson<{ error: string }>(
        "/api/project/open",
        { path: root, runCommand: "npm run dev" },
        { host: "localhost:5174" }
      );
      expect(result.res.status).toBe(403);
      expect(result.body.error).toContain("ローカル");
    } finally {
      if (previous === undefined) delete process.env.UIM_HOST;
      else process.env.UIM_HOST = previous;
    }
  });

  it("rejects a custom command when UIM_HOST=localhost resolved to a non-loopback bindHost", async () => {
    const previous = process.env.UIM_HOST;
    process.env.UIM_HOST = "localhost";
    const { createApp } = await import("../app.ts");
    const remoteApp = createApp({ bindHost: "192.168.1.10", useLogger: false });
    try {
      const res = await remoteApp.request("/api/project/open", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "localhost:5174",
          Origin: "http://localhost:5174",
        },
        body: JSON.stringify({ path: root, runCommand: "npm run dev" }),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("ローカル");
    } finally {
      createApp({ bindHost: undefined, useLogger: false });
      if (previous === undefined) delete process.env.UIM_HOST;
      else process.env.UIM_HOST = previous;
    }
  });

  it("scopes bindHost policy per createApp instance without global overwrite", async () => {
    const previous = process.env.UIM_HOST;
    process.env.UIM_HOST = "localhost";
    const { createApp } = await import("../app.ts");
    const remoteApp = createApp({ bindHost: "192.168.1.10", useLogger: false });
    const localApp = createApp({ bindHost: "127.0.0.1", useLogger: false });
    try {
      const headers = {
        "Content-Type": "application/json",
        Host: "localhost:5174",
        Origin: "http://localhost:5174",
      };
      // localApp を後から作っても remoteApp は引き続き 403 で拒否される
      const remoteRes = await remoteApp.request("/api/project/open", {
        method: "POST",
        headers,
        body: JSON.stringify({ path: root, runCommand: "npm run dev" }),
      });
      expect(remoteRes.status).toBe(403);

      // localApp はカスタムコマンド許可ゲートを通過する(403 にならない)
      const localRes = await localApp.request("/api/project/open", {
        method: "POST",
        headers,
        body: JSON.stringify({ path: "/nonexistent-uim-dir", runCommand: "npm run dev" }),
      });
      expect(localRes.status).toBe(400);
    } finally {
      if (previous === undefined) delete process.env.UIM_HOST;
      else process.env.UIM_HOST = previous;
    }
  });

  it.each([
    ["number", 42],
    ["object", { command: "npm run dev" }],
    ["empty", "   "],
    ["multiline", "npm run dev\necho unsafe"],
    ["oversized", "x".repeat(2_001)],
  ])("rejects an invalid %s runCommand", async (_label, runCommand) => {
    const result = await postJson<{ error: string }>("/api/project/open", {
      path: root,
      runCommand,
    });

    expect(result.res.status).toBe(400);
    expect(result.body.error).toContain("runCommand");
  });

  it("rejects non-string and non-directory project paths", async () => {
    const invalidType = await postJson<{ error: string }>("/api/project/open", {
      path: 42,
    });
    expect(invalidType.res.status).toBe(400);
    expect(invalidType.body.error).toContain("path");

    const fileInsteadOfDirectory = await postJson<{ error: string }>(
      "/api/project/open",
      { path: filePath }
    );
    expect(fileInsteadOfDirectory.res.status).toBe(400);
    expect(fileInsteadOfDirectory.body.error).toContain("ディレクトリ");
  });

  it("rejects unsafe clone URLs before invoking git", async () => {
    const result = await postJson<{ error: string }>("/api/project/clone", {
      repo: "ext::sh -c id",
    });

    expect(result.res.status).toBe(400);
    expect(result.body.error).toBe("対応していないリポジトリURL形式です");
  });

  it("rejects runCommand when Host is not local", async () => {
    const result = await postJson<{ error: string }>(
      "/api/project/open",
      {
        path: root,
        runCommand: "sh -c id",
      },
      { host: "example.com" }
    );

    expect(result.res.status).toBe(403);
    expect(result.body.error).toBe(
      "runCommand の実行にはローカルからのアクセスが必要です"
    );
  });

  it("does not reveal the absolute workspaces path when the clone destination is not a git repository", async () => {
    const workspaces = mkdtempSync(join(tmpdir(), "uim-ws-"));
    const previous = env.workspacesDir;
    const repo = "https://github.com/example/repo.git";
    const fingerprint = createHash("sha256").update(repo).digest("hex").slice(0, 10);
    mkdirSync(join(workspaces, `repo-${fingerprint}`));
    (env as { workspacesDir: string }).workspacesDir = workspaces;
    try {
      const result = await postJson<{ error: string }>("/api/project/clone", { repo });
      expect(result.res.status).toBeGreaterThanOrEqual(400);
      expect(result.body.error).toContain("Gitリポジトリではありません");
      expect(result.body.error).toContain(`repo-${fingerprint}`);
      expect(result.body.error).not.toContain(workspaces);
    } finally {
      (env as { workspacesDir: string }).workspacesDir = previous;
      rmSync(workspaces, { recursive: true, force: true });
    }
  });

  it("does not reveal the absolute workspaces path when git clone itself fails", () => {
    const workspaces = mkdtempSync(join(tmpdir(), "uim-ws-"));
    const previous = env.workspacesDir;
    (env as { workspacesDir: string }).workspacesDir = workspaces;
    try {
      // execFile の失敗は "Command failed: git clone ... <絶対パス>" を message に含む
      const message = clientErrorMessage(
        new Error(`Command failed: git clone --depth 1 -- https://example.com/r.git ${join(workspaces, "r-0123456789")}\nfatal: unable to access`)
      );
      expect(message).not.toContain(workspaces);
      // 区切りは OS によらず "/" に揃える
      expect(message).toContain("workspaces/r-0123456789");
    } finally {
      (env as { workspacesDir: string }).workspacesDir = previous;
      rmSync(workspaces, { recursive: true, force: true });
    }
  });

  it("redacts local paths only at path boundaries, preferring the most specific entry", () => {
    const posix = (message: string, root: string | null, workspaces: string) =>
      redactLocalPaths(message, [{ path: root, label: "." }, { path: workspaces, label: "workspaces" }], "linux");
    // workspaces がルートの子: より具体的な workspaces で置換する
    expect(posix("fail /srv/app/cache/r and /srv/app/src/a.ts", "/srv/app", "/srv/app/cache")).toBe(
      "fail workspaces/r and src/a.ts"
    );
    // workspaces がルートの親: ルートはルートで、兄弟は workspaces で置換する
    expect(posix("x /srv/app/r y /srv/other/r", "/srv/app", "/srv")).toBe("x r y workspaces/other/r");
    // ファイルシステムのルートや部分一致・URL は置換しない
    expect(posix("see https://host/r", null, "/")).toBe("see https://host/r");
    expect(posix("in /www/r", null, "/w")).toBe("in /www/r");
    expect(posix("open https://w/r", null, "/w")).toBe("open https://w/r");
    expect(posix("at /w", null, "/w")).toBe("at workspaces");
    // Windows: 大文字小文字と区切りの違いを吸収する
    const win = (message: string) =>
      redactLocalPaths(message, [{ path: null, label: "." }, { path: "C:\\WS", label: "workspaces" }], "win32");
    expect(win("git clone c:\\WS\\r failed")).toBe("git clone workspaces/r failed");
    expect(win("git clone C:/ws/r failed")).toBe("git clone workspaces/r failed");
    expect(win("drive C:\\ only")).toBe("drive C:\\ only");
    // Linux は大文字小文字を区別する
    expect(posix("/SRV/app/x", "/srv/app", "/ws")).toBe("/SRV/app/x");
  });

  it("rejects clone runCommand when Host is not local", async () => {
    const result = await postJson<{ error: string }>(
      "/api/project/clone",
      {
        repo: "https://github.com/example/repo.git",
        runCommand: "sh -c id",
      },
      { host: "example.com" }
    );

    expect(result.res.status).toBe(403);
    expect(result.body.error).toBe(
      "runCommand の実行にはローカルからのアクセスが必要です"
    );
  });

  it("returns a JSON 400 for malformed JSON request bodies", async () => {
    const result = await postRaw<{ error: string }>(
      "/api/edit/candidate",
      "{not-json"
    );

    expect(result.res.status).toBe(400);
    expect(result.body.error).toBe("JSON body が不正です");
  });

  it("returns a JSON 400 for non-object JSON request bodies", async () => {
    const result = await postRaw<{ error: string }>(
      "/api/edit/candidate",
      "null"
    );

    expect(result.res.status).toBe(400);
    expect(result.body.error).toBe("JSON body はオブジェクトである必要があります");
  });

  it("returns a JSON 413 for oversized JSON request bodies", async () => {
    const result = await postRaw<{ error: string }>(
      "/api/edit/candidate",
      `{"content":"${"x".repeat(JSON_BODY_MAX_BYTES)}"}`
    );

    expect(result.res.status).toBe(413);
    expect(result.body.error).toContain("JSON body が大きすぎます");
  });
});

describe("edit proposal API", () => {
  it("rejects non-string edit instructions", async () => {
    const result = await postJson<{ error: string }>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: { text: "change it" },
    });
    expect(result.res.status).toBe(400);
    expect(result.body.error).toContain("文字列");
    expect(claudeMock.complete).not.toHaveBeenCalled();
  });

  it("passes the chosen edit model through candidate selection", async () => {
    claudeMock.complete.mockResolvedValueOnce(editedContent);
    const result = await postJson<{ ok: boolean }>("/api/edit/candidate", {
      file: filePath,
      line: 8,
      descriptor: descriptorFor(filePath),
      instruction: "Change it",
      model: "claude-haiku-4-5",
    });
    expect(result.res.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(claudeMock.streamComplete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ model: "claude-haiku-4-5" }),
      undefined
    );

    const rejected = await postJson<{ error: string }>("/api/edit/candidate", {
      file: filePath,
      instruction: "Change it",
      model: "gpt-unknown",
    });
    expect(rejected.res.status).toBe(400);
    expect(rejected.body.error).toBe("許可されていないモデルです");
  });

  it("rejects invalid candidate line numbers", async () => {
    const result = await postJson<{ error: string }>("/api/edit/candidate", {
      file: filePath,
      line: 0,
      descriptor: descriptorFor(filePath),
      instruction: "Change it",
    });
    expect(result.res.status).toBe(400);
    expect(result.body.error).toContain("line");
    expect(claudeMock.complete).not.toHaveBeenCalled();
  });

  it("requires explicit candidate selection for a non-authoring text hit", async () => {
    const messagesFile = join(root, "src", "messages.json");
    writeFileSync(messagesFile, '{ "cta": "LocaleOnlyCheckoutLabel" }', "utf8");

    const { res, body } = await postJson<{
      ok: false;
      confidence: string;
      candidates: { file: string }[];
    }>("/api/edit", {
      descriptor: {
        tag: "button",
        classes: [],
        attrs: {},
        textSnippet: "LocaleOnlyCheckoutLabel",
        domPath: "button",
      },
      instruction: "Make it red.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.confidence).toBe("low");
    expect(body.candidates[0]?.file).toBe(messagesFile);
    expect(claudeMock.complete).not.toHaveBeenCalled();
  });

  it("returns the available edit models and server default", async () => {
    const originalEditModel = env.editModel;
    env.editModel = "claude-opus-4-8";
    try {
      const { res, body } = await getJson<{
        models: Array<{ id: string; label: string; note: string }>;
        default: string;
      }>("/api/models");

      expect(res.status).toBe(200);
      expect(body).toEqual({
        models: [
          { id: "claude-opus-4-8", label: "Opus 4.8", note: "高品質(既定)" },
          { id: "claude-sonnet-5", label: "Sonnet 5", note: "バランス・高速" },
          { id: "claude-haiku-4-5", label: "Haiku 4.5", note: "最速・最安" },
        ],
        default: "claude-opus-4-8",
      });
    } finally {
      env.editModel = originalEditModel;
    }
  });

  it("includes and accepts a custom UIM_EDIT_MODEL", async () => {
    const originalEditModel = env.editModel;
    env.editModel = "claude-custom-local";
    try {
      const models = await getJson<{
        models: Array<{ id: string; label: string; note: string }>;
        default: string;
      }>("/api/models");
      expect(models.body.default).toBe("claude-custom-local");
      expect(models.body.models.at(-1)).toEqual({
        id: "claude-custom-local",
        label: "claude-custom-local",
        note: "UIM_EDIT_MODEL",
      });

      claudeMock.complete.mockResolvedValueOnce(editedContent);
      const edit = await postJson<ProposalBody>("/api/edit", {
        descriptor: descriptorFor(filePath),
        instruction: "Change the button label.",
        model: "claude-custom-local",
      });
      expect(edit.res.status).toBe(200);
      expect(claudeMock.streamComplete).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          maxTokens: 64000,
          model: "claude-custom-local",
          adaptive: false,
          signal: expect.any(AbortSignal),
        }),
        undefined
      );
    } finally {
      env.editModel = originalEditModel;
    }
  });

  it("rejects an unknown edit model", async () => {
    const { res, body } = await postJson<{ error: string }>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
      model: "claude-unknown",
    });

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: "許可されていないモデルです" });
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it.each([
    ["claude-haiku-4-5", false],
    ["claude-sonnet-5", true],
  ])("forwards model %s with adaptive=%s", async (model, adaptive) => {
    claudeMock.complete.mockResolvedValueOnce(editedContent);

    const { res } = await postJson<ProposalBody>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
      model,
    });

    expect(res.status).toBe(200);
    expect(claudeMock.streamComplete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        maxTokens: 64000,
        model,
        adaptive,
        signal: expect.any(AbortSignal),
      }),
      undefined
    );
  });

  it("streams resolving, generating, progress, and a successful result", async () => {
    claudeMock.complete.mockImplementationOnce(
      async (
        _prompt: string,
        _opts: unknown,
        onProgress?: (info: { chars: number; tail: string }) => void
      ) => {
        onProgress?.({ chars: 42, tail: "generated tail" });
        return editedContent;
      }
    );

    const { res, events } = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(events.map((event) => event.type)).toEqual([
      "stage",
      "stage",
      "progress",
      "result",
    ]);
    expect(events[0]).toEqual({ type: "stage", stage: "resolving" });
    expect(events[1]).toEqual({
      type: "stage",
      stage: "generating",
      file: "src/App.tsx",
    });
    expect(events[2]).toEqual({
      type: "progress",
      chars: 42,
      tail: "generated tail",
    });
    expect(events[3]).toMatchObject({
      type: "result",
      ok: true,
      relFile: "src/App.tsx",
    });
    expect(typeof events[3].proposalId).toBe("string");
  });

  describe("in-memory store byte cap", () => {
    const originalLimit = __limits.storeMaxBytes;
    afterEach(() => {
      __limits.storeMaxBytes = originalLimit;
    });
    const variant = (n: number) =>
      originalContent.replace('const label = "Save now";', `const label = "Variant ${n}";`);

    it("drops the oldest proposals once total bytes exceed the cap, keeping the newest", async () => {
      const first = await requestProposal(variant(1));
      const entrySize =
        __stores.proposalStore.get(first.proposalId)!.originalBytes.length * 3;
      __limits.storeMaxBytes = Math.floor(entrySize * 2.5);
      const ids = [first.proposalId];
      for (let i = 2; i <= 5; i++) ids.push((await requestProposal(variant(i))).proposalId);
      expect(__stores.proposalStore.size).toBeLessThanOrEqual(2);
      expect(__stores.proposalStore.has(ids[0])).toBe(false);
      expect(__stores.proposalStore.has(ids[4])).toBe(true);
    });

    it("drops the oldest undo entries first, exactly like the count cap", async () => {
      const applied: string[] = [];
      let undoCap = originalLimit;
      for (let i = 1; i <= 4; i++) {
        // 提案作成時は共有上限を超えないよう余裕を持たせ、apply 時の undo 上限退避を検証する
        __limits.storeMaxBytes = originalLimit;
        const p = await requestProposal(variant(i));
        if (i === 1) {
          const e = __stores.proposalStore.get(p.proposalId)!;
          // undo 1 件 ≒ previous + applied。2.8 件分まで許す(履歴の分を含め undo は 2 件が残る)。
          undoCap = Math.floor((e.original.length + e.proposed.length) * 2.8);
        }
        __limits.storeMaxBytes = undoCap;
        const { res } = await postJson("/api/edit/apply", { proposalId: p.proposalId });
        expect(res.status).toBe(200);
        applied.push(p.proposalId);
      }
      expect(__stores.undoStack.length).toBe(2);
      expect(__stores.undoStack.map((u) => u.proposalId)).toEqual(applied.slice(-2));
      const undone = await postJson("/api/edit/undo", {});
      expect(undone.res.status).toBe(200);
      expect(readFileSync(filePath, "utf8")).toBe(variant(3));
    });

    it("rejects a single proposal exceeding storeMaxBytes with 413 and leaves no oversized entry", async () => {
      __limits.storeMaxBytes = 1024;
      const bigContent = variant(1) + "\n// " + "x".repeat(1500);
      const counts = { durationMs: 12, inputTokens: 43, outputTokens: 21 };
      const model = "claude-haiku-4-5";
      const usage = { ...counts, provider: "anthropic", model };
      claudeMock.streamComplete.mockImplementation(async (_, opts) => {
        opts.onUsage(counts);
        return bigContent;
      });
      const { res, body } = await postJson<{ ok: boolean; error: string }>(
        "/api/edit",
        {
          descriptor: descriptorFor(filePath),
          instruction: "Big edit",
          model,
        }
      );
      expect(res.status).toBe(413);
      expect(body.error).toMatch(/上限/);
      expect(body).toMatchObject({ usage });
      expect(__stores.proposalStore.size).toBe(0);

      // /edit/candidate でも同様に 413 で拒否される
      const cand = await postJson<{ ok: boolean; error: string }>(
        "/api/edit/candidate",
        {
          file: filePath,
          line: 3,
          instruction: "Big edit",
          model,
        }
      );
      expect(cand.res.status).toBe(413);
      expect(cand.body.error).toMatch(/上限/);
      expect(cand.body).toMatchObject({ usage });
      expect(__stores.proposalStore.size).toBe(0);
    });

    it("counts UTF-8 byte length and proposal instruction against storeMaxBytes", async () => {
      // 日本語 300 文字 = 900 UTF-8 バイト（.length だと 300）。
      // original + originalBytes + proposed + instruction の合計が UTF-8 バイトで上限を超える条件を作る。
      const jpProposed = variant(1) + "\n// " + "あ".repeat(250); // +750 bytes
      const jpInstruction = "い".repeat(200); // 600 bytes (length 200)
      const originalBytesLen = Buffer.byteLength(originalContent, "utf8");
      const totalCharsApprox =
        originalBytesLen +
        originalContent.length +
        jpProposed.length +
        jpInstruction.length;
      const totalUtf8Bytes =
        originalBytesLen +
        Buffer.byteLength(originalContent, "utf8") +
        Buffer.byteLength(jpProposed, "utf8") +
        Buffer.byteLength(jpInstruction, "utf8");
      // .length ベース（または instruction 抜き）なら収まるが UTF-8 + instruction 込みでは超える上限
      const withoutInstructionUtf8 =
        totalUtf8Bytes - Buffer.byteLength(jpInstruction, "utf8");
      __limits.storeMaxBytes = Math.max(totalCharsApprox, withoutInstructionUtf8) + 10;
      expect(__limits.storeMaxBytes).toBeLessThan(totalUtf8Bytes);

      claudeMock.streamComplete.mockResolvedValueOnce(jpProposed);
      const { res, body } = await postJson<{ error: string }>("/api/edit", {
        descriptor: descriptorFor(filePath),
        instruction: jpInstruction,
      });
      expect(res.status).toBe(413);
      expect(body.error).toMatch(/上限/);
      expect(__stores.proposalStore.size).toBe(0);
    });

    it("evicts display historyLog before undoStack when exceeding storeMaxBytes", async () => {
      // 1 件適用して undoStack(1) + historyLog(1) を作る
      const p1 = await requestProposal(variant(1));
      const apply1 = await postJson("/api/edit/apply", {
        proposalId: p1.proposalId,
      });
      expect(apply1.res.status).toBe(200);
      expect(__stores.undoStack.length).toBe(1);

      // 古い表示履歴を追加しておく（復元手段ではない）
      const oldHistoryBytes = 400;
      __stores.historyLog.unshift({
        id: "old-display-history",
        kind: "apply",
        relFile: "src/App.tsx",
        summary: "x".repeat(oldHistoryBytes),
        instruction: "old",
        appliedAt: new Date(Date.now() - 10_000).toISOString(),
      });
      const historyCountBefore = __stores.historyLog.length;

      // 現在の undo 1 件 + 2 件目の undo は収まるが、古い表示履歴を含めると少し超える上限にする
      const u1 = __stores.undoStack[0];
      const undoSize =
        Buffer.byteLength(u1.previousContent, "utf8") +
        Buffer.byteLength(u1.appliedContent, "utf8");
      const p2 = await requestProposal(variant(2));
      // 履歴予算(storeMaxBytes * 0.75)に undo 2 件 + 最新履歴は収まるが、oldHistoryBytes (400B) 分だけ超える上限
      __limits.storeMaxBytes = Math.ceil((undoSize * 2 + 250) / 0.75);

      const apply2 = await postJson("/api/edit/apply", {
        proposalId: p2.proposalId,
      });
      expect(apply2.res.status).toBe(200);
      // 表示履歴が先に捨てられ、undo 2 件は両方残る
      expect(__stores.undoStack.length).toBe(2);
      expect(
        __stores.historyLog.some((h) => h.id === "old-display-history")
      ).toBe(false);
      expect(__stores.historyLog.length).toBeLessThanOrEqual(historyCountBefore);
    });

    it("rejects a proposal with 413 when it exceeds the remaining shared store budget without dropping undo", async () => {
      // 1 件適用して undoStack にエントリを積む
      const p1 = await requestProposal(variant(1));
      const apply1 = await postJson("/api/edit/apply", {
        proposalId: p1.proposalId,
      });
      expect(apply1.res.status).toBe(200);
      expect(__stores.undoStack.length).toBe(1);

      const u1 = __stores.undoStack[0];
      const undoBytes =
        Buffer.byteLength(u1.previousContent, "utf8") +
        Buffer.byteLength(u1.appliedContent, "utf8");
      const historyBytes = __stores.historyLog.reduce(
        (acc, h) =>
          acc +
          Buffer.byteLength(h.summary ?? "", "utf8") +
          Buffer.byteLength(h.instruction ?? "", "utf8") +
          Buffer.byteLength(h.relFile, "utf8"),
        0
      );
      const existingBytes = undoBytes + historyBytes;

      // 新提案は単体では storeMaxBytes 以下だが、existingBytes + newProposal > storeMaxBytes になる上限
      const nextProposed = variant(2);
      const nextProposalBytes =
        Buffer.byteLength(variant(1), "utf8") * 2 +
        Buffer.byteLength(nextProposed, "utf8") +
        Buffer.byteLength("Small edit", "utf8");
      __limits.storeMaxBytes = Math.max(
        nextProposalBytes + 50,
        existingBytes + Math.floor(nextProposalBytes / 2)
      );
      expect(nextProposalBytes).toBeLessThanOrEqual(__limits.storeMaxBytes);
      expect(existingBytes + nextProposalBytes).toBeGreaterThan(
        __limits.storeMaxBytes
      );

      claudeMock.streamComplete.mockResolvedValueOnce(nextProposed);
      const { res, body } = await postJson<{ ok: boolean; error: string }>(
        "/api/edit",
        {
          descriptor: descriptorFor(filePath),
          instruction: "Small edit",
        }
      );
      expect(res.status).toBe(413);
      expect(body.error).toMatch(/上限/);
      expect(__stores.proposalStore.size).toBe(0);
      // 既存の undo は削られずに残る
      expect(__stores.undoStack.length).toBe(1);
    });

    it("does not deadlock with 413 during repeated propose->apply cycles under a fixed storeMaxBytes", async () => {
      // 1 回目の提案サイズを測り、固定の storeMaxBytes（提案 4 件分）を設定
      const first = await requestProposal(variant(1));
      const firstEntry = __stores.proposalStore.get(first.proposalId)!;
      const singleProposalBytes =
        firstEntry.originalBytes.byteLength +
        Buffer.byteLength(firstEntry.original, "utf8") +
        Buffer.byteLength(firstEntry.proposed, "utf8") +
        Buffer.byteLength(firstEntry.instruction, "utf8");
      __limits.storeMaxBytes = singleProposalBytes * 4;

      const firstApply = await postJson("/api/edit/apply", {
        proposalId: first.proposalId,
      });
      expect(firstApply.res.status).toBe(200);

      // 固定上限のまま propose -> apply を 10 回連続実行しても 413 デッドロックしない
      for (let i = 2; i <= 11; i++) {
        const p = await requestProposal(variant(i));
        const applied = await postJson("/api/edit/apply", {
          proposalId: p.proposalId,
        });
        expect(applied.res.status).toBe(200);
      }
      expect(__stores.undoStack.length).toBeGreaterThanOrEqual(1);
      expect(readFileSync(filePath, "utf8")).toBe(variant(11));
    });

    it("clears redoStack before pushUndo on apply so stale redo does not evict historyLog", async () => {
      // 1 件適用して undo し、redoStack(1) + historyLog(2) を作る
      const p1 = await requestProposal(variant(1));
      expect((await postJson("/api/edit/apply", { proposalId: p1.proposalId })).res.status).toBe(200);
      expect((await postJson("/api/edit/undo", {})).res.status).toBe(200);
      expect(__stores.redoStack.length).toBe(1);
      expect(__stores.historyLog.length).toBe(2);

      // 新規提案を作成してから上限を「undo 1 件 + history 3 件は収まるが、stale redo 1 件を足すと超える」値にする
      const p2 = await requestProposal(variant(2));
      const redoEntry = __stores.redoStack[0];
      const oneUndoBytes =
        Buffer.byteLength(redoEntry.previousContent, "utf8") +
        Buffer.byteLength(redoEntry.appliedContent, "utf8");
      const historyBytes = __stores.historyLog.reduce(
        (acc, h) =>
          acc +
          Buffer.byteLength(h.summary ?? "", "utf8") +
          Buffer.byteLength(h.instruction ?? "", "utf8") +
          Buffer.byteLength(h.relFile, "utf8"),
        0
      );
      // historyBudget(= storeMaxBytes * 0.75) が undo(1) + history(3) より大きく、undo(1) + redo(1) より小さい値
      const targetHistoryBudget = oneUndoBytes + historyBytes + 120;
      expect(targetHistoryBudget).toBeLessThan(oneUndoBytes * 2);
      __limits.storeMaxBytes = Math.ceil(targetHistoryBudget / 0.75);

      const apply2 = await postJson("/api/edit/apply", { proposalId: p2.proposalId });
      expect(apply2.res.status).toBe(200);
      expect(__stores.redoStack.length).toBe(0);
      expect(__stores.undoStack.length).toBe(1);
      // stale redo が先に消されていれば、既存の historyLog(2) + 新規 apply(1) = 3 件すべて残る
      expect(__stores.historyLog.length).toBe(3);
    });
  });

  it("propagates a client disconnect on /edit/stream to the generation as an abort", async () => {
    const generationStarted = deferred();
    let received: AbortSignal | undefined;
    claudeMock.streamComplete.mockImplementation(
      (_prompt: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          received = opts.signal;
          opts.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          generationStarted.resolve();
        })
    );
    const controller = new AbortController();
    const pending = app.request("/api/edit/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        descriptor: descriptorFor(filePath),
        instruction: "Change the button label.",
      }),
      signal: controller.signal,
    });
    await generationStarted.promise;
    expect(received).toBeDefined();
    expect(received!.aborted).toBe(false);
    controller.abort();
    await Promise.resolve(pending).catch(() => {});
    await vi.waitFor(() => expect(received!.aborted).toBe(true));
  });

  it("aborts /edit on client disconnect and frees concurrency slots immediately", async () => {
    const started: AbortSignal[] = [];
    const bothStarted = deferred();
    claudeMock.streamComplete.mockImplementation(
      (_prompt: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          if (opts.signal) started.push(opts.signal);
          opts.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          if (started.length === 2) bothStarted.resolve();
        })
    );
    const body = JSON.stringify({
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = app.request("/api/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: c1.signal,
    });
    const p2 = app.request("/api/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: c2.signal,
    });
    await bothStarted.promise;
    c1.abort();
    c2.abort();
    await Promise.all([
      Promise.resolve(p1).catch(() => {}),
      Promise.resolve(p2).catch(() => {}),
    ]);
    await vi.waitFor(() => expect(started.every((s) => s.aborted)).toBe(true));

    // スロットが即座に解放され、3 件目が 429 にならない
    claudeMock.streamComplete.mockResolvedValueOnce(editedContent);
    const third = await postJson("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });
    expect(third.res.status).toBe(200);
  });

  it("aborts /edit/candidate on client disconnect and frees the concurrency slot", async () => {
    const generationStarted = deferred();
    let received: AbortSignal | undefined;
    claudeMock.streamComplete.mockImplementation(
      (_prompt: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          received = opts.signal;
          opts.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          generationStarted.resolve();
        })
    );
    const controller = new AbortController();
    const pending = app.request("/api/edit/candidate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        file: filePath,
        line: 3,
        instruction: "Change the button label.",
      }),
      signal: controller.signal,
    });
    await generationStarted.promise;
    expect(received).toBeDefined();
    controller.abort();
    await Promise.resolve(pending).catch(() => {});
    await vi.waitFor(() => expect(received!.aborted).toBe(true));
  });

  it("aborts /edit/stream during LLM candidate selection (resolveSource)", async () => {
    // 同一ファイル内の 2 候補（スコア差 < 30 かつファイル跨ぎタイではない）で pickWithLLM を発火させる
    const srcDir = dirname(filePath);
    const candA = join(srcDir, "CandA.tsx");
    writeFileSync(
      candA,
      [
        `export function CandA() {`,
        `  return (`,
        `    <div>`,
        `      <button className="ambig-cta">One</button>`,
        `      <button className="ambig-cta">Two</button>`,
        `    </div>`,
        `  );`,
        `}`,
      ].join("\n")
    );
    const llmStarted = deferred();
    let llmSignal: AbortSignal | undefined;
    claudeMock.complete.mockImplementation(
      (_prompt: string, opts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          llmSignal = opts?.signal;
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          llmStarted.resolve();
        })
    );
    claudeMock.streamComplete.mockImplementation(() => {
      throw new Error("streamComplete should not be called after abort during resolve");
    });

    const controller = new AbortController();
    const pending = app.request("/api/edit/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        descriptor: {
          tag: "button",
          classes: ["ambig-cta"],
          attrs: {},
          domPath: "button.ambig-cta",
        },
        instruction: "Change the button label.",
      }),
      signal: controller.signal,
    });
    await llmStarted.promise;
    expect(llmSignal).toBeDefined();
    expect(llmSignal!.aborted).toBe(false);
    controller.abort();
    await Promise.resolve(pending).catch(() => {});
    await vi.waitFor(() => expect(llmSignal!.aborted).toBe(true));
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("rejects generations beyond the concurrency limit with 429 and frees the slot afterwards", async () => {
    const release = deferred();
    let started = 0;
    claudeMock.complete.mockImplementation(async () => {
      started++;
      await release.promise;
      return editedContent;
    });
    const body = {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    };
    const first = postJson("/api/edit", body);
    const second = postJson("/api/edit", body);
    await vi.waitFor(() => expect(started).toBe(2));
    const third = await postJson<{ error: string }>("/api/edit", body);
    expect(third.res.status).toBe(429);
    expect(third.body).toMatchObject({ code: "RATE_LIMITED", ok: false });
    expect(third.body.error).toContain("生成");
    const streamed = await postSse("/api/edit/stream", body);
    expect(streamed.res.status).toBe(429);
    release.resolve();
    expect((await first).res.status).toBe(200);
    expect((await second).res.status).toBe(200);
    claudeMock.complete.mockResolvedValue(editedContent);
    expect((await postJson("/api/edit", body)).res.status).toBe(200);
  });

  it("does not store completed generations after an A-B-A project switch", async () => {
    const bothGenerationsStarted = deferred();
    const releaseGenerations = deferred();
    const counts = { durationMs: 12, inputTokens: 43, outputTokens: 21 };
    const model = "claude-haiku-4-5";
    const usage = { ...counts, provider: "anthropic", model };
    let started = 0;
    claudeMock.complete.mockImplementation(async (_, opts) => {
      started++;
      if (started === 2) bothGenerationsStarted.resolve();
      await releaseGenerations.promise;
      opts.onUsage(counts);
      return editedContent;
    });

    const jsonGeneration = postJson<{ error: string }>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
      model,
    });
    const streamGeneration = postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
      model,
    });
    await bothGenerationsStarted.promise;

    const nextRoot = mkdtempSync(join(tmpdir(), "uim-api-generation-aba-"));
    mkdirSync(join(nextRoot, "src"), { recursive: true });
    writeFileSync(join(nextRoot, "src", "App.tsx"), originalContent, "utf8");
    await openProject(nextRoot, { command: "echo test-server-ready" });
    await getJson("/api/status");
    await openProject(root, { command: "echo test-server-ready" });
    await getJson("/api/status");

    releaseGenerations.resolve();
    const [jsonResult, streamResult] = await Promise.all([
      jsonGeneration,
      streamGeneration,
    ]);

    expect(jsonResult.res.status).toBe(409);
    expect(jsonResult.body.error).toBe(
      "プロジェクトが切り替わったため中断しました"
    );
    expect(jsonResult.body).toMatchObject({ usage });
    expect(streamResult.events.at(-1)).toMatchObject({
      type: "result",
      ok: false,
      error: "プロジェクトが切り替わったため中断しました",
      usage,
    });
    expect(__stores.proposalStore.size).toBe(0);
    rmSync(nextRoot, { recursive: true, force: true });
  });

  it("refines a previous pending proposal while keeping the disk file as the diff baseline", async () => {
    const firstProposed = editedContent.replace(
      "Saved successfully",
      "First pending version"
    );
    const refinedProposed = editedContent.replace(
      "Saved successfully",
      "Refined pending version"
    );
    claudeMock.complete.mockResolvedValueOnce(firstProposed);
    const first = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });
    const firstResult = first.events.at(-1)!;

    claudeMock.complete.mockResolvedValueOnce(refinedProposed);
    const second = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Make it more prominent.",
      previousProposalId: firstResult.proposalId,
    });
    const secondResult = second.events.at(-1)!;
    const secondPrompt = String(claudeMock.complete.mock.calls[1][0]);

    expect(secondPrompt).toContain("First pending version");
    expect(secondPrompt).toContain(
      "現在の作業版（ユーザーの前回の指示を反映済み）"
    );
    expect(secondResult).toMatchObject({ type: "result", ok: true });
    expect(String(secondResult.diff)).toContain("Save now");
    expect(String(secondResult.diff)).toContain("Refined pending version");
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);

    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: secondResult.proposalId,
    });
    expect(applied.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe(refinedProposed);
  });

  it("falls back to the current disk content when the refinement baseline bytes changed", async () => {
    const firstProposed = editedContent.replace(
      "Saved successfully",
      "First pending version"
    );
    claudeMock.complete.mockResolvedValueOnce(firstProposed);
    const first = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });
    const firstResult = first.events.at(-1)!;
    const interveningContent = originalContent.replace(
      "const label = \"Save now\";",
      "const label = \"Changed on disk\";"
    );
    writeFileSync(filePath, interveningContent, "utf8");
    claudeMock.complete.mockResolvedValueOnce(
      interveningContent.replace("Changed on disk", "Fresh proposal")
    );

    const second = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Make it more prominent.",
      previousProposalId: firstResult.proposalId,
    });
    const secondPrompt = String(claudeMock.complete.mock.calls[1][0]);

    expect(secondPrompt).toContain("Changed on disk");
    expect(secondPrompt).not.toContain("First pending version");
    expect(secondPrompt).not.toContain(
      "現在の作業版（ユーザーの前回の指示を反映済み）"
    );
    expect(second.events.at(-1)).toMatchObject({ type: "result", ok: true });
  });

  it("returns an explicit error when a supplied refinement proposal is missing", async () => {
    const { events } = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Make it more prominent.",
      previousProposalId: "missing-proposal",
    });

    expect(events.at(-1)).toMatchObject({
      type: "result",
      ok: false,
      error:
        "追い込み元の提案が見つかりませんでした（期限切れの可能性）。もう一度通常の指示からやり直してください。",
    });
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("includes ok:false in validation failure stream results", async () => {
    const { events } = await postSse("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "",
    });

    expect(events.at(-1)).toMatchObject({
      type: "result",
      ok: false,
      error: "指示が空です",
    });
  });

  it("ends the stream with a result when source resolution finds no file", async () => {
    const { events } = await postSse("/api/edit/stream", {
      descriptor: {
        tag: "definitely-absent-tag",
        classes: ["uim-no-match-unique"],
        attrs: {},
        domPath: "",
      },
      instruction: "Change this element.",
    });

    expect(events.map((event) => event.type)).toEqual(["stage", "result"]);
    expect(events.at(-1)).toMatchObject({
      type: "result",
      ok: false,
      confidence: "low",
      candidates: [],
    });
    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
  });

  it("ends the stream with the server error result shape when generation throws", async () => {
    claudeMock.complete.mockRejectedValueOnce(new Error("stream failed"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { events } = await postSse("/api/edit/stream", {
        descriptor: descriptorFor(filePath),
        instruction: "Change the button label.",
      });

      expect(events.at(-1)).toEqual({
        type: "result",
        ok: false,
        error: "stream failed",
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("creates a proposal with a unified diff without changing the file", async () => {
    const proposal = await requestProposal();

    expect(proposal).toMatchObject({
      ok: true,
      file: filePath,
      relFile: "src/App.tsx",
      confidence: "high",
    });
    expect(typeof proposal.proposalId).toBe("string");
    expect(proposal.proposalId.length).toBeGreaterThan(0);
    expect(proposal.diff).toContain("--- a/src/App.tsx");
    expect(proposal.diff).toContain("+++ b/src/App.tsx");
    expect(proposal.diff).toContain("@@");
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
  });

  it("creates a proposal from an explicit candidate file", async () => {
    claudeMock.complete.mockResolvedValueOnce(editedContent);

    const { res, body } = await postJson<ProposalBody>("/api/edit/candidate", {
      file: filePath,
      line: 8,
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      file: filePath,
      relFile: "src/App.tsx",
      line: 8,
      confidence: "medium",
    });
    expect(body.diff).toContain("Saved successfully");
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
  });

  it("keeps CRLF files CRLF when model output is LF-normalized", async () => {
    const originalCrLf = toCrLf(originalContent);
    const editedCrLf = toCrLf(editedContent);
    writeFileSync(filePath, originalCrLf, "utf8");
    claudeMock.complete.mockResolvedValueOnce(editedContent);

    const { res, body } = await postJson<ProposalBody>("/api/edit/candidate", {
      file: filePath,
      line: 4,
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);

    const diffLines = body.diff
      .split("\n")
      .map((line) => line.replace(/\r$/, ""));
    const removals = diffLines.filter(
      (line) => line.startsWith("-") && !line.startsWith("---")
    );
    const additions = diffLines.filter(
      (line) => line.startsWith("+") && !line.startsWith("+++")
    );
    expect(removals).toEqual(['-  const label = "Save now";']);
    expect(additions).toEqual(['+  const label = "Saved successfully";']);

    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: body.proposalId,
    });
    expect(applied.res.status).toBe(200);
    const appliedContent = readFileSync(filePath, "utf8");
    expect(appliedContent).toBe(editedCrLf);
    expect(countBareLf(appliedContent)).toBe(0);
  });

  it("allows trailing newline-only edits but rejects identical output", async () => {
    claudeMock.complete.mockResolvedValueOnce(originalContent);

    const identical = await postJson<{
      ok: false;
      proposalId?: string;
      error?: string;
    }>("/api/edit/candidate", {
      file: filePath,
      descriptor: descriptorFor(filePath),
      instruction: "Keep the file unchanged.",
    });

    expect(identical.res.status).toBe(200);
    expect(identical.body.ok).toBe(false);
    expect(identical.body.proposalId).toBeUndefined();
    expect(identical.body.error).toBe(
      "変更が生成されませんでした。指示をより具体的にしてください。"
    );
    expect(__stores.proposalStore.size).toBe(0);

    claudeMock.complete.mockResolvedValueOnce(
      `\`\`\`tsx\n${originalContent}\n\n\`\`\``
    );
    const trailingNewline = await postJson<ProposalBody>(
      "/api/edit/candidate",
      {
        file: filePath,
        descriptor: descriptorFor(filePath),
        instruction: "Add a final newline.",
      }
    );

    expect(trailingNewline.res.status).toBe(200);
    expect(trailingNewline.body.ok).toBe(true);
    expect(trailingNewline.body.diff).toContain("@@");

    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: trailingNewline.body.proposalId,
    });
    expect(applied.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe(`${originalContent}\n`);
  });

  it("preserves trailing LF newline when model returns a fenced code block", async () => {
    const originalWithLf = `${originalContent}\n`;
    const editedWithLf = `${editedContent}\n`;
    writeFileSync(filePath, originalWithLf, "utf8");
    claudeMock.complete.mockResolvedValueOnce(`\`\`\`tsx\n${editedContent}\n\`\`\``);

    const { res, body } = await postJson<ProposalBody>("/api/edit/candidate", {
      file: filePath,
      line: 4,
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.diff).not.toContain("\\ No newline at end of file");
    expect(__stores.proposalStore.get(body.proposalId)?.proposed).toBe(
      editedWithLf
    );

    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: body.proposalId,
    });
    expect(applied.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe(editedWithLf);
  });

  it("preserves trailing CRLF newline when model returns LF-normalized fenced code", async () => {
    const originalWithCrLf = `${toCrLf(originalContent)}\r\n`;
    const editedWithCrLf = `${toCrLf(editedContent)}\r\n`;
    writeFileSync(filePath, originalWithCrLf, "utf8");
    claudeMock.complete.mockResolvedValueOnce(`\`\`\`tsx\n${editedContent}\n\`\`\``);

    const { res, body } = await postJson<ProposalBody>("/api/edit/candidate", {
      file: filePath,
      line: 4,
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.diff).not.toContain("\\ No newline at end of file");
    expect(__stores.proposalStore.get(body.proposalId)?.proposed).toBe(
      editedWithCrLf
    );

    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: body.proposalId,
    });
    expect(applied.res.status).toBe(200);
    const appliedContent = readFileSync(filePath, "utf8");
    expect(appliedContent).toBe(editedWithCrLf);
    expect(countBareLf(appliedContent)).toBe(0);
  });

  it("does not add a trailing newline when the original file has none", async () => {
    writeFileSync(filePath, originalContent, "utf8");
    claudeMock.complete.mockResolvedValueOnce(`\`\`\`tsx\n${editedContent}\n\`\`\``);

    const { res, body } = await postJson<ProposalBody>("/api/edit/candidate", {
      file: filePath,
      line: 4,
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(__stores.proposalStore.get(body.proposalId)?.proposed).toBe(
      editedContent
    );
    expect(
      __stores.proposalStore.get(body.proposalId)?.proposed.endsWith("\n")
    ).toBe(false);
  });

  it("treats identical fenced model output as no-change for files with trailing LF", async () => {
    const originalWithLf = `${originalContent}\n`;
    writeFileSync(filePath, originalWithLf, "utf8");
    claudeMock.complete.mockResolvedValueOnce(
      `\`\`\`tsx\n${originalContent}\n\`\`\``
    );

    const { res, body } = await postJson<{
      ok: false;
      proposalId?: string;
      error?: string;
    }>("/api/edit/candidate", {
      file: filePath,
      line: 4,
      descriptor: descriptorFor(filePath),
      instruction: "Keep the file unchanged.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.proposalId).toBeUndefined();
    expect(body.error).toBe(
      "変更が生成されませんでした。指示をより具体的にしてください。"
    );
    expect(__stores.proposalStore.size).toBe(0);
  });

  it("uses a dynamic 4+ backtick fence in the edit prompt when file content contains triple backticks", async () => {
    const docOriginal = [
      "# Docs",
      "",
      "```ts",
      'const label = "Save now";',
      "```",
      "",
      "Footer",
      "",
    ].join("\n");
    const docEdited = docOriginal.replace("Save now", "Saved");
    writeFileSync(filePath, docOriginal, "utf8");
    claudeMock.complete.mockResolvedValueOnce(
      `\`\`\`\`markdown\n${docEdited.slice(0, -1)}\n\`\`\`\``
    );

    const { res, body } = await postJson<ProposalBody>("/api/edit/candidate", {
      file: filePath,
      line: 4,
      descriptor: descriptorFor(filePath),
      instruction: "Update code example label.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    const prompt = String(claudeMock.complete.mock.calls[0][0]);
    expect(prompt).toContain(`\n\`\`\`\`\n${docOriginal}\n\`\`\`\``);
    expect(__stores.proposalStore.get(body.proposalId)?.proposed).toBe(
      docEdited
    );
  });

  it("rejects candidate files outside the project root", async () => {
    const { res, body } = await postJson<{ error: string }>(
      "/api/edit/candidate",
      {
        file: join(root, "..", "outside.tsx"),
        descriptor: descriptorFor(filePath),
        instruction: "Change the button label.",
      }
    );

    expect(res.status).toBe(403);
    expect(body.error).toContain("範囲外");
    expect(claudeMock.complete).not.toHaveBeenCalled();
  });

  it("remaps before-preview source paths back to the real project root", async () => {
    const beforeDir = mkdtempSync(join(tmpdir(), "uim-before-route-"));
    const beforeFile = join(beforeDir, relative(root, filePath));
    mkdirSync(dirname(beforeFile), { recursive: true });
    writeFileSync(beforeFile, originalContent, "utf8");
    const getBeforeSpy = vi.spyOn(state, "getBefore").mockReturnValue({
      dir: beforeDir,
      root,
      mode: "snapshot",
    });
    try {
      claudeMock.complete.mockResolvedValueOnce(editedContent);
      const { res, body } = await postJson<ProposalBody>("/api/edit", {
        descriptor: descriptorFor(beforeFile),
        instruction: "Change the button label.",
      });

      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.file).toBe(filePath);
      expect(body.relFile).toBe("src/App.tsx");
    } finally {
      getBeforeSpy.mockRestore();
      rmSync(beforeDir, { recursive: true, force: true });
    }
  });

  it("remaps before-preview file URLs back to the real project root", async () => {
    const beforeDir = mkdtempSync(join(tmpdir(), "uim-before-url-route-"));
    const beforeFile = join(beforeDir, relative(root, filePath));
    mkdirSync(dirname(beforeFile), { recursive: true });
    writeFileSync(beforeFile, originalContent, "utf8");
    const getBeforeSpy = vi.spyOn(state, "getBefore").mockReturnValue({
      dir: beforeDir,
      root,
      mode: "snapshot",
    });
    try {
      claudeMock.complete.mockResolvedValueOnce(editedContent);
      const { res, body } = await postJson<ProposalBody>("/api/edit", {
        descriptor: descriptorFor(pathToFileURL(beforeFile).href),
        instruction: "Change the button label.",
      });

      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.file).toBe(filePath);
      expect(body.relFile).toBe("src/App.tsx");
    } finally {
      getBeforeSpy.mockRestore();
      rmSync(beforeDir, { recursive: true, force: true });
    }
  });

  it("applies an accepted proposal to the real file", async () => {
    const proposal = await requestProposal();

    const { res, body } = await postJson<{ ok: true; relFile: string }>(
      "/api/edit/apply",
      { proposalId: proposal.proposalId }
    );

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, relFile: "src/App.tsx" });
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);
  });

  it("refuses to apply while the same proposal is already in flight", async () => {
    const proposal = await requestProposal();
    __stores.inFlight.add(proposal.proposalId);

    const { res, body } = await postJson<{ error: string }>(
      "/api/edit/apply",
      { proposalId: proposal.proposalId }
    );

    expect(res.status).toBe(409);
    expect(body.error).toBe("この提案は現在処理中です。");
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
  });

  it("serializes concurrent apply operations for proposals targeting the same file", async () => {
    const firstContent = originalContent.replace(
      'const label = "Save now";',
      'const label = "First edit";'
    );
    const secondContent = originalContent.replace(
      'const label = "Save now";',
      'const label = "Second edit";'
    );
    const firstProposal = await requestProposal(firstContent);
    const secondProposal = await requestProposal(secondContent);

    const actualOpen = fsPromisesMock.actual.open;
    const actualWriteFile = fsPromisesMock.actual.writeFile;
    const firstWriteStarted = deferred();
    const releaseFirstWrite = deferred();
    let blockedWrite = false;
    let targetReads = 0;
    // 適用時の読み込みは open(O_NONBLOCK) + fstat + fd 読みなので、open の回数で読み込みを数える
    fsPromisesMock.open.mockImplementation(async (...args: any[]) => {
      if (String(args[0]) === filePath) targetReads++;
      return actualOpen(...args);
    });
    fsPromisesMock.writeFile.mockImplementation(async (...args: any[]) => {
      if (
        !blockedWrite &&
        String(args[0]).startsWith(`${filePath}.tmp-`)
      ) {
        blockedWrite = true;
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
      return actualWriteFile(...args);
    });

    const firstApply = postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: firstProposal.proposalId,
    });
    await firstWriteStarted.promise;
    expect(targetReads).toBe(1);

    const secondApply = postJson<{ error: string }>("/api/edit/apply", {
      proposalId: secondProposal.proposalId,
    });
    await delay(25);
    expect(targetReads).toBe(1);

    releaseFirstWrite.resolve();
    const [firstResult, secondResult] = await Promise.all([
      firstApply,
      secondApply,
    ]);

    expect(firstResult.res.status).toBe(200);
    expect(secondResult.res.status).toBe(409);
    expect(secondResult.body.error).toBe(
      "ファイルが変更されています。再提案してください。"
    );
    expect(readFileSync(filePath, "utf8")).toBe(firstContent);
    expect(__stores.undoStack).toHaveLength(1);
    expect(__stores.proposalStore.has(secondProposal.proposalId)).toBe(true);
  });

  it("serializes concurrent apply operations globally across different files", async () => {
    const otherFilePath = join(root, "src", "Other.tsx");
    writeFileSync(otherFilePath, originalContent, "utf8");
    const firstContent = originalContent.replace(
      'const label = "Save now";',
      'const label = "First file edit";'
    );
    const secondContent = originalContent.replace(
      'const label = "Save now";',
      'const label = "Second file edit";'
    );
    const firstProposal = await requestProposal(firstContent);
    claudeMock.complete.mockResolvedValueOnce(secondContent);
    const secondProposal = await postJson<ProposalBody>(
      "/api/edit/candidate",
      {
        file: otherFilePath,
        descriptor: descriptorFor(otherFilePath),
        instruction: "Change the button label.",
      }
    );
    expect(secondProposal.res.status).toBe(200);

    const actualWriteFile = fsPromisesMock.actual.writeFile;
    const firstWriteStarted = deferred();
    const releaseFirstWrite = deferred();
    let blockedWrite = false;
    fsPromisesMock.writeFile.mockImplementation(async (...args: any[]) => {
      if (
        !blockedWrite &&
        String(args[0]).startsWith(`${filePath}.tmp-`)
      ) {
        blockedWrite = true;
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
      return actualWriteFile(...args);
    });

    const firstApply = postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: firstProposal.proposalId,
    });
    await firstWriteStarted.promise;

    const secondApply = postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: secondProposal.body.proposalId,
    });
    const completedBeforeRelease = await Promise.race([
      secondApply.then(() => true),
      delay(50).then(() => false),
    ]);
    releaseFirstWrite.resolve();
    const [firstResult, secondResult] = await Promise.all([
      firstApply,
      secondApply,
    ]);

    expect(completedBeforeRelease).toBe(false);
    expect(firstResult.res.status).toBe(200);
    expect(secondResult.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe(firstContent);
    expect(readFileSync(otherFilePath, "utf8")).toBe(secondContent);
  });

  it("serializes undo then apply without resurrecting redo history", async () => {
    const otherFilePath = join(root, "src", "Other.tsx");
    writeFileSync(otherFilePath, originalContent, "utf8");
    const firstProposal = await requestProposal();
    claudeMock.complete.mockResolvedValueOnce(
      originalContent.replace("Save now", "Other saved")
    );
    const secondProposal = await postJson<ProposalBody>(
      "/api/edit/candidate",
      {
        file: otherFilePath,
        descriptor: descriptorFor(otherFilePath),
        instruction: "Change the other button label.",
      }
    );
    await postJson("/api/edit/apply", {
      proposalId: firstProposal.proposalId,
    });

    const actualWriteFile = fsPromisesMock.actual.writeFile;
    const undoWriteStarted = deferred();
    const releaseUndoWrite = deferred();
    let blockedWrite = false;
    fsPromisesMock.writeFile.mockImplementation(async (...args: any[]) => {
      if (!blockedWrite && String(args[0]).startsWith(`${filePath}.tmp-`)) {
        blockedWrite = true;
        undoWriteStarted.resolve();
        await releaseUndoWrite.promise;
      }
      return actualWriteFile(...args);
    });

    const undo = postJson<{ ok: true }>("/api/edit/undo", {});
    await undoWriteStarted.promise;
    const apply = postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: secondProposal.body.proposalId,
    });
    const applyCompletedEarly = await Promise.race([
      apply.then(() => true),
      delay(50).then(() => false),
    ]);

    expect(applyCompletedEarly).toBe(false);
    releaseUndoWrite.resolve();
    const [undoResult, applyResult] = await Promise.all([undo, apply]);

    expect(undoResult.res.status).toBe(200);
    expect(applyResult.res.status).toBe(200);
    expect(__stores.redoStack).toHaveLength(0);
    expect(__stores.undoStack).toHaveLength(1);
    expect(__stores.historyLog.map((entry) => entry.kind)).toEqual([
      "apply",
      "undo",
      "apply",
    ]);
  });

  it("aborts apply when the project changes after reading the file", async () => {
    const proposal = await requestProposal();
    const actualOpen = fsPromisesMock.actual.open;
    const readStarted = deferred();
    const releaseRead = deferred();
    let delayed = false;
    // 読み込み(open した fd)を済ませた直後で止め、その間にプロジェクトを切り替える
    fsPromisesMock.open.mockImplementation(async (...args: any[]) => {
      if (!delayed && String(args[0]) === filePath) {
        delayed = true;
        const handle = await actualOpen(...args);
        const actualRead = handle.read.bind(handle);
        let reading = false;
        handle.read = async (...readArgs: any[]) => {
          const result = await actualRead(...readArgs);
          if (!reading && result.bytesRead === 0) {
            reading = true;
            readStarted.resolve();
            await releaseRead.promise;
          }
          return result;
        };
        return handle;
      }
      return actualOpen(...args);
    });

    const oldRoot = root;
    const oldFilePath = filePath;
    const applyPromise = postJson<{ error: string }>("/api/edit/apply", {
      proposalId: proposal.proposalId,
    });
    await readStarted.promise;

    const nextRoot = mkdtempSync(join(tmpdir(), "uim-api-race-"));
    mkdirSync(join(nextRoot, "src"), { recursive: true });
    writeFileSync(join(nextRoot, "src", "App.tsx"), originalContent, "utf8");
    await openProject(nextRoot, { command: "echo test-server-ready" });
    root = nextRoot;
    filePath = join(nextRoot, "src", "App.tsx");

    releaseRead.resolve();
    const result = await applyPromise;

    expect(result.res.status).toBe(409);
    expect(result.body.error).toBe(
      "プロジェクトが切り替わったため中断しました"
    );
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.redoStack).toHaveLength(0);
    expect(__stores.historyLog).toHaveLength(0);
    expect(readFileSync(oldFilePath, "utf8")).toBe(originalContent);
    rmSync(oldRoot, { recursive: true, force: true });
  });

  it("reports undoDepth through apply, status, and undo", async () => {
    const proposal = await requestProposal();

    const applied = await postJson<{ ok: true; undoDepth: number }>(
      "/api/edit/apply",
      { proposalId: proposal.proposalId }
    );
    expect(applied.res.status).toBe(200);
    expect(applied.body.undoDepth).toBe(1);

    const status = await getJson<{ undoDepth: number }>("/api/status");
    expect(status.res.status).toBe(200);
    expect(status.body.undoDepth).toBe(1);

    const undone = await postJson<{ ok: true; undoDepth: number }>(
      "/api/edit/undo",
      {}
    );
    expect(undone.res.status).toBe(200);
    expect(undone.body.undoDepth).toBe(0);

    const statusAfterUndo = await getJson<{ undoDepth: number }>("/api/status");
    expect(statusAfterUndo.res.status).toBe(200);
    expect(statusAfterUndo.body.undoDepth).toBe(0);
  });

  it("undoes the last applied proposal", async () => {
    const proposal = await requestProposal();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });

    const { res, body } = await postJson<{ ok: true; relFile: string }>(
      "/api/edit/undo",
      {}
    );

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, relFile: "src/App.tsx" });
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
  });

  it("round-trips apply, undo, and redo while reporting stack depths", async () => {
    const proposal = await requestProposal();

    const applied = await postJson<{ ok: true; undoDepth: number }>(
      "/api/edit/apply",
      { proposalId: proposal.proposalId }
    );
    expect(applied.res.status).toBe(200);
    expect(applied.body.undoDepth).toBe(1);
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);

    const statusAfterApply = await getJson<{
      undoDepth: number;
      redoDepth: number;
    }>("/api/status");
    expect(statusAfterApply.body).toMatchObject({
      undoDepth: 1,
      redoDepth: 0,
    });

    const undone = await postJson<{
      ok: true;
      undoDepth: number;
      redoDepth: number;
    }>("/api/edit/undo", {});
    expect(undone.res.status).toBe(200);
    expect(undone.body).toMatchObject({ undoDepth: 0, redoDepth: 1 });
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);

    const redone = await postJson<{
      ok: true;
      undoDepth: number;
      redoDepth: number;
    }>("/api/edit/redo", {});
    expect(redone.res.status).toBe(200);
    expect(redone.body).toMatchObject({ undoDepth: 1, redoDepth: 0 });
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);
  });

  it("keeps the redo entry when the file changed after undo", async () => {
    const proposal = await requestProposal();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    await postJson("/api/edit/undo", {});
    const drifted = originalContent.replace("Save now", "Changed later");
    writeFileSync(filePath, drifted, "utf8");

    const redone = await postJson<{ error: string }>("/api/edit/redo", {});

    expect(redone.res.status).toBe(409);
    expect(redone.body.error).toMatch(/変更|やり直/);
    expect(__stores.redoStack).toHaveLength(1);
    expect(readFileSync(filePath, "utf8")).toBe(drifted);
  });

  it("clears the redo stack after a new apply", async () => {
    const firstProposal = await requestProposal();
    await postJson("/api/edit/apply", {
      proposalId: firstProposal.proposalId,
    });
    await postJson("/api/edit/undo", {});
    expect(__stores.redoStack).toHaveLength(1);

    const secondProposal = await requestProposal();
    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: secondProposal.proposalId,
    });

    expect(applied.res.status).toBe(200);
    expect(__stores.redoStack).toHaveLength(0);
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);
  });

  it("returns apply, undo, and redo history in newest-first order", async () => {
    const proposal = await requestProposal();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    await postJson("/api/edit/undo", {});
    await postJson("/api/edit/redo", {});

    const history = await getJson<{
      history: Array<{ kind: string; relFile: string }>;
    }>("/api/edit/history");

    expect(history.res.status).toBe(200);
    expect(history.body.history).toHaveLength(3);
    expect(history.body.history.map(({ kind, relFile }) => ({ kind, relFile })))
      .toEqual([
        { kind: "redo", relFile: "src/App.tsx" },
        { kind: "undo", relFile: "src/App.tsx" },
        { kind: "apply", relFile: "src/App.tsx" },
      ]);
  });

  it("§9-U3 rejects stale undo after Git discard and preserves HEAD", async () => {
    filePath = join(root, "a.txt");
    writeFileSync(filePath, "committed");
    expect(initGitRepo(root)).toBe(true);

    // 適用前の未コミット内容と HEAD を区別し、誤った書き戻しも検出する。
    writeFileSync(filePath, originalContent);
    const { proposalId } = await requestProposal();
    const applied = await postJson("/api/edit/apply", { proposalId });
    expect(applied.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);

    const discarded = await postJson("/api/git/discard", {
      file: "a.txt",
      expectedRoot: root,
      confirm: true,
    });
    expect(discarded.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe("committed");

    const undo = await postJson("/api/edit/undo", {});
    expect(undo.res.status).toBe(409);
    expect(undo.body.error).toBe("適用後にファイルが変更されているため取り消せません。");
    expect(readFileSync(filePath, "utf8")).toBe("committed");
  });

  it("refuses to undo while the same proposal is already in flight", async () => {
    const proposal = await requestProposal();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    __stores.inFlight.add(proposal.proposalId);

    const { res, body } = await postJson<{ error: string }>(
      "/api/edit/undo",
      {}
    );

    expect(res.status).toBe(409);
    expect(body.error).toBe("この提案は現在処理中です。");
    expect(__stores.undoStack).toHaveLength(1);
    expect(__stores.redoStack).toHaveLength(0);
    expect(__stores.historyLog).toHaveLength(1);
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);
  });

  it("aborts undo when the project changes after reading the file", async () => {
    const proposal = await requestProposal();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    const actualOpen = fsPromisesMock.actual.open;
    const readStarted = deferred();
    const releaseRead = deferred();
    let delayed = false;
    // 読み込み(open した fd)を済ませた直後で止め、その間にプロジェクトを切り替える
    fsPromisesMock.open.mockImplementation(async (...args: any[]) => {
      if (!delayed && String(args[0]) === filePath) {
        delayed = true;
        const handle = await actualOpen(...args);
        const actualRead = handle.read.bind(handle);
        let reading = false;
        handle.read = async (...readArgs: any[]) => {
          const result = await actualRead(...readArgs);
          if (!reading && result.bytesRead === 0) {
            reading = true;
            readStarted.resolve();
            await releaseRead.promise;
          }
          return result;
        };
        return handle;
      }
      return actualOpen(...args);
    });

    const oldRoot = root;
    const oldFilePath = filePath;
    const undoPromise = postJson<{ error: string }>("/api/edit/undo", {});
    await readStarted.promise;

    const nextRoot = mkdtempSync(join(tmpdir(), "uim-api-undo-race-"));
    mkdirSync(join(nextRoot, "src"), { recursive: true });
    writeFileSync(join(nextRoot, "src", "App.tsx"), originalContent, "utf8");
    await openProject(nextRoot, { command: "echo test-server-ready" });
    root = nextRoot;
    filePath = join(nextRoot, "src", "App.tsx");

    releaseRead.resolve();
    const result = await undoPromise;

    expect(result.res.status).toBe(409);
    expect(result.body.error).toBe(
      "プロジェクトが切り替わったため中断しました"
    );
    expect(__stores.undoStack).toHaveLength(0);
    expect(__stores.redoStack).toHaveLength(0);
    expect(__stores.historyLog).toHaveLength(0);
    expect(readFileSync(oldFilePath, "utf8")).toBe(editedContent);
    rmSync(oldRoot, { recursive: true, force: true });
  });

  it("refuses undo when the file changed after apply and keeps the undo entry", async () => {
    const proposal = await requestProposal();
    await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    const drifted = editedContent.replace("Saved successfully", "Changed later");
    writeFileSync(filePath, drifted, "utf8");

    const firstUndo = await postJson<{ error: string }>("/api/edit/undo", {});
    expect(firstUndo.res.status).toBe(409);
    expect(firstUndo.body.error).toBe(
      "適用後にファイルが変更されているため取り消せません。"
    );
    expect(readFileSync(filePath, "utf8")).toBe(drifted);

    writeFileSync(filePath, editedContent, "utf8");
    const secondUndo = await postJson<{ ok: true; undoDepth: number }>(
      "/api/edit/undo",
      {}
    );
    expect(secondUndo.res.status).toBe(200);
    expect(secondUndo.body.undoDepth).toBe(0);
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
  });

  it("clears edit stores after opening a different project", async () => {
    const proposal = await requestProposal();
    const applied = await postJson<{ ok: true; undoDepth: number }>(
      "/api/edit/apply",
      { proposalId: proposal.proposalId }
    );
    expect(applied.body.undoDepth).toBe(1);

    const oldRoot = root;
    const nextRoot = mkdtempSync(join(tmpdir(), "uim-api-next-"));
    mkdirSync(join(nextRoot, "src"), { recursive: true });
    writeFileSync(join(nextRoot, "src", "App.tsx"), originalContent, "utf8");
    await openProject(nextRoot, { command: "echo test-server-ready" });
    root = nextRoot;
    filePath = join(nextRoot, "src", "App.tsx");
    rmSync(oldRoot, { recursive: true, force: true });

    const status = await getJson<{ undoDepth: number }>("/api/status");
    expect(status.res.status).toBe(200);
    expect(status.body.undoDepth).toBe(0);

    const undo = await postJson<{ error: string }>("/api/edit/undo", {});
    expect(undo.res.status).toBe(404);
    expect(undo.body.error).toContain("元に戻せる適用がありません");
  });

  it("rejects a proposal and refuses to apply it afterwards", async () => {
    const proposal = await requestProposal();

    const rejected = await postJson<{ ok: true }>("/api/edit/reject", {
      proposalId: proposal.proposalId,
    });
    expect(rejected.res.status).toBe(200);
    expect(rejected.body).toEqual({ ok: true });

    const apply = await postJson<{ error: string }>("/api/edit/apply", {
      proposalId: proposal.proposalId,
    });
    expect(apply.res.status).toBe(404);
    expect(apply.body.error).toMatch(/提案が見つかりません|not found/i);
  });

  it("refuses to apply a proposal when the file changed after proposal creation", async () => {
    const proposal = await requestProposal();
    const externallyEdited = originalContent.replace(
      "Save now",
      "External change"
    );
    writeFileSync(filePath, externallyEdited, "utf8");

    const { res, body } = await postJson<{ error: string }>(
      "/api/edit/apply",
      { proposalId: proposal.proposalId }
    );

    expect(res.status).toBe(409);
    expect(body.error).toMatch(/変更|conflict|再提案/i);
    expect(readFileSync(filePath, "utf8")).toBe(externallyEdited);
  });

  it("compares raw bytes during apply drift checks", async () => {
    const proposal = await requestProposal();
    const invalidUtf8 = Buffer.from([0x82, 0xa0, 0x0a]);
    writeFileSync(filePath, invalidUtf8);

    const { res, body } = await postJson<{ error: string }>(
      "/api/edit/apply",
      { proposalId: proposal.proposalId }
    );

    expect(res.status).toBe(409);
    expect(body.error).toMatch(/変更|再提案/);
    expect(readFileSync(filePath)).toEqual(invalidUtf8);
  });

  it("refuses to edit non-UTF-8 files without overwriting their bytes", async () => {
    const shiftJisLikeBytes = Buffer.from([0x82, 0xa0, 0x82, 0xa2, 0x0a]);
    writeFileSync(filePath, shiftJisLikeBytes);

    const { res, body } = await postJson<{
      ok: false;
      error: string;
      proposalId?: string;
    }>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change this file.",
    });

    expect(res.status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.error).toBe(
      "このファイルはUTF-8ではないため安全に編集できません。"
    );
    expect(body.proposalId).toBeUndefined();
    expect(claudeMock.complete).not.toHaveBeenCalled();
    expect(readFileSync(filePath)).toEqual(shiftJisLikeBytes);
  });

  it("strips UTF-8 BOM from the diff and preserves it on apply", async () => {
    const bomContent = `\uFEFF${originalContent}`;
    writeFileSync(filePath, bomContent, "utf8");
    const proposal = await requestProposal(editedContent);

    expect(proposal.diff).not.toContain("\uFEFF");

    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: proposal.proposalId,
    });
    expect(applied.res.status).toBe(200);
    const raw = readFileSync(filePath);
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(raw.toString("utf8")).toBe(`\uFEFF${editedContent}`);
  });

  it("logs a structured server error line without leaking the API key", async () => {
    const previousKey = process.env.ANTHROPIC_API_KEY;
    // nosemgrep: ajinabraham.njsscan.generic.hardcoded_secrets.node_api_key -- 伏せ字化の検証用ダミー値
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-secret";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 読み込みが EISDIR で失敗すると(open した fd の read が失敗する想定)、500 とエラーログ 1 行になる。
      fsPromisesMock.open.mockImplementation(async (...args: any[]) => {
        if (String(args[0]) === filePath) {
          throw Object.assign(
            new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`),
            { code: "EISDIR", errno: -21, syscall: "read", path: filePath }
          );
        }
        return fsPromisesMock.actual.open(...args);
      });
      const { res, body } = await postJson<{ error: string }>("/api/edit/candidate", {
        file: filePath,
        instruction: "Change the button label.",
      });

      expect(res.status).toBe(500);
      expect(body.error).toBeTruthy();
      expect(spy).toHaveBeenCalledTimes(1);
      const line = String(spy.mock.calls[0][0]);
      const logged = JSON.parse(line) as Record<string, unknown>;
      expect(logged).toMatchObject({
        level: "error",
        method: "POST",
        route: "/api/edit/candidate",
      });
      expect(line).not.toContain("sk-ant-test-secret");
      expect(claudeMock.complete).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousKey;
    }
  });

  it("guards candidate/apply against traversal while allowing in-root paths", async () => {
    const outsideAbs = await postJson<{ error: string }>("/api/edit/candidate", {
      file: "/etc/passwd",
      instruction: "Change it.",
    });
    expect(outsideAbs.res.status).toBe(403);
    expect(outsideAbs.body.error).toContain("範囲外");

    const outsideRel = await postJson<{ error: string }>("/api/edit/candidate", {
      file: join(root, "..", "uim-outside.txt"),
      instruction: "Change it.",
    });
    expect(outsideRel.res.status).toBe(403);
    expect(outsideRel.body.error).toContain("範囲外");
    expect(claudeMock.complete).not.toHaveBeenCalled();

    const inRootFile = join(root, "src", "read-write.txt");
    writeFileSync(inRootFile, "before", "utf8");
    claudeMock.complete.mockResolvedValueOnce("inside");
    const candidate = await postJson<ProposalBody>("/api/edit/candidate", {
      file: inRootFile,
      instruction: "Change it.",
    });
    expect(candidate.res.status).toBe(200);
    expect(candidate.body.ok).toBe(true);

    const applied = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: candidate.body.proposalId,
    });
    expect(applied.res.status).toBe(200);
    expect(readFileSync(inRootFile, "utf8")).toBe("inside");
  });

  it("rejects candidates and applies that escape the root through a symlink", async () => {
    const outside = mkdtempSync(join(tmpdir(), "uim-symlink-outside-"));
    const swapped = join(root, "src", "swapped.txt");
    try {
      writeFileSync(join(outside, "outside-target.txt"), "outside", "utf8");
      try {
        // Windows の一般ユーザーでも作れる junction を使う(POSIX では type は無視される)。
        symlinkSync(outside, join(root, "src", "escape-dir"), "junction");
        symlinkSync(join(outside, "outside-target.txt"), join(root, "src", "escape-file.txt"));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") return; // symlink 権限が無い環境
        throw err;
      }

      const viaFileLink = await postJson<{ error: string }>("/api/edit/candidate", {
        file: join(root, "src", "escape-file.txt"),
        instruction: "Change it.",
      });
      expect(viaFileLink.res.status).toBe(403);

      const viaDirLink = await postJson<{ error: string }>("/api/edit/candidate", {
        file: join(root, "src", "escape-dir", "outside-target.txt"),
        instruction: "Change it.",
      });
      expect(viaDirLink.res.status).toBe(403);

      const newViaDirLink = await postJson<{ error: string }>("/api/edit/candidate", {
        file: join(root, "src", "escape-dir", "planted.txt"),
        instruction: "Change it.",
      });
      expect(newViaDirLink.res.status).toBe(403);
      expect(existsSync(join(outside, "planted.txt"))).toBe(false);
      expect(claudeMock.complete).not.toHaveBeenCalled();

      // 候補作成後に対象を root 外への symlink に差し替えても、apply は書き込まない。
      writeFileSync(swapped, "outside", "utf8");
      claudeMock.complete.mockResolvedValueOnce("overwritten");
      const candidate = await postJson<ProposalBody>("/api/edit/candidate", {
        file: swapped,
        instruction: "Change it.",
      });
      expect(candidate.res.status).toBe(200);
      unlinkSync(swapped);
      symlinkSync(join(outside, "outside-target.txt"), swapped);
      const applied = await postJson<{ error: string }>("/api/edit/apply", {
        proposalId: candidate.body.proposalId,
      });
      expect(applied.res.status).toBe(403);
      expect(readFileSync(join(outside, "outside-target.txt"), "utf8")).toBe("outside");
      expect(readdirSync(outside).filter((n) => n.includes(".tmp-"))).toEqual([]);
    } finally {
      rmSync(join(root, "src", "escape-dir"), { force: true });
      rmSync(join(root, "src", "escape-file.txt"), { force: true });
      rmSync(swapped, { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("keeps the original file when atomic file replacement fails during apply", async () => {
    const proposal = await requestProposal();
    const actualRename = fsPromisesMock.actual.rename;
    const actualUnlink = fsPromisesMock.actual.unlink;
    const unlinked: string[] = [];
    fsPromisesMock.rename.mockImplementation(async (...args: any[]) => {
      if (String(args[1]) === filePath) throw new Error("rename failed");
      return actualRename(...args);
    });
    fsPromisesMock.unlink.mockImplementation(async (...args: any[]) => {
      unlinked.push(String(args[0]));
      return actualUnlink(...args);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await postJson<{ error: string }>("/api/edit/apply", {
        proposalId: proposal.proposalId,
      });

      expect(result.res.status).toBe(500);
      expect(result.body.error).toContain("rename failed");
      expect(readFileSync(filePath, "utf8")).toBe(originalContent);
      expect(unlinked).toHaveLength(1);
      expect(existsSync(unlinked[0])).toBe(false);
      expect(__stores.undoStack).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not store a proposal when Claude returns a truncated response", async () => {
    claudeMock.complete.mockRejectedValueOnce(
      new claudeMock.TruncatedError("truncated")
    );

    const proposal = await postJson<{
      ok: false;
      proposalId?: string;
      error?: string;
      summary?: string;
    }>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(proposal.res.status).toBe(200);
    expect(proposal.body).toMatchObject({ ok: false, code: "OUTPUT_TRUNCATED" });
    expect(proposal.body.proposalId).toBeUndefined();
    expect(proposal.body.error).toBe(
      "ファイルが大きすぎて完全な編集を生成できませんでした。ファイルを分割するか対象箇所を絞ってください。"
    );
    expect("summary" in proposal.body).toBe(false);
    expect(__stores.proposalStore.size).toBe(0);

    const apply = await postJson<{ error: string }>("/api/edit/apply", {
      proposalId: "00000000-0000-4000-8000-000000000000",
    });
    expect(apply.res.status).toBe(404);
    expect(apply.body.error).toMatch(/提案が見つかりません|not found/i);
  });

  it("returns an error field when no edit is generated", async () => {
    claudeMock.complete.mockResolvedValueOnce(originalContent);

    const proposal = await postJson<{
      ok: false;
      proposalId?: string;
      error?: string;
      summary?: string;
    }>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change the button label.",
    });

    expect(proposal.res.status).toBe(200);
    expect(proposal.body.ok).toBe(false);
    expect(proposal.body.proposalId).toBeUndefined();
    expect(proposal.body.error).toBe(
      "変更が生成されませんでした。指示をより具体的にしてください。"
    );
    expect("summary" in proposal.body).toBe(false);
    expect(__stores.proposalStore.size).toBe(0);
  });
});

describe("git API", () => {
  it("rejects non-string commit messages", async () => {
    const result = await postJson<{ error: string }>("/api/git/commit", {
      message: 42,
    });

    expect(result.res.status).toBe(400);
    expect(result.body.error).toBe(
      "commit message は文字列である必要があります"
    );
  });

  it("returns 409 when there is nothing to commit", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }

    const result = await postJson<{ error: string }>("/api/git/commit", {
      message: "No changes",
    });

    expect(result.res.status).toBe(409);
    expect(result.body.error).toBe("コミットする変更がありません");
  }, 15_000);

  it("commits a root merge whose result matches HEAD", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }
    const originalHead = String(runGit(["rev-parse", "HEAD"]).stdout).trim();
    const branch = String(runGit(["branch", "--show-current"]).stdout).trim();
    for (const args of [
      ["checkout", "-b", "topic"],
      ["commit", "--allow-empty", "-m", "Topic change"],
      ["checkout", branch],
      ["merge", "--no-commit", "--no-ff", "-s", "ours", "topic"],
    ]) {
      const git = runGit(args);
      expect(git.status, String(git.stderr)).toBe(0);
    }
    const topicHead = String(runGit(["rev-parse", "MERGE_HEAD"]).stdout).trim();
    expect(topicHead).toMatch(/^[0-9a-f]+$/);
    expect(runGit(["diff", "--cached", "--quiet"]).status).toBe(0);

    const result = await postJson<{ ok: true }>("/api/git/commit", {
      message: "Complete merge",
    });

    expect(result.res.status).toBe(200);
    expect(result.body.ok).toBe(true);
    const parents = runGit(["show", "-s", "--format=%P", "HEAD"]);
    expect(String(parents.stdout).trim()).toBe(`${originalHead} ${topicHead}`);
  }, 15_000);

  it("commits working-tree changes after staging them", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }
    writeFileSync(filePath, editedContent, "utf8");

    const result = await postJson<{ ok: true }>("/api/git/commit", {
      message: "Apply edit",
    });

    expect(result.res.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(String(runGit(["log", "-1", "--pretty=%B"]).stdout).trim()).toBe(
      "Apply edit"
    );
    expect(String(runGit(["status", "--porcelain"]).stdout).trim()).toBe("");
  }, 15_000);

  it.each([
    ["が.txt", "か\u3099.txt"],
    ["Case.txt", "case.txt"],
  ])("accepts a realpath spelling variant of %s for diff and discard", async (file, diskName) => {
    expect(initGitRepo(root)).toBe(true);
    const path = join(root, file);
    writeFileSync(path, "new content\n");
    // Linux でも macOS / Windows の実体パス表記を再現する。
    const original = pathPolicy.realpathOrNearest;
    const spy = vi.spyOn(pathPolicy, "realpathOrNearest").mockImplementation(
      abs => abs === path ? join(root, diskName) : original(abs)
    );
    try {
      const diff = await getJson("/api/git/diff?" + new URLSearchParams({ file }));
      expect(diff.res.status).toBe(200);
      expect(diff.body.diff).toContain("+new content");
      const discard = await postJson("/api/git/discard", { file, expectedRoot: root, confirm: true });
      expect(discard.res.status).toBe(200);
      expect(existsSync(path)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects protected paths before trying to resolve an invalid descendant", async () => {
    writeFileSync(join(root, ".hidden"), "file");
    const result = await getJson("/api/git/diff?file=.hidden/child");
    expect(result.res.status).toBe(403);
    expect(result.body.code).toBe("PROTECTED_PATH");
  });

  it("keeps changes when expanded untracked entries exceed maxBuffer", async () => {
    expect(initGitRepo(root)).toBe(true);
    mkdirSync(join(root, "generated"));
    for (let i = 0; i < 40; i++) writeFileSync(join(root, "generated", i + ".txt"), "");
    const limit = __limits.gitMaxBuffer;
    try {
      __limits.gitMaxBuffer = 256;
      const result = await getJson("/api/git/status");
      expect(result.res.status).toBe(200);
      expect(result.body.changes).toContain("?? generated/");
      expect(result.body.head).toMatch(/^[a-f0-9]{40}$/);
      expect(result.body.entries).toBeUndefined();
    } finally {
      __limits.gitMaxBuffer = limit;
    }
  });

  it("returns non-ASCII filenames without octal escaping in /api/git/status", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }
    expect(runGit(["config", "core.quotepath", "true"]).status).toBe(0);

    const trackedJp = join(root, "src", "ボタン.tsx");
    writeFileSync(trackedJp, "export const Button = () => <button>前</button>;\n", "utf8");
    expect(runGit(["add", "-A"]).status).toBe(0);
    expect(runGit(["commit", "--no-gpg-sign", "-m", "Add Japanese file"]).status).toBe(0);

    writeFileSync(trackedJp, "export const Button = () => <button>後</button>;\n", "utf8");
    const untrackedJp = join(root, "src", "見出し.tsx");
    writeFileSync(untrackedJp, "export const Heading = () => <h1>見出し</h1>;\n", "utf8");

    const result = await getJson<{ changes: string[] }>("/api/git/status");

    expect(result.res.status).toBe(200);
    expect(result.body.changes).toContain(" M src/ボタン.tsx");
    expect(result.body.changes).toContain("?? src/見出し.tsx");
    for (const line of result.body.changes) {
      expect(line).not.toContain("\r");
      expect(line).not.toMatch(/\\[0-7]{3}/);
    }
  }, 15_000);

  it("decodes valid UTF-8 git status lines and preserves distinct invalid UTF-8 bytes", () => {
    const validUtf8 = Buffer.from("?? src/見出し.tsx", "utf8");
    expect(decodeGitStatusLine(validUtf8)).toBe("?? src/見出し.tsx");

    const invalidFe = Buffer.concat([
      Buffer.from("?? src/", "ascii"),
      Buffer.from([0xfe]),
      Buffer.from(".tsx", "ascii"),
    ]);
    const invalidFf = Buffer.concat([
      Buffer.from("?? src/", "ascii"),
      Buffer.from([0xff]),
      Buffer.from(".tsx", "ascii"),
    ]);

    const decodedFe = decodeGitStatusLine(invalidFe);
    const decodedFf = decodeGitStatusLine(invalidFf);

    expect(decodedFe).not.toContain("\uFFFD");
    expect(decodedFf).not.toContain("\uFFFD");
    expect(decodedFe).not.toBe(decodedFf);
    expect(decodedFe).toBe("?? src/\\376.tsx");
    expect(decodedFf).toBe("?? src/\\377.tsx");
  });
});

describe("project switch while a history write is in flight", () => {
  it.each(["apply", "undo", "redo"] as const)(
    "lets %s finish and record history before /project/open switches the root",
    async (kind) => {
      const proposal = await requestProposal();
      if (kind !== "apply") {
        await postJson("/api/edit/apply", { proposalId: proposal.proposalId });
      }
      if (kind === "redo") await postJson("/api/edit/undo", {});

      const actualRename = fsPromisesMock.actual.rename;
      const renameStarted = deferred();
      const releaseRename = deferred();
      let delayed = false;
      fsPromisesMock.rename.mockImplementation(async (...args: any[]) => {
        if (!delayed && String(args[1]) === filePath) {
          delayed = true;
          renameStarted.resolve();
          await releaseRename.promise;
        }
        return actualRename(...args);
      });

      const oldRoot = root;
      const oldFilePath = filePath;
      const writePromise = postJson<{ ok?: boolean; error?: string }>(
        kind === "apply" ? "/api/edit/apply" : `/api/edit/${kind}`,
        kind === "apply" ? { proposalId: proposal.proposalId } : {}
      );
      await renameStarted.promise;

      const nextRoot = mkdtempSync(join(tmpdir(), "uim-api-switch-"));
      mkdirSync(join(nextRoot, "src"), { recursive: true });
      writeFileSync(join(nextRoot, "src", "App.tsx"), originalContent, "utf8");
      const openPromise = postJson<{ info?: { root: string } }>(
        "/api/project/open",
        { path: nextRoot, runCommand: "echo test-server-ready" },
        { host: "localhost:5174" }
      );
      await delay(100);
      // 書き込み完了前にルートが切り替わってはならない
      const rootDuringWrite = state.getRoot();
      releaseRename.resolve();
      const result = await writePromise;
      const opened = await openPromise;
      expect(rootDuringWrite).toBe(oldRoot);
      expect(result.res.status).toBe(200);
      expect(result.body).toMatchObject({
        ok: true,
        undoDepth: kind === "undo" ? 0 : 1,
      });
      expect(readFileSync(oldFilePath, "utf8")).toBe(
        kind === "undo" ? originalContent : editedContent
      );

      // "echo" は常駐しないので起動自体は失敗し得る。検証対象はルート切替の順序のみ
      expect([200, 500]).toContain(opened.res.status);
      expect(state.getRoot()).toBe(nextRoot);
      root = nextRoot;
      filePath = join(nextRoot, "src", "App.tsx");
      rmSync(oldRoot, { recursive: true, force: true });
    }
  );

  it("rejects history writes with 409 while a project switch is waiting instead of queueing behind it", async () => {
    const proposal = await requestProposal();
    const actualRename = fsPromisesMock.actual.rename;
    const renameStarted = deferred();
    const releaseRename = deferred();
    let delayed = false;
    fsPromisesMock.rename.mockImplementation(async (...args: any[]) => {
      if (!delayed && String(args[1]) === filePath) {
        delayed = true;
        renameStarted.resolve();
        await releaseRename.promise;
      }
      return actualRename(...args);
    });

    const oldRoot = root;
    const writePromise = postJson("/api/edit/apply", { proposalId: proposal.proposalId });
    await renameStarted.promise;

    const nextRoot = mkdtempSync(join(tmpdir(), "uim-api-switch-"));
    mkdirSync(join(nextRoot, "src"), { recursive: true });
    writeFileSync(join(nextRoot, "src", "App.tsx"), originalContent, "utf8");
    const openPromise = postJson(
      "/api/project/open",
      { path: nextRoot, runCommand: "echo test-server-ready" },
      { host: "localhost:5174" }
    );
    await delay(50);

    // 切替待ちの間に来た undo / redo は、切替(dev server 起動を含む)の後ろに並ばず即座に断る
    for (const kind of ["undo", "redo"] as const) {
      const rejected = await postJson<{ error?: string }>(`/api/edit/${kind}`, {});
      expect(rejected.res.status).toBe(409);
      expect(rejected.body.error).toContain("切り替え中");
    }

    releaseRename.resolve();
    expect((await writePromise).res.status).toBe(200);
    await openPromise;
    expect(state.getRoot()).toBe(nextRoot);
    root = nextRoot;
    filePath = join(nextRoot, "src", "App.tsx");
    rmSync(oldRoot, { recursive: true, force: true });
  });
});

describe("internal error details", () => {
  function eacces(path: string): Error {
    return Object.assign(
      new Error(`EACCES: permission denied, open '${path}'`),
      { code: "EACCES", errno: -13, syscall: "open", path }
    );
  }

  it.each(["/api/edit", "/api/edit/stream"] as const)(
    "%s returns a classified message instead of the absolute path on EACCES",
    async (route) => {
      fsPromisesMock.open.mockImplementation(async (...args: any[]) => {
        // 提案生成のバイト読み (open + fstat + fd 読み) だけを失敗させる。resolver の utf8 読みは通す
        if (String(args[0]) === filePath) throw eacces(filePath);
        return fsPromisesMock.actual.open(...args);
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const request = {
          descriptor: descriptorFor(filePath),
          instruction: "Change the button label.",
        };
        let error: unknown;
        if (route === "/api/edit") {
          const { body } = await postJson<{ error: string }>(route, request);
          error = body.error;
        } else {
          const { events } = await postSse(route, request);
          error = events.find((event) => event.type === "result")?.error;
        }

        expect(error).toEqual(expect.stringContaining("ソースファイルを読めませんでした"));
        expect(String(error)).not.toContain(root);
        expect(String(error)).not.toContain("EACCES");
        const logged = errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
        expect(logged).toContain("EACCES");
      } finally {
        errorSpy.mockRestore();
      }
    }
  );
});

describe("file write hardening", () => {
  const posix = process.platform !== "win32";
  // umask を変えられない環境(worker thread 等)では umask 依存のケースだけ skip する。
  const canSetUmask = (() => {
    if (!posix) return false;
    try {
      process.umask(process.umask(0o022));
      return true;
    } catch {
      return false;
    }
  })();

  async function withUmask<T>(mask: number, fn: () => Promise<T>): Promise<T> {
    const old = process.umask(mask);
    try {
      return await fn();
    } finally {
      process.umask(old);
    }
  }

  function tempLeftovers(dir: string): string[] {
    return readdirSync(dir).filter((n) => n.includes(".tmp-") || n.includes(".uim-umask-"));
  }

  // HTTP 経路は新規ファイルを作らない(任意パス書き込み API は削除済み)ため、atomicWrite を直接呼んで担保する。
  it.skipIf(!canSetUmask).each([
    [0o022, 0o644],
    [0o077, 0o600],
  ])("atomicWrite creates a new file with 0666 & ~umask (umask %o -> %o)", async (mask, expected) => {
    const dir = join(root, "src");
    const target = join(dir, `brand-new-${mask.toString(8)}.txt`);
    await withUmask(mask, () => atomicWrite(target, "new", root));
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(statSync(target).mode & 0o777).toBe(expected);
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("atomicWrite creates a new file without leaving temp files", async () => {
    const dir = join(root, "src");
    const target = join(dir, "brand-new.txt");
    await atomicWrite(target, "new", root);
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(tempLeftovers(dir)).toEqual([]);
  });

  it("atomicWrite throws for a directory target and leaves it untouched", async () => {
    const dir = join(root, "src");
    const target = join(dir, "a-directory");
    mkdirSync(target);
    const before = readdirSync(dir).sort();
    await expect(atomicWrite(target, "new", root)).rejects.toThrow();
    expect(statSync(target).isDirectory()).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(before);
  });

  it.skipIf(!posix)("atomicWrite creates the temp file for a new file with 0600 before setting the final mode", async () => {
    const actualWriteFile = fsPromisesMock.actual.writeFile;
    const tempModes: number[] = [];
    fsPromisesMock.writeFile.mockImplementation(async (...args: any[]) => {
      const result = await actualWriteFile(...args);
      if (String(args[0]).includes(".tmp-")) {
        tempModes.push(statSync(String(args[0])).mode & 0o777);
      }
      return result;
    });
    const target = join(root, "src", "brand-new.txt");
    await atomicWrite(target, "new", root);
    expect(tempModes).toEqual([0o600]);
    expect(readFileSync(target, "utf8")).toBe("new");
  });

  it.skipIf(!posix)("atomicWrite re-checks the resolved target after a concurrent write to the same file through an alias", async () => {
    mkdirSync(join(root, "real"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    const safe = join(root, "real", "ok.txt");
    const protectedFile = join(root, ".git", "description");
    writeFileSync(safe, "SAFE", "utf8");
    writeFileSync(protectedFile, "GIT_DESCRIPTION", "utf8");
    const alias = join(root, "src", "alias.txt");
    symlinkSync("../real/ok.txt", alias);

    // atomicWrite 自体はロックを持たない(apply は withFileLock で包む)。ここでは両方の一時ファイル
    // 書き込みを止めて「2 本目が 1 本目の完了を待っている」状態を作り、その間に別名を差し替える。
    const actualWriteFile = fsPromisesMock.actual.writeFile;
    const firstStarted = deferred();
    const secondStarted = deferred();
    const release = deferred();
    let started = 0;
    fsPromisesMock.writeFile.mockImplementation(async (...args: any[]) => {
      if (String(args[0]).includes(".tmp-")) {
        started += 1;
        (started === 1 ? firstStarted : secondStarted).resolve();
        await release.promise;
      }
      return actualWriteFile(...args);
    });

    const first = atomicWrite(safe, "FIRST", root);
    await firstStarted.promise;
    const second = atomicWrite(alias, "SECOND", root);
    await secondStarted.promise;
    unlinkSync(alias);
    symlinkSync("../.git/description", alias);
    release.resolve();

    const [firstResult, secondResult] = await Promise.allSettled([first, second]);
    expect(firstResult.status).toBe("fulfilled");
    expect(secondResult.status).toBe("rejected");
    expect((secondResult as PromiseRejectedResult).reason).toBeInstanceOf(WriteTargetRejectedError);
    expect(readFileSync(protectedFile, "utf8")).toBe("GIT_DESCRIPTION");
    expect(readFileSync(safe, "utf8")).toBe("FIRST");
    expect(readdirSync(join(root, ".git")).filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(join(root, "real")).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  it.skipIf(!posix)("a writer waiting on the file lock re-checks the target after acquiring it", async () => {
    mkdirSync(join(root, "real"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    const safe = join(root, "real", "ok.txt");
    const protectedFile = join(root, ".git", "description");
    writeFileSync(safe, "SAFE", "utf8");
    writeFileSync(protectedFile, "GIT_DESCRIPTION", "utf8");
    const alias = join(root, "src", "alias.txt");
    symlinkSync("../real/ok.txt", alias);

    // 1 本目が実体のロックを持っている間に、別名経由の 2 本目が同じ鍵(実体パス)で待つ。
    const holding = deferred();
    const releaseFirst = deferred();
    const first = withFileLock(safe, async () => {
      holding.resolve();
      await releaseFirst.promise;
      await atomicWrite(safe, "FIRST", root);
    });
    await holding.promise;
    let secondEntered = false;
    const second = withFileLock(alias, async () => {
      secondEntered = true;
      await atomicWrite(alias, "SECOND", root);
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondEntered).toBe(false); // 2 本目は確かにロック待ち
    unlinkSync(alias);
    symlinkSync("../.git/description", alias);
    releaseFirst.resolve();

    const [firstResult, secondResult] = await Promise.allSettled([first, second]);
    expect(firstResult.status).toBe("fulfilled");
    expect(secondResult.status).toBe("rejected");
    expect((secondResult as PromiseRejectedResult).reason).toBeInstanceOf(WriteTargetRejectedError);
    expect(readFileSync(protectedFile, "utf8")).toBe("GIT_DESCRIPTION");
    expect(readFileSync(safe, "utf8")).toBe("FIRST");
    expect(readdirSync(join(root, ".git")).filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(join(root, "real")).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  it.skipIf(!posix)("apply re-checks the resolved target when a symlink is swapped mid-write", async () => {
    mkdirSync(join(root, "real"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    const safe = join(root, "real", "ok.txt");
    const protectedFile = join(root, ".git", "description");
    writeFileSync(safe, "SAFE", "utf8");
    writeFileSync(protectedFile, "GIT_DESCRIPTION", "utf8");
    const alias = join(root, "src", "alias.txt");
    symlinkSync("../real/ok.txt", alias);

    claudeMock.complete.mockResolvedValueOnce("SECOND");
    const candidate = await postJson<ProposalBody>("/api/edit/candidate", {
      file: alias,
      instruction: "Change it.",
    });
    expect(candidate.res.status).toBe(200);

    const actualWriteFile = fsPromisesMock.actual.writeFile;
    const writeStarted = deferred();
    const releaseWrite = deferred();
    let blocked = false;
    fsPromisesMock.writeFile.mockImplementation(async (...args: any[]) => {
      if (!blocked && String(args[0]).includes(".tmp-")) {
        blocked = true;
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      return actualWriteFile(...args);
    });

    // apply が検査・ロック取得を終えて一時ファイルを書いている間に、alias を保護パスへ差し替える。
    const applying = postJson<{ error: string }>("/api/edit/apply", {
      proposalId: candidate.body.proposalId,
    });
    await writeStarted.promise;
    unlinkSync(alias);
    symlinkSync("../.git/description", alias);
    releaseWrite.resolve();

    const result = await applying;
    expect(result.res.status).toBe(403);
    expect(readFileSync(protectedFile, "utf8")).toBe("GIT_DESCRIPTION");
    expect(readFileSync(safe, "utf8")).toBe("SAFE");
    expect(readdirSync(join(root, ".git")).filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(join(root, "real")).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });
});

describe("expectedRoot guard and git commit serialization", () => {
  const MISMATCH_MSG =
    "開いているプロジェクトが切り替わっています。画面を更新してからやり直してください。";

  it("returns 409 without side effects on /api/git/commit when expectedRoot does not match", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }
    writeFileSync(filePath, editedContent, "utf8");
    const headBefore = String(runGit(["rev-parse", "HEAD"]).stdout).trim();

    const result = await postJson<{ error: string }>("/api/git/commit", {
      message: "Should not commit",
      expectedRoot: join(root, "..", "different-project"),
    });

    expect(result.res.status).toBe(409);
    expect(result.body.error).toBe(MISMATCH_MSG);
    expect(String(runGit(["rev-parse", "HEAD"]).stdout).trim()).toBe(headBefore);
    expect(String(runGit(["status", "--porcelain"]).stdout).trim()).not.toBe("");
  }, 15_000);

  it("returns 409 without side effects on /api/edit/apply, /reject, /undo, and /redo when expectedRoot does not match", async () => {
    const otherRoot = join(root, "..", "other-project");

    // apply: 409 かつファイル不変・提案残存
    const proposal = await requestProposal();
    const applyRes = await postJson<{ error: string }>("/api/edit/apply", {
      proposalId: proposal.proposalId,
      expectedRoot: otherRoot,
    });
    expect(applyRes.res.status).toBe(409);
    expect(applyRes.body.error).toBe(MISMATCH_MSG);
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(true);

    // reject: 409 かつ提案残存
    const rejectRes = await postJson<{ error: string }>("/api/edit/reject", {
      proposalId: proposal.proposalId,
      expectedRoot: otherRoot,
    });
    expect(rejectRes.res.status).toBe(409);
    expect(rejectRes.body.error).toBe(MISMATCH_MSG);
    expect(__stores.proposalStore.has(proposal.proposalId)).toBe(true);

    // 正常に apply して undoStack を積む
    const okApply = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: proposal.proposalId,
      expectedRoot: root,
    });
    expect(okApply.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);

    // undo: 409 かつファイル不変・undoStack 不変
    const undoRes = await postJson<{ error: string }>("/api/edit/undo", {
      expectedRoot: otherRoot,
    });
    expect(undoRes.res.status).toBe(409);
    expect(undoRes.body.error).toBe(MISMATCH_MSG);
    expect(readFileSync(filePath, "utf8")).toBe(editedContent);
    expect(__stores.undoStack.length).toBe(1);

    // 正常に undo して redoStack を積む
    const okUndo = await postJson<{ ok: true }>("/api/edit/undo", {
      expectedRoot: root,
    });
    expect(okUndo.res.status).toBe(200);
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);

    // redo: 409 かつファイル不変・redoStack 不変
    const redoRes = await postJson<{ error: string }>("/api/edit/redo", {
      expectedRoot: otherRoot,
    });
    expect(redoRes.res.status).toBe(409);
    expect(redoRes.body.error).toBe(MISMATCH_MSG);
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
    expect(__stores.redoStack.length).toBe(1);
  });

  it("returns 409 without invoking generation on /api/edit, /api/edit/stream, and /api/edit/candidate when expectedRoot does not match", async () => {
    const otherRoot = join(root, "..", "other-project");
    claudeMock.streamComplete.mockClear();
    claudeMock.complete.mockClear();

    const editRes = await postJson<{ error: string }>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change label",
      expectedRoot: otherRoot,
    });
    expect(editRes.res.status).toBe(409);
    expect(editRes.body.error).toBe(MISMATCH_MSG);

    const streamRes = await postJson<{ error: string }>("/api/edit/stream", {
      descriptor: descriptorFor(filePath),
      instruction: "Change label",
      expectedRoot: otherRoot,
    });
    expect(streamRes.res.status).toBe(409);
    expect(streamRes.body.error).toBe(MISMATCH_MSG);

    const candRes = await postJson<{ error: string }>("/api/edit/candidate", {
      file: filePath,
      instruction: "Change label",
      expectedRoot: otherRoot,
    });
    expect(candRes.res.status).toBe(409);
    expect(candRes.body.error).toBe(MISMATCH_MSG);

    expect(claudeMock.streamComplete).not.toHaveBeenCalled();
    expect(claudeMock.complete).not.toHaveBeenCalled();
  });

  it("returns 400 when expectedRoot is not a string", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["/api/git/commit", { message: "x", expectedRoot: 123 }],
      ["/api/edit/apply", { proposalId: "p1", expectedRoot: 123 }],
      ["/api/edit/undo", { expectedRoot: 123 }],
      ["/api/edit/redo", { expectedRoot: 123 }],
      ["/api/edit/reject", { proposalId: "p1", expectedRoot: 123 }],
      [
        "/api/edit",
        { descriptor: descriptorFor(filePath), instruction: "x", expectedRoot: 123 },
      ],
      [
        "/api/edit/stream",
        { descriptor: descriptorFor(filePath), instruction: "x", expectedRoot: 123 },
      ],
      ["/api/edit/candidate", { file: filePath, instruction: "x", expectedRoot: 123 }],
    ];

    for (const [path, payload] of cases) {
      const res = await postJson<{ error: string }>(path, payload);
      expect(res.res.status, path).toBe(400);
      expect(res.body.error, path).toContain("expectedRoot");
    }
  });

  it("returns 409 when expectedRoot is provided but no project is open", async () => {
    const getRootSpy = vi.spyOn(state, "getRoot").mockReturnValue(null);
    try {
      const commitRes = await postJson<{ error: string }>("/api/git/commit", {
        message: "x",
        expectedRoot: root,
      });
      expect(commitRes.res.status).toBe(409);
      expect(commitRes.body.error).toBe(MISMATCH_MSG);

      const applyRes = await postJson<{ error: string }>("/api/edit/apply", {
        proposalId: "p1",
        expectedRoot: root,
      });
      expect(applyRes.res.status).toBe(409);
      expect(applyRes.body.error).toBe(MISMATCH_MSG);

      const candRes = await postJson<{ error: string }>("/api/edit/candidate", {
        file: filePath,
        instruction: "x",
        expectedRoot: root,
      });
      expect(candRes.res.status).toBe(409);
      expect(candRes.body.error).toBe(MISMATCH_MSG);
    } finally {
      getRootSpy.mockRestore();
    }
  });

  it("succeeds when expectedRoot matches via normalized path (trailing slash) and when omitted", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }
    const normalizedVariant = `${root}/`;
    claudeMock.complete.mockResolvedValueOnce(editedContent);
    const editRes = await postJson<ProposalBody>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Change label",
      expectedRoot: normalizedVariant,
    });
    expect(editRes.res.status).toBe(200);
    expect(editRes.body.ok).toBe(true);

    const applyRes = await postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: editRes.body.proposalId,
      expectedRoot: normalizedVariant,
    });
    expect(applyRes.res.status).toBe(200);

    const undoRes = await postJson<{ ok: true }>("/api/edit/undo", {
      expectedRoot: normalizedVariant,
    });
    expect(undoRes.res.status).toBe(200);

    const redoRes = await postJson<{ ok: true }>("/api/edit/redo", {
      expectedRoot: normalizedVariant,
    });
    expect(redoRes.res.status).toBe(200);

    const commitRes = await postJson<{ ok: true }>("/api/git/commit", {
      message: "Matched root commit",
      expectedRoot: normalizedVariant,
    });
    expect(commitRes.res.status).toBe(200);
    expect(commitRes.body.ok).toBe(true);

    // 省略時も従来どおり動作する
    claudeMock.complete.mockResolvedValueOnce(originalContent);
    const omittedEdit = await postJson<ProposalBody>("/api/edit", {
      descriptor: descriptorFor(filePath),
      instruction: "Revert",
    });
    expect(omittedEdit.res.status).toBe(200);
    const omittedReject = await postJson<{ ok: true }>("/api/edit/reject", {
      proposalId: omittedEdit.body.proposalId,
    });
    expect(omittedReject.res.status).toBe(200);
  }, 15_000);

  it("rejects /api/git/commit with 409 while a project switch is pending", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }
    const proposal = await requestProposal();
    const actualRename = fsPromisesMock.actual.rename;
    const renameStarted = deferred();
    const releaseRename = deferred();
    let delayed = false;
    fsPromisesMock.rename.mockImplementation(async (...args: any[]) => {
      if (!delayed && String(args[1]) === filePath) {
        delayed = true;
        renameStarted.resolve();
        await releaseRename.promise;
      }
      return actualRename(...args);
    });

    const oldRoot = root;
    const headBefore = String(runGit(["rev-parse", "HEAD"]).stdout).trim();
    const writePromise = postJson("/api/edit/apply", {
      proposalId: proposal.proposalId,
      expectedRoot: oldRoot,
    });
    await renameStarted.promise;

    const nextRoot = mkdtempSync(join(tmpdir(), "uim-api-switch-git-"));
    mkdirSync(join(nextRoot, "src"), { recursive: true });
    writeFileSync(join(nextRoot, "src", "App.tsx"), originalContent, "utf8");
    const openPromise = postJson(
      "/api/project/open",
      { path: nextRoot, runCommand: "echo test-server-ready" },
      { host: "localhost:5174" }
    );
    await delay(50);

    const rejected = await postJson<{ error: string }>("/api/git/commit", {
      message: "During switch",
      expectedRoot: oldRoot,
    });
    expect(rejected.res.status).toBe(409);
    expect(rejected.body.error).toContain("切り替え中");

    releaseRename.resolve();
    expect((await writePromise).res.status).toBe(200);
    await openPromise;
    expect(state.getRoot()).toBe(nextRoot);
    expect(String(runGit(["rev-parse", "HEAD"], oldRoot).stdout).trim()).toBe(headBefore);
    root = nextRoot;
    filePath = join(nextRoot, "src", "App.tsx");
    rmSync(oldRoot, { recursive: true, force: true });
  }, 15_000);

  it("serializes /api/git/commit behind an in-flight /api/edit/apply via historyLock", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }
    const proposal = await requestProposal();
    const actualRename = fsPromisesMock.actual.rename;
    const renameStarted = deferred();
    const releaseRename = deferred();
    let delayed = false;
    fsPromisesMock.rename.mockImplementation(async (...args: any[]) => {
      if (!delayed && String(args[1]) === filePath) {
        delayed = true;
        renameStarted.resolve();
        await releaseRename.promise;
      }
      return actualRename(...args);
    });

    const applyPromise = postJson<{ ok: true }>("/api/edit/apply", {
      proposalId: proposal.proposalId,
      expectedRoot: root,
    });
    await renameStarted.promise;

    let commitSettled = false;
    const commitPromise = postJson<{ ok?: boolean; error?: string }>("/api/git/commit", {
      message: "Serialized commit",
      expectedRoot: root,
    }).finally(() => {
      commitSettled = true;
    });

    try {
      await delay(80);
      // apply の履歴ロック解放前に commit が完了してはならない
      expect(commitSettled).toBe(false);
    } finally {
      releaseRename.resolve();
    }
    const [applyRes, commitRes] = await Promise.all([applyPromise, commitPromise]);
    expect(applyRes.res.status).toBe(200);
    expect(commitRes.res.status).toBe(200);
    expect(commitRes.body.ok).toBe(true);
    // コミットされた HEAD に適用後の内容が入っていること
    expect(String(runGit(["show", "HEAD:src/App.tsx"]).stdout)).toBe(editedContent);
  }, 15_000);

  it.skipIf(process.platform === "win32")(
    "rejects a symlink alias pointing to the current root instead of re-resolving symlinks",
    async () => {
      const linkPath = join(dirname(root), `uim-root-link-${Date.now()}`);
      symlinkSync(root, linkPath);
      try {
        const res = await postJson<{ error: string }>("/api/edit/undo", {
          expectedRoot: linkPath,
        });
        expect(res.res.status).toBe(409);
        expect(res.body.error).toBe(MISMATCH_MSG);
      } finally {
        rmSync(linkPath, { force: true });
      }
    }
  );

  it("compares expectedRoot case-sensitively without lowercasing", async () => {
    const toggled = root.replace(/[a-z]/, (ch) => ch.toUpperCase());
    expect(toggled).not.toBe(root);
    const res = await postJson<{ error: string }>("/api/edit/undo", {
      expectedRoot: toggled,
    });
    expect(res.res.status).toBe(409);
    expect(res.body.error).toBe(MISMATCH_MSG);
  });

  it("returns 409 on omitted expectedRoot when project switches while reading the request body (/api/git/commit, /undo, /redo)", async (ctx) => {
    if (!gitAvailable() || !initGitRepo(root)) {
      ctx.skip();
      return;
    }

    const otherRoot = mkdtempSync(join(tmpdir(), "uim-api-body-switch-"));
    mkdirSync(join(otherRoot, "src"), { recursive: true });
    const otherFile = join(otherRoot, "src", "App.tsx");
    writeFileSync(otherFile, originalContent, "utf8");
    expect(initGitRepo(otherRoot)).toBe(true);
    writeFileSync(otherFile, editedContent, "utf8");
    const otherHeadBefore = String(runGit(["rev-parse", "HEAD"], otherRoot).stdout).trim();

    async function postWithBodySwitch(
      path: string,
      payload: Record<string, unknown>,
      onBeforeBodyComplete: () => Promise<void>
    ): Promise<JsonResponse<{ error?: string }>> {
      const encoder = new TextEncoder();
      const raw = JSON.stringify(payload);
      const bodyStarted = deferred();
      const releaseBody = deferred();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode(raw.slice(0, 1)));
          bodyStarted.resolve();
          await releaseBody.promise;
          controller.enqueue(encoder.encode(raw.slice(1)));
          controller.close();
        },
      });
      const reqPromise = app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
        duplex: "half",
      });
      await bodyStarted.promise;
      await onBeforeBodyComplete();
      releaseBody.resolve();
      const res = await reqPromise;
      return { res, body: (await res.json()) as { error?: string } };
    }

    try {
      // /api/git/commit: ボディ読取中に別プロジェクトへ切替 -> 409 かつ新プロジェクトにコミットされない
      const commitRes = await postWithBodySwitch(
        "/api/git/commit",
        { message: "Stale client commit" },
        async () => {
          await openProject(otherRoot, { command: "npm run dev" });
        }
      );
      expect(commitRes.res.status).toBe(409);
      expect(commitRes.body.error).toBe(MISMATCH_MSG);
      expect(String(runGit(["rev-parse", "HEAD"], otherRoot).stdout).trim()).toBe(
        otherHeadBefore
      );

      // /api/edit/undo: ボディ読取中に別プロジェクトへ切替 -> 409
      await openProject(root, { command: "npm run dev" });
      const undoRes = await postWithBodySwitch("/api/edit/undo", {}, async () => {
        await openProject(otherRoot, { command: "npm run dev" });
      });
      expect(undoRes.res.status).toBe(409);
      expect(undoRes.body.error).toBe(MISMATCH_MSG);

      // /api/edit/redo: ボディ読取中に別プロジェクトへ切替 -> 409
      await openProject(root, { command: "npm run dev" });
      const redoRes = await postWithBodySwitch("/api/edit/redo", {}, async () => {
        await openProject(otherRoot, { command: "npm run dev" });
      });
      expect(redoRes.res.status).toBe(409);
      expect(redoRes.body.error).toBe(MISMATCH_MSG);
    } finally {
      await openProject(root, { command: "npm run dev" });
      rmSync(otherRoot, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("edit quality metadata", () => {
  it("returns and stores validation and usage with resolution evidence", async () => {
    const counts = { durationMs: 12, inputTokens: 43, outputTokens: 21 };
    const model = "claude-haiku-4-5";
    const usage = { ...counts, provider: "anthropic", model };
    claudeMock.complete.mockImplementationOnce(async (_, opts) => {
      opts.onUsage(counts);
      return editedContent + "\n// ... existing code";
    });
    const { body } = await postJson<ProposalBody>("/api/edit", {
      descriptor: descriptorFor(filePath), instruction: "Edit", model,
    });
    const validation = { blocking: false, issues: [{ code: "OMISSION_COMMENT" }] };
    expect(body).toMatchObject({ ok: true, usage, validation,
      evidence: expect.arrayContaining([expect.objectContaining({ kind: "framework-source" })]),
    });
    expect(__stores.proposalStore.get(body.proposalId)).toMatchObject({ usage, validation });
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
  });

  it("merges usage from a failed patch and its full-file retry", async () => {
    const padding = "// padding\n".repeat(200);
    writeFileSync(filePath, padding + originalContent);
    const model = "claude-haiku-4-5";
    claudeMock.complete.mockImplementationOnce(async (_, opts) => {
      opts.onUsage({ durationMs: 12, outputTokens: 21 });
      return "Invalid patch";
    }).mockImplementationOnce(async (_, opts) => {
      opts.onUsage({ durationMs: 20, inputTokens: 43, outputTokens: 10, finishReason: "stop" });
      return padding + editedContent;
    });
    const { body } = await postJson<ProposalBody>("/api/edit", {
      targetFiles: ["src/App.tsx"], instruction: "Edit", model,
    });
    expect(body).toMatchObject({ ok: true, usage: {
      provider: "anthropic", model, durationMs: 32, inputTokens: 43, outputTokens: 31, finishReason: "stop",
    } });
  });

  it.each(["/api/edit", "/api/edit/stream", "/api/edit/candidate"])(
    "preserves patch usage when the full-file retry is rate limited on %s",
    async path => {
      writeFileSync(filePath, "// padding\n".repeat(200) + originalContent);
      const counts = { durationMs: 12, inputTokens: 43, outputTokens: 21 };
      const model = "claude-haiku-4-5";
      const failure = new LlmProviderError("anthropic", "RATE_LIMITED");
      claudeMock.complete.mockImplementationOnce(async (_, opts) => {
        opts.onUsage(counts);
        return "Invalid patch";
      }).mockRejectedValueOnce(failure);

      const request = {
        ...(path === "/api/edit/candidate" ? { file: filePath } : { targetFiles: ["src/App.tsx"] }),
        instruction: "Edit",
        model,
      };
      const expected = {
        ok: false,
        code: "LLM_RATE_LIMITED",
        editCode: "RATE_LIMITED",
        error: failure.message,
        usage: { ...counts, provider: "anthropic", model },
      };
      if (path === "/api/edit/stream") {
        const { res, events } = await postSse(path, request);
        expect(res.status).toBe(200);
        expect(events.at(-1)).toEqual({ type: "result", ...expected });
      } else {
        const { res, body } = await postJson(path, request);
        expect(res.status).toBe(502);
        expect(body).toEqual(expected);
      }
      expect(claudeMock.complete).toHaveBeenCalledTimes(2);
    }
  );

  it("merges validation for changed files and leaves both originals untouched", async () => {
    const css = join(root, "src/app.css");
    writeFileSync(css, "a {}");
    const counts = { durationMs: 20, inputTokens: 80, outputTokens: 30 };
    const model = "claude-haiku-4-5";
    claudeMock.complete.mockImplementationOnce(async (_, opts) => {
      opts.onUsage(counts);
      return [
        '<<<UIM_FILE path="src/App.tsx">>>', editedContent, "// ...", "<<<END_UIM_FILE>>>",
        '<<<UIM_FILE path="src/app.css">>>', "a {", "<<<END_UIM_FILE>>>",
      ].join("\n");
    });
    const { body } = await postJson<ProposalBody>("/api/edit", {
      targetFiles: ["src/App.tsx", "src/app.css"], instruction: "Edit both", model,
    });
    const validation = { ok: false, blocking: true, issues: [
      { code: "OMISSION_COMMENT", file: "src/App.tsx" },
      { code: "SYNTAX_ERROR", file: "src/app.css" },
    ] };
    expect(body).toMatchObject({ validation, usage: { ...counts, provider: "anthropic", model } });
    expect(__stores.proposalStore.get(body.proposalId)).toMatchObject({ validation });
    expect(readFileSync(filePath, "utf8")).toBe(originalContent);
    expect(readFileSync(css, "utf8")).toBe("a {}");
  });

  it("distinguishes expired, stale and wrong-project requests", async () => {
    const apply = async (proposalId: string, expectedRoot = root) =>
      (await postJson("/api/edit/apply", { proposalId, expectedRoot })).body;
    expect(await apply("missing")).toMatchObject({ code: "PROPOSAL_EXPIRED" });
    const { proposalId } = await requestProposal();
    expect(await apply(proposalId, root + "-other")).toMatchObject({ code: "PROJECT_CHANGED" });
    writeFileSync(filePath, "external");
    expect(await apply(proposalId)).toMatchObject({ code: "STALE_PROPOSAL" });
    expect(readFileSync(filePath, "utf8")).toBe("external");
  });
});

it("keeps the upstream rate-limit contract without exposing the upstream message", async () => {
  claudeMock.complete.mockRejectedValueOnce(Object.assign(new Error("private upstream text"), { status: 429 }));
  const { body, res } = await postJson("/api/edit", {
    descriptor: descriptorFor(filePath), instruction: "Edit",
  });
  expect(res.status).toBe(502);
  expect(body).toMatchObject({ ok: false, code: "LLM_RATE_LIMITED", editCode: "RATE_LIMITED" });
  expect(body.error).not.toContain("private upstream text");
});
