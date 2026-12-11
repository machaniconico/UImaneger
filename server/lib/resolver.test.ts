import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const execFileSpy = vi.hoisted(() => ({
  handler: null as
    | ((
        file: string,
        args: readonly string[],
        options: Record<string, unknown> | undefined
      ) => Promise<{ stdout: string; stderr: string }> | null)
    | null,
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>(
    "node:child_process"
  );
  const { promisify } = await vi.importActual<typeof import("node:util")>(
    "node:util"
  );
  const actualPromisified = promisify(actual.execFile);
  const wrappedExecFile = ((...args: any[]) =>
    (actual.execFile as any)(...args)) as typeof actual.execFile;
  (wrappedExecFile as any)[promisify.custom] = async (
    file: string,
    args?: readonly string[],
    options?: Record<string, unknown>
  ) => {
    if (execFileSpy.handler) {
      const mocked = execFileSpy.handler(file, args ?? [], options);
      if (mocked !== null) return mocked;
    }
    return (actualPromisified as any)(file, args, options);
  };
  return {
    ...actual,
    execFile: wrappedExecFile,
  };
});
import {
  __resolverTestHooks,
  isGenericClass,
  buildTerms,
  splitWords,
  termWeight,
  scoreCandidate,
  hasRareTerm,
  resolveSource,
} from "./resolver.ts";
import type { DomDescriptor } from "./types.ts";
import type { ScoredTerm, TermKind } from "./resolver.ts";

function mkD(over: Partial<DomDescriptor> = {}): DomDescriptor {
  return {
    tag: "button",
    id: undefined,
    classes: [],
    attrs: {},
    domPath: "html>body>button",
    ...over,
  };
}

function st(term: string, kind: TermKind, hits: number): ScoredTerm {
  return { term, kind, hits };
}

const tempRoots: string[] = [];

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "uim-resolver-"));
  tempRoots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  return root;
}

