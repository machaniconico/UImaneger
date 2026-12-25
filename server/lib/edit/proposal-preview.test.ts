import { ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { killGroup, startTarget } from "../runner.ts";
import { startProxy } from "../proxy.ts";
import { getProposalPreviewStatus, startProposalPreview, stopProposalPreview, sweepStaleProposalPreviewDirs } from "./proposal-preview.ts";

vi.mock("../runner.ts", () => ({
  findFreePort: async (port: number) => port,
  startTarget: vi.fn(), killGroup: vi.fn(),
}));
vi.mock("../proxy.ts", () => ({ startProxy: vi.fn() }));

let root: string;
const close = vi.fn(async () => {});
const start = (proposalId: string, relFile = "a.tsx") => startProposalPreview({
  root, proposalId, framework: "Vite", files: [
    { relFile, proposed: "new" }, { relFile: "b.css", proposed: "two", hadBom: true },
  ],
});
beforeEach(() => {
  vi.clearAllMocks();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "b5-test-")));
  writeFileSync(join(root, "a.tsx"), "old");
  writeFileSync(join(root, "b.css"), "one");
  vi.mocked(startTarget).mockResolvedValue({
    port: 5180, proc: new ChildProcess(), logs: [],
    plan: { framework: "Vite", command: "vite", args: [], knownPort: true },
  });
  vi.mocked(startProxy).mockResolvedValue({ port: 5280, close, server: createServer() });
});
afterEach(async () => {
  await stopProposalPreview();
  rmSync(root, { recursive: true, force: true });
});

it("writes only to the snapshot and isolates dependency caches", async () => {
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(root, "node_modules", ".vite"));
  const result = await start("a");
  const dir = vi.mocked(startTarget).mock.calls[0][0];
  expect(basename(dir)).toMatch(/^uim-proposal-preview-/);
  expect(readFileSync(join(dir, "a.tsx"), "utf8")).toBe("new");
  expect(readFileSync(join(dir, "b.css"), "utf8")).toBe("\uFEFFtwo");
  expect(readFileSync(join(root, "a.tsx"), "utf8")).toBe("old");
  expect(readFileSync(join(root, "b.css"), "utf8")).toBe("one");
  expect(realpathSync.native(join(dir, "node_modules", "pkg"))).toBe(realpathSync.native(join(root, "node_modules", "pkg")));
  expect(existsSync(join(dir, "node_modules", ".vite"))).toBe(false);
  expect(getProposalPreviewStatus()).toEqual({ active: true, proposalId: "a", previewUrl: result.previewUrl });
  await stopProposalPreview();
  expect(existsSync(dir)).toBe(false);
  expect(getProposalPreviewStatus().active).toBe(false);
});

it("cleans up replacements and cleans up startup failures", async () => {
  await start("one");
  await start("two");
  expect(getProposalPreviewStatus().proposalId).toBe("two");
  expect(existsSync(vi.mocked(startTarget).mock.calls[0][0])).toBe(false);
  expect(close).toHaveBeenCalledOnce();
  expect(killGroup).toHaveBeenCalledOnce();
  vi.mocked(startProxy).mockRejectedValueOnce(new Error("failed"));
  await expect(start("three")).rejects.toThrow("failed");
  expect(killGroup).toHaveBeenCalledTimes(3);
  expect(existsSync(vi.mocked(startTarget).mock.calls[2][0])).toBe(false);
});

it("rejects traversal, protected files and symlink components before startup", async () => {
  mkdirSync(join(root, "node_modules"));
  const file = join(root, "node_modules", "a.tsx");
  writeFileSync(file, "original");
  symlinkSync(join(root, "node_modules"), join(root, "link"), "junction");
  symlinkSync(root, join(root, "alias"), "junction");
  for (const path of ["../a.tsx", join(root, "a.tsx"), "link/a.tsx", "alias/a.tsx", "node_modules/a.tsx"])
    await expect(start("bad", path)).rejects.toThrow();
  expect(startTarget).not.toHaveBeenCalled();
  expect(readFileSync(file, "utf8")).toBe("original");
});

it("sweeps abandoned previews but keeps live processes", async () => {
  await start("live");
  const stale = mkdtempSync(join(tmpdir(), "uim-proposal-preview-99999999-"));
  sweepStaleProposalPreviewDirs();
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(vi.mocked(startTarget).mock.calls[0][0])).toBe(true);
});