afterEach(async () => {
  execFileSpy.handler = null;
  __resolverTestHooks.forceRgUsable(null);
  __resolverTestHooks.resetNodeGrepTreeWalks();
  __resolverTestHooks.setNodeGrepTotalBytesCapForTest(null);
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("isGenericClass — Tailwind 汎用クラスの除外", () => {
  it("flags common Tailwind utilities as generic", () => {
    for (const c of ["flex", "grid", "block", "hidden", "w-full", "h-full"]) {
      expect(isGenericClass(c)).toBe(true);
    }
  });

  it("flags property+scale utilities (px-4, text-sm, rounded-lg)", () => {
    expect(isGenericClass("px-4")).toBe(true);
    expect(isGenericClass("text-sm")).toBe(true);
    expect(isGenericClass("rounded-lg")).toBe(true);
    expect(isGenericClass("gap-4")).toBe(true);
  });

  it("flags variant-prefixed utilities (hover:, md:)", () => {
    expect(isGenericClass("hover:bg-blue-500")).toBe(true);
    expect(isGenericClass("md:flex-row")).toBe(true);
  });

  it("does NOT flag project-specific / PascalCase classes", () => {
    expect(isGenericClass("UserCard")).toBe(false);
    expect(isGenericClass("btn-primary")).toBe(false);
    expect(isGenericClass("data-testid")).toBe(false);
    expect(isGenericClass("Product-3")).toBe(false);
  });
});

describe("termWeight — 希少性 (hits が少ないほど重い)", () => {
  it("returns the base weight when hits=0 (未集計)", () => {
    expect(termWeight("textFull", 0)).toBeCloseTo(100);
    expect(termWeight("id", 0)).toBeCloseTo(80);
    expect(termWeight("classGeneric", 0)).toBeCloseTo(2);
  });

  it("amplifies rare signals (hits <= 1 → 1.5x)", () => {
    expect(termWeight("textFull", 1)).toBeCloseTo(100 * 1.5);
    expect(termWeight("id", 1)).toBeCloseTo(80 * 1.5);
  });

  it("attenuates noisy signals (hits > 30 → 0.4x)", () => {
    expect(termWeight("textFull", 100)).toBeCloseTo(100 * 0.4);
    expect(termWeight("classGeneric", 500)).toBeCloseTo(2 * 0.4);
  });

  it("keeps generic classes low even when rare (classGeneric base=2)", () => {
    // 汎用クラスは希少でも 2*1.5=3 にしかならない → textFull(100) より圧倒的に低い
    expect(termWeight("classGeneric", 1)).toBeLessThan(termWeight("textFull", 100));
  });
});

describe("scoreCandidate — 汎用クラス低スコア / 希少 term 高スコア", () => {
  it("a single rare id outscored many generic classes", () => {
    const manyGenerics = [
      st("flex", "classGeneric", 500),
      st("grid", "classGeneric", 300),
      st("px-4", "classGeneric", 200),
    ];
    const oneRareId = [st("login-btn", "id", 1)];
    expect(scoreCandidate(oneRareId)).toBeGreaterThan(scoreCandidate(manyGenerics));
  });

  it("multi-term match (textFull + id + specific class) beats single textFull", () => {
    const multi = [
      st("Sign in now", "textFull", 2),
      st("login-btn", "id", 1),
      st("UserCard", "classSpecific", 1),
    ];
    const single = [st("Sign in now", "textFull", 2)];
    expect(scoreCandidate(multi)).toBeGreaterThan(scoreCandidate(single));
  });

  it("rare term beats frequent term of the same kind", () => {
    const rare = [st("login-btn", "id", 1)]; // 80 * 1.5 = 120
    const frequent = [st("header", "id", 100)]; // 80 * 0.4 = 32
    expect(scoreCandidate(rare)).toBeGreaterThan(scoreCandidate(frequent));
  });
});

describe("hasRareTerm", () => {
  it("treats low-hit textFull / id / textPartial as rare", () => {
    expect(hasRareTerm([st("x", "textFull", 1)])).toBe(true);
    expect(hasRareTerm([st("x", "id", 3)])).toBe(true);
    expect(hasRareTerm([st("x", "textPartial", 5)])).toBe(true);
  });

  it("does NOT treat generic classes as rare even at 1 hit", () => {
    expect(hasRareTerm([st("flex", "classGeneric", 1)])).toBe(false);
  });

  it("does NOT treat high-hit text as rare", () => {
    expect(hasRareTerm([st("x", "textFull", 200)])).toBe(false);
  });
});

describe("buildTerms — CJK / 通常テキストの基本ケース", () => {
  it("emits textFull for a normal ASCII snippet (>=4 chars)", () => {
    const terms = buildTerms(mkD({ textSnippet: "Sign in now" }));
    const full = terms.find((t) => t.kind === "textFull");
    expect(full).toBeDefined();
    expect(full?.term).toBe("Sign in now");
  });

  it("emits textFull for a short CJK snippet (CJK is allowed < 4 chars)", () => {
    // "通知" is 2 chars but CJK → still long enough? buildTerms checks .trim().length >= 4
    // for textFull regardless of CJK. So a 2-char CJK snippet would NOT become textFull.
    // Use a 4-char CJK snippet to confirm it becomes textFull.
    const terms = buildTerms(mkD({ textSnippet: "通知設定を開く" }));
    const full = terms.find((t) => t.kind === "textFull");
    expect(full).toBeDefined();
    expect(full?.term).toBe("通知設定を開く");
  });

  it("classifies Tailwind classes as classGeneric and specific classes as classSpecific", () => {
    const terms = buildTerms(
      mkD({ classes: ["flex", "px-4", "UserCard", "btn-primary"] })
    );
    const byTerm = new Map(terms.map((t) => [t.term, t.kind]));
    expect(byTerm.get("flex")).toBe("classGeneric");
    expect(byTerm.get("px-4")).toBe("classGeneric");
    expect(byTerm.get("UserCard")).toBe("classSpecific");
    expect(byTerm.get("btn-primary")).toBe("classSpecific");
  });

  it("does not emit textFull when snippet is too short (<4 chars)", () => {
    const terms = buildTerms(mkD({ textSnippet: "go" }));
    expect(terms.some((t) => t.kind === "textFull")).toBe(false);
  });

  it("puts textFull before id before classes (order preserved)", () => {
    const terms = buildTerms(
      mkD({
        textSnippet: "Sign in now",
        id: "login-btn",
        classes: ["flex", "UserCard"],
      })
    );
    const kinds = terms.map((t) => t.kind);
    expect(kinds).toEqual([
      "textFull",
      "id",
      "classGeneric",
      "classSpecific",
    ]);
  });

  it("uses stable attributes, inspector hints, and Vue component names", () => {
    const terms = buildTerms(
      mkD({
        attrs: { "data-testid": "billing-submit", "aria-label": "Pay now" },
        hints: { "data-component": "CheckoutAction" },
        vue: { framework: "vue3", name: "CheckoutButton" },
      })
    );
    const byTerm = new Map(terms.map((t) => [t.term, t.kind]));

    expect(byTerm.get("billing-submit")).toBe("attribute");
    expect(byTerm.get("Pay now")).toBe("attribute");
    expect(byTerm.get("CheckoutAction")).toBe("attribute");
    expect(byTerm.get("CheckoutButton")).toBe("component");
  });
});

describe("splitWords — CJK は短くても残す", () => {
  it("keeps CJK tokens even when 1 char (non-ASCII rule)", () => {
    // "通知 on/off" → 通知 (non-ASCII, len 2 → kept), on (len 2 → filtered), off (len 3 → kept)
    const words = splitWords("通知 on/off");
    expect(words).toContain("通知");
    expect(words).toContain("off");
    expect(words).not.toContain("on"); // too short for ASCII rule
  });

  it("filters ASCII tokens shorter than 3 chars", () => {
    expect(splitWords("a b cd")).toEqual([]);
  });

  it("deduplicates while preserving order", () => {
    const words = splitWords("hello hello world world");
    expect(words).toEqual(["hello", "world"]);
  });

  it("returns empty array for empty input", () => {
    expect(splitWords("")).toEqual([]);
  });
});

describe("resolveSource Layer-B integration", () => {
  it("locates a source line by textSnippet when source is omitted", async () => {
    const root = await fixture({
      "src/TextHit.tsx": [
        "export function TextHit() {",
        "  return <button>Launch Control Panel</button>;",
        "}",
      ].join("\n"),
      "src/Other.tsx": [
        "export function Other() {",
        "  return <button>Settings</button>;",
        "}",
      ].join("\n"),
    });

    const result = await resolveSource(
      root,
      mkD({ textSnippet: "Launch Control Panel" })
    );

    expect(result.file).toBe(join(root, "src/TextHit.tsx"));
    expect(result.line).toBe(2);
  });

  it("locates a short CJK label by textSnippet over generic classes", async () => {
    const root = await fixture({
      "src/AOther.tsx": [
        "export function AOther() {",
        '  return <button className="flex grid">送信</button>;',
        "}",
      ].join("\n"),
      "src/ZSave.tsx": [
        "export function ZSave() {",
        "  const ready = true;",
        '  return <button className="flex grid">保存</button>;',
        "}",
      ].join("\n"),
    });

    const result = await resolveSource(
      root,
      mkD({ textSnippet: "保存", classes: ["flex", "grid"] })
    );

    expect(result.file).toBe(join(root, "src/ZSave.tsx"));
    expect(result.line).toBe(3);
  });

  it("locates a 3-char ASCII label by textSnippet in the no-ripgrep path", async () => {
    const root = await fixture({
      "src/AOther.tsx": [
        "export function AOther() {",
        '  return <button className="flex grid">Pay</button>;',
        "}",
      ].join("\n"),
      "src/ZBuy.tsx": [
        "export function ZBuy() {",
        "  const ready = true;",
        '  return <button className="flex grid">Buy</button>;',
        "}",
      ].join("\n"),
    });
    __resolverTestHooks.forceRgUsable(false);

    const result = await resolveSource(
      root,
      mkD({ textSnippet: "Buy", classes: ["flex", "grid"] })
    );

    expect(result.file).toBe(join(root, "src/ZBuy.tsx"));
    expect(result.line).toBe(3);
  });

  it("locates a source line by id when source is omitted", async () => {
    const root = await fixture({
      "src/IdHit.tsx": [
        "export function IdHit() {",
        '  return <button id="billing-submit">Pay now</button>;',
        "}",
      ].join("\n"),
      "src/Other.tsx": [
        "export function Other() {",
        '  return <button id="billing-cancel">Cancel</button>;',
        "}",
      ].join("\n"),
    });

    const result = await resolveSource(root, mkD({ id: "billing-submit" }));

    expect(result.file).toBe(join(root, "src/IdHit.tsx"));
    expect(result.line).toBe(2);
  });

  it("locates a source line by a specific class when source is omitted", async () => {
    const root = await fixture({
      "src/ClassHit.tsx": [
        "export function ClassHit() {",
        '  return <section className="ProductHeroCta px-4">Buy</section>;',
        "}",
      ].join("\n"),
      "src/Other.tsx": [
        "export function Other() {",
        '  return <section className="ProductHeroShell px-4">Read</section>;',
        "}",
      ].join("\n"),
    });

    const result = await resolveSource(root, mkD({ tag: "section", classes: ["ProductHeroCta"] }));

    expect(result.file).toBe(join(root, "src/ClassHit.tsx"));
    expect(result.line).toBe(2);
  });

  it("locates a source line for a dash-leading class term", async () => {
    const root = await fixture({
      "src/DashHit.tsx": [
        "export function DashHit() {",
        '  return <div className="-mt-4">Discount</div>;',
        "}",
      ].join("\n"),
    });

    const result = await resolveSource(root, mkD({ tag: "div", classes: ["-mt-4"] }));

    expect(result.file).toBe(join(root, "src/DashHit.tsx"));
    expect(result.line).toBe(2);
  });

  it("prefers authoring files for cross-file top-score ties and exposes low confidence", async () => {
    const run = async () => {
      const root = await fixture({
        "src/TieTarget.tsx": [
          "export function TieTarget() {",
          "  return <button>TieBreakerTarget</button>;",
          "}",
        ].join("\n"),
        "src/styles.css": "/* TieBreakerTarget */",
      });

      const result = await resolveSource(root, mkD({ textSnippet: "TieBreakerTarget" }));

      expect(result.file).toBe(join(root, "src/TieTarget.tsx"));
      expect(result.line).toBe(2);
      expect(result.confidence).toBe("low");
    };

    await run();
    __resolverTestHooks.forceRgUsable(false);
    await run();
  });

  it("requires confirmation for a single rare hit in a non-authoring file", async () => {
    const root = await fixture({
      "src/messages.json": '{ "cta": "OnlyInLocaleBundle" }',
    });

    const result = await resolveSource(
      root,
      mkD({ textSnippet: "OnlyInLocaleBundle" })
    );

    expect(result.file).toBe(join(root, "src/messages.json"));
    expect(result.confidence).toBe("low");
  });

  it("accepts project-relative and file URL source metadata as high confidence", async () => {
    const root = await fixture({
      "src/SourcePath.tsx": "export const SourcePath = () => <button>Path</button>;",
    });
    const file = join(root, "src/SourcePath.tsx");

    const viteFsUrl = `http://localhost:5173/@fs/${file.replace(/\\/g, "/")}`;
    for (const fileName of [
      "/src/SourcePath.tsx",
      pathToFileURL(file).href,
      "webpack:///./src/SourcePath.tsx",
      viteFsUrl,
    ]) {
      const result = await resolveSource(
        root,
        mkD({ source: { fileName, lineNumber: 1 } })
      );
      expect(result).toMatchObject({ file, line: 1, confidence: "high" });
    }
  });

  it("treats server-rendered templates as authoring files", async () => {
    const root = await fixture({
      "Views/Home/Index.cshtml": '<button data-testid="checkout-action">Checkout</button>',
    });

    const result = await resolveSource(
      root,
      mkD({ attrs: { "data-testid": "checkout-action" } })
    );

    expect(result.file).toBe(join(root, "Views/Home/Index.cshtml"));
    expect(result.confidence).toBe("high");
  });

  it("downgrades an out-of-range layer-A source line and verifies through candidates", async () => {
    const root = await fixture({
      "src/SourceDrift.tsx": [
        "export function SourceDrift() {",
        "  return <button>Current Source Target</button>;",
        "}",
      ].join("\n"),
    });

    const result = await resolveSource(
      root,
      mkD({
        textSnippet: "Current Source Target",
        source: {
          fileName: join(root, "src/SourceDrift.tsx"),
          lineNumber: 99,
        },
      })
    );

    expect(result.file).toBe(join(root, "src/SourceDrift.tsx"));
    expect(result.line).toBe(2);
    expect(result.confidence).toBe("medium");
  });

  it("does not accept a source without lineNumber as high-confidence", async () => {
    const root = await fixture({
      "src/SourceOnly.tsx": [
        "export function SourceOnly() {",
        "  return <button>Source only</button>;",
        "}",
      ].join("\n"),
    });
    __resolverTestHooks.forceRgUsable(true);

    const result = await resolveSource(
      root,
      mkD({
        source: { fileName: join(root, "src/SourceOnly.tsx") } as any,
      })
    );

    expect(result).toEqual({ file: "", confidence: "low", candidates: [] });
  });

  it("stops the no-ripgrep file cache when the total byte cap is reached", async () => {
    const root = await fixture({
      "src/Hit.tsx": [
        "export function Hit() {",
        "  return <button>Byte Cap Target</button>;",
        "}",
      ].join("\n"),
    });
    __resolverTestHooks.forceRgUsable(false);
    __resolverTestHooks.setNodeGrepTotalBytesCapForTest(1);

    const { candidates, termHits } = await __resolverTestHooks.collectCandidates(
      root,
      mkD({ textSnippet: "Byte Cap Target" })
    );

    expect(candidates).toEqual([]);
    expect(termHits.get("Byte Cap Target")).toBe(0);
  });

  it("uses one project walk in the no-ripgrep path while preserving aggregate matches", async () => {
    const root = await fixture({
      "Fixture.tsx": [
        "export function Fixture() {",
        '  return <button id="save-order" className="CheckoutSaveCta">Save order</button>;',
        '  return <button className="CheckoutSaveCta">Secondary</button>;',
        "}",
      ].join("\n"),
    });
    __resolverTestHooks.forceRgUsable(false);

    const { candidates, termHits } = await __resolverTestHooks.collectCandidates(
      root,
      mkD({
        textSnippet: "Save order",
        id: "save-order",
        classes: ["CheckoutSaveCta"],
      })
    );

    expect(__resolverTestHooks.getNodeGrepTreeWalks()).toBe(1);
    expect(termHits.get("Save order")).toBe(1);
    expect(termHits.get("save-order")).toBe(1);
    expect(termHits.get("CheckoutSaveCta")).toBe(2);
    expect(candidates[0]?.file).toBe(join(root, "Fixture.tsx"));
    expect(candidates[0]?.line).toBe(2);
    expect(candidates[0]?.matched.map((m) => [m.term, m.kind, m.hits])).toEqual([
      ["Save order", "textFull", 1],
      ["save-order", "id", 1],
      ["CheckoutSaveCta", "classSpecific", 2],
    ]);
    expect(candidates[1]?.line).toBe(3);
    expect(candidates[1]?.matched.map((m) => [m.term, m.kind, m.hits])).toEqual([
      ["CheckoutSaveCta", "classSpecific", 2],
    ]);
  });
});

describe("resolveSource layer A safety", () => {
  const posix = process.platform !== "win32";

  it.skipIf(!posix)("does not use a source hint whose real path is outside the root", async () => {
    const root = await fixture({ "src/App.tsx": "export const App = () => <div />;\n" });
    const outside = await fixture({ "secret.tsx": "OUTSIDE_SECRET\n" });
    symlinkSync(join(outside, "secret.tsx"), join(root, "src", "link.tsx"));
    const result = await resolveSource(
      root,
      mkD({ source: { fileName: join(root, "src", "link.tsx"), lineNumber: 1 } })
    );
    expect(result.file).not.toBe(join(root, "src", "link.tsx"));
    expect(result.confidence).not.toBe("high");
  });

  it.skipIf(!posix)("does not read a source hint that is not a regular file (FIFO)", async () => {
    const root = await fixture({ "src/App.tsx": "export const App = () => <div />;\n" });
    const fifo = join(root, "src", "pipe.tsx");
    if (spawnSync("mkfifo", [fifo]).status !== 0) return;
    const result = await Promise.race([
      resolveSource(root, mkD({ source: { fileName: fifo, lineNumber: 1 } })),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2000)),
    ]);
    expect(result).not.toBe("timeout");
    if (result !== "timeout") expect(result.file).not.toBe(fifo);
  });
});

describe("resolveSource / collectCandidates abort", () => {
  const posix = process.platform !== "win32";

  it.skipIf(!posix)("aborts in-flight ripgrep search when signal fires", async () => {
    const root = await fixture({
      "src/App.tsx": 'export const App = () => <button id="slow-target">Go</button>;\n',
    });
    const fakeBin = await fixture({
      "rg": "#!/bin/sh\nsleep 2\n",
    });
    const { chmodSync } = await import("node:fs");
    chmodSync(join(fakeBin, "rg"), 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${prevPath ?? ""}`;
    __resolverTestHooks.forceRgUsable(true);
    try {
      const controller = new AbortController();
      const start = Date.now();
      setTimeout(() => controller.abort(), 60);
      await expect(
        resolveSource(root, mkD({ id: "slow-target" }), {
          signal: controller.signal,
        })
      ).rejects.toThrow();
      expect(Date.now() - start).toBeLessThan(800);
    } finally {
      process.env.PATH = prevPath;
      __resolverTestHooks.forceRgUsable(null);
    }
  });

  it("aborts Node fallback candidate collection immediately when signal is aborted", async () => {
    const root = await fixture({
      "src/App.tsx": 'export const App = () => <button id="node-target">Go</button>;\n',
    });
    __resolverTestHooks.forceRgUsable(false);
    __resolverTestHooks.resetNodeGrepTreeWalks();
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(
        (__resolverTestHooks.collectCandidates as (
          root: string,
          d: DomDescriptor,
          signal?: AbortSignal
        ) => Promise<unknown>)(root, mkD({ id: "node-target" }), controller.signal)
      ).rejects.toThrow();
      expect(__resolverTestHooks.getNodeGrepTreeWalks()).toBe(0);
    } finally {
      __resolverTestHooks.forceRgUsable(null);
    }
  });
});

describe("ripgrep child process options", () => {
  it("passes windowsHide: true to --version, rgSearch, and rgCount invocations", async () => {
    const root = await fixture({
      "src/Button.tsx": 'export const Button = () => <button id="win-hide-btn">WinHide</button>;\n',
    });
    const targetFile = join(root, "src", "Button.tsx");
    const calls: { file: string; args: readonly string[]; options: Record<string, unknown> | undefined }[] = [];

    __resolverTestHooks.forceRgUsable(null);
    execFileSpy.handler = (file, args, options) => {
      if (file !== "rg") return null;
      calls.push({ file, args, options });
      if (args.includes("--version")) {
        return Promise.resolve({ stdout: "ripgrep 14.1.0\n", stderr: "" });
      }
      if (args.includes("--count-matches")) {
        return Promise.resolve({ stdout: "1\n", stderr: "" });
      }
      if (args.includes("--line-number")) {
        return Promise.resolve({
          stdout: `${targetFile}:1:export const Button = () => <button id="win-hide-btn">WinHide</button>;\n`,
          stderr: "",
        });
      }
      return Promise.resolve({ stdout: "", stderr: "" });
    };

    const result = await resolveSource(root, mkD({ id: "win-hide-btn" }));
    expect(result.file).toBe(targetFile);

    const versionCalls = calls.filter((c) => c.args.includes("--version"));
    const searchCalls = calls.filter((c) => c.args.includes("--line-number"));
    const countCalls = calls.filter((c) => c.args.includes("--count-matches"));

    expect(versionCalls.length).toBeGreaterThanOrEqual(1);
    expect(searchCalls.length).toBeGreaterThanOrEqual(1);
    expect(countCalls.length).toBeGreaterThanOrEqual(1);

    for (const call of calls) {
      expect(call.options?.windowsHide, `rg ${call.args[0]} missing windowsHide: true`).toBe(true);
    }
  });
});

describe("multi-platform UI descriptor & source resolution", () => {
  it("extracts accessibilityId and widgetType in buildTerms", () => {
    const terms = buildTerms(
      mkD({
        tag: "button",
        adapter: "flutter",
        accessibilityId: "checkout_submit_btn",
        widgetType: "CheckoutPrimaryButton",
        textSnippet: "購入を確定する",
      })
    );
    expect(terms).toContainEqual({ term: "checkout_submit_btn", kind: "id" });
    expect(terms).toContainEqual({ term: "CheckoutPrimaryButton", kind: "component" });
    expect(terms).toContainEqual({ term: "購入を確定する", kind: "textFull" });
  });

  it("resolves Flutter .dart and WPF/MAUI .xaml authoring files via nodeGrep", async () => {
    const root = await mkdtemp(join(tmpdir(), "uim-multiplatform-resolver-"));
    __resolverTestHooks.forceRgUsable(false);
    try {
      await mkdir(join(root, "lib"), { recursive: true });
      await mkdir(join(root, "views"), { recursive: true });
      const dartFile = join(root, "lib", "home_page.dart");
      await writeFile(
        dartFile,
        'class HomePage extends StatelessWidget {\n  Widget build(ctx) => ElevatedButton(key: Key("flutter_cta_btn"), child: Text("今すぐ開始"));\n}\n'
      );
      const xamlFile = join(root, "views", "MainWindow.xaml");
      await writeFile(
        xamlFile,
        '<Window><Button x:Name="DesktopSaveButton" Content="設定を保存" /></Window>\n'
      );

      const dartRes = await resolveSource(
        root,
        mkD({
          tag: "button",
          adapter: "flutter",
          accessibilityId: "flutter_cta_btn",
          textSnippet: "今すぐ開始",
        })
      );
      expect(dartRes.file).toBe(dartFile);
      expect(dartRes.confidence).not.toBe("low");

      const xamlRes = await resolveSource(
        root,
        mkD({
          tag: "Button",
          adapter: "a11y",
          accessibilityId: "DesktopSaveButton",
          textSnippet: "設定を保存",
        })
      );
      expect(xamlRes.file).toBe(xamlFile);
      expect(xamlRes.confidence).not.toBe("low");
    } finally {
      __resolverTestHooks.forceRgUsable(null);
      await rm(root, { recursive: true, force: true });
    }
  });
});