it.each(["vite.config.ts", "package.json", "next.config.tsx", "server/Page.tsx", "scripts/tool.jsx",
  "src/foo.server.tsx", "build/main.css", "src/action.js"])("rejects mixed proposals containing %s", async relFile => {
  await expect(startProposalPreview({
    root, proposalId: "bad", framework: "Vite",
    files: [{ relFile: "a.tsx", proposed: "new" }, { relFile, proposed: "bad" }],
  })).rejects.toThrow(/設定・ビルド・サーバー・スクリプト/);
  expect(startTarget).not.toHaveBeenCalled();
});

it("remaps workspace dependencies and shares non-Node environments", async () => {
  const ui = join(root, "packages", "ui");
  mkdirSync(ui, { recursive: true });
  writeFileSync(join(ui, "Button.tsx"), "old");
  const modules = join(root, "node_modules");
  mkdirSync(join(modules, "@x"), { recursive: true });
  symlinkSync(process.platform === "win32" ? ui : "../../packages/ui", join(modules, "@x", "ui"), "junction");
  symlinkSync(ui, join(modules, "ui"), "junction");
  const shared = [".venv", "venv", "vendor"];
  for (const name of shared) mkdirSync(join(root, name));
  await start("workspace", "packages/ui/Button.tsx");
  const dir = vi.mocked(startTarget).mock.calls[0][0];
  for (const name of ["@x/ui", "ui"]) {
    const pkg = join(dir, "node_modules", name);
    expect(realpathSync.native(pkg)).toBe(realpathSync.native(join(dir, "packages/ui")));
    expect(readFileSync(join(pkg, "Button.tsx"), "utf8")).toBe("new");
  }
  expect(readFileSync(join(ui, "Button.tsx"), "utf8")).toBe("old");
  for (const name of shared)
    expect(realpathSync.native(join(dir, name))).toBe(realpathSync.native(join(root, name)));
});

it("preserves workspace build output without allowing preview writes through it", async () => {
  const ui = join(root, "packages", "ui");
  const dist = join(ui, "dist");
  const web = join(root, "apps", "web");
  const scope = join(root, "node_modules", "@x");
  const uiModules = join(ui, "node_modules");
  mkdirSync(dist, { recursive: true });
  mkdirSync(scope, { recursive: true });
  mkdirSync(join(uiModules, "pkg"), { recursive: true });
  for (const cache of [".next", ".output"]) {
    mkdirSync(join(web, cache), { recursive: true });
    writeFileSync(join(web, cache, "cache"), "original cache");
    symlinkSync(join(web, cache), join(scope, `${cache.slice(1)}-cache`), "junction");
  }
  for (const name of [".next", "dist"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "original"), "root output");
  }
  writeFileSync(join(dist, "index.js"), "original script");
  writeFileSync(join(dist, "style.css"), "original style");
  symlinkSync(web, join(dist, "linked"), "junction");
  symlinkSync(process.platform === "win32" ? ui : "../../packages/ui", join(scope, "ui"), "junction");
  symlinkSync(web, join(scope, "web"), "junction");
  symlinkSync(process.platform === "win32" ? root : "..", join(root, "node_modules", "self"), "junction");

  await start("workspace");
  const dir = vi.mocked(startTarget).mock.calls[0][0];
  const previewDist = join(dir, "node_modules/@x/ui/dist");
  const previewScript = join(previewDist, "index.js");
  expect(existsSync(previewScript)).toBe(true);
  expect(readFileSync(previewScript, "utf8")).toBe("original script");
  const snapshot = realpathSync.native(dir);
  expect(realpathSync.native(join(dir, "packages/ui/dist"))).toBe(join(snapshot, "packages/ui/dist"));
  writeFileSync(previewScript, "watch build");
  expect(readFileSync(join(dist, "index.js"), "utf8")).toBe("original script");
  expect(existsSync(join(previewDist, "linked"))).toBe(false);

  const previewModules = join(dir, "packages/ui/node_modules");
  expect(realpathSync.native(previewModules)).toBe(join(snapshot, "packages/ui/node_modules"));
  expect(realpathSync.native(join(previewModules, "pkg"))).toBe(realpathSync.native(join(uiModules, "pkg")));
  mkdirSync(join(previewModules, ".vite"));
  expect(existsSync(join(uiModules, ".vite"))).toBe(false);

  for (const cache of [".next", ".output"]) {
    expect(existsSync(join(dir, "apps/web", cache))).toBe(false);
    expect(existsSync(join(dir, "node_modules/@x", `${cache.slice(1)}-cache`))).toBe(false);
  }
  const self = join(dir, "node_modules", "self");
  expect(realpathSync.native(self)).toBe(snapshot);
  for (const name of [".next", "dist"]) {
    expect(existsSync(join(dir, name))).toBe(false);
    expect(existsSync(join(self, name))).toBe(false);
  }

  await expect(start("script", "packages/ui/dist/index.js")).rejects.toThrow(/UI・スタイルファイル/);
  await expect(start("style", "node_modules/@x/ui/dist/style.css")).rejects.toThrow(/UI・スタイルファイル/);
  expect(startTarget).toHaveBeenCalledOnce();
  expect(readFileSync(join(dist, "style.css"), "utf8")).toBe("original style");
});

it("copies build output targeted directly by a workspace dependency", async () => {
  const dist = join(root, "packages/ui/dist");
  const scope = join(root, "node_modules/@x");
  const esm = join(dist, "esm");
  mkdirSync(esm, { recursive: true });
  mkdirSync(scope, { recursive: true });
  writeFileSync(join(esm, "a.js"), "esm script");
  writeFileSync(join(dist, "index.js"), "original script");
  symlinkSync(process.platform === "win32" ? esm : "../../packages/ui/dist/esm", join(scope, "a-esm"), "junction");
  symlinkSync(process.platform === "win32" ? dist : "../../packages/ui/dist", join(scope, "ui-dist"), "junction");

  await start("workspace-dist");
  const dir = vi.mocked(startTarget).mock.calls[0][0];
  const pkg = join(dir, "node_modules/@x/ui-dist");
  const script = join(pkg, "index.js");
  expect(existsSync(script)).toBe(true);
  expect(readFileSync(script, "utf8")).toBe("original script");
  writeFileSync(script, "watch build");
  expect(readFileSync(join(dist, "index.js"), "utf8")).toBe("original script");
  expect(realpathSync.native(pkg)).toBe(join(realpathSync.native(dir), "packages/ui/dist"));
});

it("fills in workspace build output after copying a linked subdirectory", async () => {
  const ui = join(root, "packages/ui");
  const esm = join(ui, "dist/esm");
  const scope = join(root, "node_modules/@x");
  mkdirSync(esm, { recursive: true });
  mkdirSync(scope, { recursive: true });
  writeFileSync(join(esm, "a.js"), "esm script");
  writeFileSync(join(ui, "dist/index.js"), "main script");
  symlinkSync(process.platform === "win32" ? esm : "../../packages/ui/dist/esm", join(scope, "a-esm"), "junction");
  symlinkSync(process.platform === "win32" ? ui : "../../packages/ui", join(scope, "ui"), "junction");

  await start("partial-workspace-dist");
  const dir = vi.mocked(startTarget).mock.calls[0][0];
  const snapshot = realpathSync.native(dir);
  expect(realpathSync.native(join(dir, "node_modules/@x/a-esm/a.js"))).toBe(join(snapshot, "packages/ui/dist/esm/a.js"));
  expect(realpathSync.native(join(dir, "node_modules/@x/ui/dist/index.js"))).toBe(join(snapshot, "packages/ui/dist/index.js"));
});

it.each(["vendor", "venv", ".venv"])("keeps %s shared when a Node dependency links into it", async name => {
  const dependencyDir = join(root, name);
  const foo = join(dependencyDir, "foo");
  mkdirSync(foo, { recursive: true });
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(foo, "index.js"), "foo script");
  writeFileSync(join(dependencyDir, "bar.js"), "bar script");
  symlinkSync(process.platform === "win32" ? foo : `../${name}/foo`, join(root, "node_modules/foo"), "junction");

  await start("shared-dependency");
  const dir = vi.mocked(startTarget).mock.calls[0][0];
  expect(readFileSync(join(dir, "node_modules/foo/index.js"), "utf8")).toBe("foo script");
  expect(readFileSync(join(dir, name, "bar.js"), "utf8")).toBe("bar script");
  expect(realpathSync.native(join(dir, name))).toBe(realpathSync.native(dependencyDir));
});

it.each(["stop", "replace"])("interrupts stalled startup on %s", async action => {
  vi.mocked(startTarget).mockImplementationOnce((_root, _port, options) => new Promise((_, reject) => {
    const signal = options!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const pending = expect(start("first")).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(startTarget).toHaveBeenCalledOnce());
  const dir = vi.mocked(startTarget).mock.calls[0][0];
  expect(await stopProposalPreview("other")).toBe(false);
  const began = performance.now();
  if (action === "stop") await stopProposalPreview();
  else await start("second");
  await pending;
  expect(performance.now() - began).toBeLessThan(1000);
  expect(existsSync(dir)).toBe(false);
  expect(getProposalPreviewStatus().proposalId).toBe(action === "stop" ? null : "second");
});

it("skips queued starts superseded before taking the lock", async () => {
  const first = expect(start("one")).rejects.toMatchObject({ name: "AbortError" });
  await start("two");
  await first;
  expect(startTarget).toHaveBeenCalledOnce();
});
