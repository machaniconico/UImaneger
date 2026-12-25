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

    const fileUrl = pathToFileURL(file);
    for (const fileName of new Set([
      "/src/SourcePath.tsx",
      fileUrl.href,
      "webpack:///./src/SourcePath.tsx",
      // Single slash before a POSIX path or Windows drive; Vite can also emit a doubled POSIX slash.
      `http://localhost:5173/@fs${fileUrl.pathname}`,
      `http://localhost:5173/@fs/${file.replace(/\\/g, "/")}`,
    ])) {
      const result = await resolveSource(
        root,
        mkD({ source: { fileName, lineNumber: 1 } })
      );
      expect(result).toMatchObject({ file, line: 1, confidence: "high" });
    }
  });

  it("re-matches text and id inside an approximate source file instead of trusting a shifted line", async () => {
    const target = '<button id="checkout-submit">Place order</button>';
    const root = await fixture({
      "src/App.tsx": `export const Cancel = () => <button>Cancel order</button>;\nexport const Submit = () => ${target};`,
      "src/Another.tsx": `export const Submit = () => ${target};`,
    });
    const result = await resolveSource(root, mkD({
      id: "checkout-submit", textSnippet: "Place order",
      source: { fileName: "http://localhost:5173/src/App.tsx", lineNumber: 1, columnNumber: 7, approximate: true },
    }));

    expect(result).toMatchObject({ file: join(root, "src/App.tsx"), line: 2, confidence: "high" });
    expect(result.col).toBeUndefined();
  });

  it("keeps ambiguous matches from an approximate source below high confidence", async () => {
    const root = await fixture({
      "src/App.tsx": [
        "export const Other = () => <button>Cancel order</button>;",
        "export const One = () => <button>Place order</button>;",
        "export const Two = () => <button>Place order</button>;",
      ].join("\n"),
    });
    const result = await resolveSource(root, mkD({
      textSnippet: "Place order",
      source: { fileName: "/src/App.tsx", lineNumber: 1, approximate: true },
    }));

    expect(result.confidence).not.toBe("high");
    expect(result.candidates?.map(({ line }) => line)).toEqual([2, 3]);
  });

  it("returns no line when approximate source metadata has no matching DOM clues", async () => {
    const root = await fixture({
      "src/App.tsx": "export const Other = () => <button>Cancel order</button>;",
    });
    const result = await resolveSource(root, mkD({
      source: { fileName: "/src/App.tsx", lineNumber: 1, approximate: true },
    }));

    expect(result).toMatchObject({ confidence: "low", candidates: [] });
    expect(result.line).toBeUndefined();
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

    expect(result).toEqual({ file: "", confidence: "low", candidates: [], evidence: [] });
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

describe("resolution evidence", () => {
  it("keeps the metadata position and suggests alternatives outside ±20 lines", async () => {
    const root = await fixture({
      "App.tsx": "<span>Other</span>" + "\n".repeat(21) + "<button>Submit</button>",
    });
    const result = await resolveSource(root, mkD({
      source: { fileName: "App.tsx", lineNumber: 1 }, textSnippet: "Submit",
    }));
    expect(result).toMatchObject({ confidence: "medium", line: 1, candidates: [{ line: 22 }] });
    expect(result.evidence?.map(e => e.kind)).toEqual(["framework-source", "source-mismatch"]);
  });

  it.each<Partial<DomDescriptor>>([
    { textSnippet: "Submit" },
    { id: "submit-action" },
    { hints: { "data-testid": "submit-action" } },
    { attrs: { title: "OK" } },
    { textSnippet: "Submit", attrs: { type: "button", title: "a" }, classes: ["flex"] },
  ])("requires more than the same tag for %j", async descriptor => {
    const root = await fixture({
      "App.tsx": (descriptor.classes ? '<button className="flex">Cancel</button>' : "<button>Cancel</button>") +
        "\n".repeat(30) + "<button>Submit</button>",
    });
    const result = await resolveSource(root, mkD({
      ...descriptor, source: { fileName: "App.tsx", lineNumber: 1 },
    }));
    expect(result).toMatchObject({ confidence: "medium", line: 1 });
    expect(result.evidence?.map(e => e.kind)).toContain("source-mismatch");
    if (descriptor.textSnippet) expect(result.candidates?.some(c => c.line === 31)).toBe(true);
  });

  it("does not match textSnippet inside an identifier and still searches Layer B", async () => {
    const root = await fixture({
      "App.tsx": "<form onSubmit={save}><button>Cancel</button></form>" +
        "\n".repeat(31) + "<button>Submit</button>",
    });
    const result = await resolveSource(root, mkD({
      source: { fileName: "App.tsx", lineNumber: 1 }, textSnippet: "Submit",
    }));
    expect(result).toMatchObject({ confidence: "medium", line: 1 });
    expect(result.evidence?.map(e => e.kind)).toEqual(["framework-source", "source-mismatch"]);
    expect(result.candidates?.some(c => c.line === 32)).toBe(true);
  });

  it.each([
    ["App.tsx", "<button>Cancel</button>", "n"],
    ["App.vue", "<template><button>Cancel</button></template>", "n"],
    ["App.tsx", "<button>Resubmit</button>", "submit"],
    ["App.tsx", "<button>né</button>", "n"],
    ["App.tsx", "<Submit.Provider>{Submit}</Submit.Provider>", "Submit"],
    ["App.tsx", 'import x from "./Submit";\n// Submit\n<button>Cancel</button>', "Submit"],
    ["App.vue", '<button @click="n => Go()">{{ Submit }}</button>', "Submit"],
    ["App.vue", "<script>if (a > b) { Submit() }</script><button>Cancel</button>", "Submit"],
    ["App.dart", "List<String> Submit = foo<Bar>();", "Submit"],
  ])("does not match non-text tokens in %s: %j for %j", async (name, code, textSnippet) => {
    const root = await fixture({ [name]: code });
    const result = await resolveSource(root, mkD({
      source: { fileName: name, lineNumber: code.split("\n").length }, textSnippet,
    }));
    // コンポーネント呼び出しは別の根拠で high になるため、テキスト一致の有無を見る。
    expect(result.evidence?.map(e => e.kind)).not.toContain("text-match");
    if (!code.startsWith("<Submit")) expect(result.confidence).toBe("medium");
  });

  it.each([
    ["App.tsx", "<button>n</button>", "n"],
    ["App.tsx", "<button>\n  Save (all)\n  changes?\n</button>", "Save (all) changes?"],
    ["App.tsx", '<button>{busy ? "Saving" : `Submit ${n}`}</button>', "Submit"],
    ["App.tsx", '<input value="Submit" />', "Submit"],
    ["App.tsx", "<button>保存</button>", "保存"],
    ["App.tsx", "<p>" + "a".repeat(200) + "</p>", "a".repeat(120)],
    ["App.vue", '<button :disabled="a > b">\n  Submit {{ n }}\n</button>', "Submit"],
    ["App.vue", "<button>Don't save</button>", "Don't save"],
    ["App.dart", "Text('Submit')", "Submit"],
    ["App.pug", "button Submit", "Submit"],
  ])("matches displayed text in %s: %j for %j", async (name, code, textSnippet) => {
    const root = await fixture({ [name]: code });
    const result = await resolveSource(root, mkD({
      source: { fileName: name, lineNumber: 1 }, textSnippet,
    }));
    expect(result.confidence).toBe("high");
    expect(result.evidence).toContainEqual({ kind: "text-match", detail: textSnippet });
  });

  it.each([
    ["binary chain", "const x=" + "a+".repeat(15000) + "b;"],
    ["nested parentheses", "const x=" + "(".repeat(20000) + "a" + ")".repeat(20000) + ";"],
    ["component line", "const x=" + "a+".repeat(15000) + "<div />;"],
  ])("falls through to Layer B for a deep AST: %s", async (_name, code) => {
    const root = await fixture({ "App.tsx": code, "Other.tsx": "<button>Submit</button>" });
    const result = await resolveSource(root, mkD({
      source: { fileName: "App.tsx", lineNumber: 1 }, textSnippet: "Submit",
    }));
    expect(result).toMatchObject({ file: join(root, "App.tsx"), confidence: "medium" });
    expect(result.candidates?.map(c => c.file)).toEqual([join(root, "Other.tsx")]);
  });

  it("finds a component call in a deep AST", async () => {
    const root = await fixture({ "App.tsx": "const x=" + "a+".repeat(15000) + "b;\n<Action label={label} />" });
    const result = await resolveSource(root, mkD({
      source: { fileName: "App.tsx", lineNumber: 2 }, textSnippet: "Submit",
    }));
    expect(result.confidence).toBe("high");
  });

  // 層A (source あり) と層B (rg / Node) で同じ判定になることを確かめる。
  const nonText: [string, string][] = [
    ["App.tsx", "<form onSubmit={save}/>"],
    ["App.pug", "Submit Cancel"],
    ["App.pug", "div\n  Submit Cancel"],
    ["App.pug", "li: Submit Cancel"],
    ["App.pug", 'button(@click="Submit()") Cancel'],
    ["App.pug", "button(\n  onClick=Submit\n) Cancel"],
    ["App.pug", "//- Submit\nbutton Cancel"],
    ["App.pug", "p= Submit"],
    ["App.slim", 'button onclick="Submit()" Cancel'],
    ["App.haml", '%button{ onclick: "Submit()" } Cancel'],
    ["App.haml", "%Submit Cancel"],
    ["App.mdx", "<Submit />"],
    ["App.mdx", "<Submit>Cancel</Submit>"],
    ["App.mdx", 'import Submit from "./x"\n\n<Submit\n  label="Cancel"\n/>'],
    ["App.mdx", "<button onClick={() => Submit()}>{Submit()}</button>"],
    ["App.html", "<Submit />"],
    ["App.html", '<button onclick="Submit()">Cancel</button>'],
    ["App.html", '<button (click)="Submit()">Cancel</button>'],
    ["App.html", '<button x-on:click="Submit()">Cancel</button>'],
    ["App.vue", "<template><Submit /></template>"],
    ["App.vue", '<button @click="Submit()">Cancel</button>'],
    ["App.vue", '<button @click.prevent="Submit">Cancel</button>'],
    ["App.vue", '<button v-on:click="Submit()">Cancel</button>'],
    ["App.vue", '<button :label="Submit()">Cancel</button>'],
    ["App.svelte", "<Submit />"],
    ["App.svelte", '<button on:click="{Submit}">Cancel</button>'],
    ["App.svelte", '<button on:click={() => Submit("Submit")}>Cancel</button>'],
    ["App.hbs", "{{#if ok}}<Submit />{{/if}}"],
    ["App.tsx", 'const S = require("./Submit");'],
    ["App.tsx", 'const S = lazy(() => import("./Submit"));'],
  ];
  const displayed: [string, string][] = [
    ["App.pug", "Submit Submit"],
    ["App.pug", "p.\n  Submit your form"],
    ["App.pug", 'button(@click="go()" title="Submit") Cancel'],
    ["App.pug", "li: a Submit"],
    ["App.slim", 'button type="button" Submit'],
    ["App.haml", "%button\n  Submit"],
    ["App.mdx", "Submit your form"],
    ["App.mdx", "<Submit>Submit</Submit>"],
    ["App.mdx", '<Button label="Submit" />'],
    ["App.mdx", "export const A = () => <b>Submit</b>"],
    ["App.html", '<button onclick="go()">Submit</button>'],
    ["App.vue", '<button @click="Submit()">Submit</button>'],
    ["App.vue", "<Button :label=\"ok ? 'Submit' : other\" />"],
    ["App.vue", '<Switch onLabel="Submit" />'],
    ["App.svelte", "<button on:click={Submit}>Submit</button>"],
    ["App.astro", "{items.map(i => <li>Submit</li>)}"],
    ["App.cshtml", "@if (ok) { <button>Submit</button> }"],
    ["App.tsx", "<form onSubmit={save}>Submit</form>"],
  ];
  const modes = ["layer A", "layer B (rg)", "layer B (node)"];
  const resolveText = async (mode: string, name: string, code: string, textSnippet = "Submit") => {
    const root = await fixture({ [name]: code });
    if (mode.includes("node")) __resolverTestHooks.forceRgUsable(false);
    return resolveSource(root, mkD({
      textSnippet, source: mode === "layer A" ? { fileName: name, lineNumber: 1 } : undefined,
    }));
  };

  describe.each(modes)("text tokens in %s", mode => {
    it.each(nonText)("ignores identifiers in %s: %j", async (name, code) => {
      const result = await resolveText(mode, name, code);
      expect(result.evidence?.map(e => e.kind)).not.toContain("text-match");
      expect(result.confidence).toBe(mode === "layer A" ? "medium" : "low");
      expect(result.candidates).toEqual([]);
    });

    it.each(displayed)("keeps displayed text in %s: %j", async (name, code) => {
      const result = await resolveText(mode, name, code);
      expect(result.confidence).toBe("high");
      expect(result.evidence).toContainEqual({ kind: "text-match", detail: "Submit" });
    });
  });

  // [ファイル名, コード, textSnippet]
  const deepParens = "const a=" + "(".repeat(20000) + "x" + ")".repeat(20000) + ";\n";
  const cornerNonText: [string, string, string, string][] = [
    ["Unicode event (@)", "App.vue", '<button @保存="Submit()">Cancel</button>', "Submit"],
    ["Unicode event (v-on:)", "App.vue", '<button v-on:保存.once="Submit()">Cancel</button>', "Submit"],
    ["Unicode event (Angular)", "App.html", '<button (保存)="Submit()">Cancel</button>', "Submit"],
    ["Unicode event (on:)", "App.svelte", '<button on:保存|once={() => log("Submit")}>Cancel</button>', "Submit"],
    ["Unicode bound attribute", "App.vue", '<button :ラベル="Submit()">Cancel</button>', "Submit"],
    ["deep handler", "App.svelte", '<button onclick={() => { if (ok) { log("Submit") } }}>Cancel</button>', "Submit"],
    ["deeper handler", "App.svelte", '<button onclick={() => { if (a) { if (b) { if (c) { log("Submit") } } } }}>Cancel</button>', "Submit"],
    ["deep handler in MDX", "App.mdx", '<button onClick={() => { if (ok) { log("Submit") } }}>Cancel</button>', "Submit"],
    ["brace in a string", "App.svelte", '<button onclick={() => { log("}"); log(\'}\'); log("Submit") }}>Cancel</button>', "Submit"],
    ["brace in a template literal", "App.svelte", '<button onclick={() => { log(`}${f({ a: "}" })}}`); log("Submit") }}>Cancel</button>', "Submit"],
    ["brace in a comment", "App.svelte", '<button onclick={() => { /* } */ // don\'t }\n log("}"); log("Submit") }}>Cancel</button>', "Submit"],
    ["brace in a regex", "App.svelte", '<button onclick={() => { x.replace(/[}"]/g, ""); log("Submit") }}>Cancel</button>', "Submit"],
    ["string in a JSX handler", "App.tsx", '<button onClick={() => log("Submit")}>Cancel</button>', "Submit"],
    ["template in a JSX handler", "App.tsx", '<button onClick={() => log(`Submit ${n}`)}>Cancel</button>', "Submit"],
    ["namespaced JSX handler", "App.tsx", '<button on:click={() => log("Submit")}>Cancel</button>', "Submit"],
    ...["return", "throw", "typeof", "return /* } */"].map((keyword): [string, string, string, string] => [
      `regex after ${keyword}`, "App.svelte",
      `<button onclick={() => { ${keyword} /[}}]/.test("Submit") }}>Cancel</button>`, "Submit",
    ]),
    ["regex after an arrow", "App.svelte", '<button onclick={() => /[}}]/.test("Submit")}>Cancel</button>', "Submit"],
    ["Unicode tag", "App.mdx", "<保存 />", "保存"],
    ["Unicode tag pair", "App.mdx", "<保存>Cancel</保存>", "保存"],
    ["Unicode tag after ASCII", "App.mdx", "<UI.保存 />", "保存"],
    ["comparison after a deep AST", "App.tsx", deepParens + "if (a > Submit) {}", "Submit"],
    ["comparison before JSX after a deep AST", "App.tsx", deepParens + "if (a > Submit) {}\nconst b = <b />;", "Submit"],
    ["paired comparisons after a deep AST", "App.tsx", deepParens + "const y = a<b && c > Submit && d <e;", "Submit"],
    ["handler after a deep AST", "App.tsx", deepParens + '<button onClick={() => log("Submit")}>Cancel</button>', "Submit"],
  ];
  const cornerDisplayed: [string, string, string, string][] = [
    ["Unicode event", "App.vue", '<button @保存="go()">Submit</button>', "Submit"],
    ["deep handler", "App.svelte", '<button onclick={() => { if (ok) { log("}") } }}>Submit</button>', "Submit"],
    ["attribute after a deep handler", "App.svelte", '<Button onclick={() => { if (ok) { go() } }} label="Submit" />', "Submit"],
    ["unclosed handler", "App.svelte", "<button>Submit</button><i onclick={() => {", "Submit"],
    ["Unicode tag", "App.mdx", "<保存>保存</保存>", "保存"],
    ["Unicode tag in an expression", "App.mdx", "{ok && <保存>Submit</保存>}", "Submit"],
    ["text before a Unicode tag", "App.vue", "<b>Submit<保存 /></b>", "Submit"],
    ["text beside a JSX handler", "App.tsx", '<button onClick={() => log("x")}>Submit</button>', "Submit"],
    ["non-event on* attribute", "App.tsx", '<Switch onLabel="Submit" />', "Submit"],
    ["division by a property named return", "App.svelte", "<button onclick={() => { x.return / 2 }}>Submit</button><i>a/b</i>", "Submit"],
    ["JSX text after a deep AST", "App.tsx", deepParens + "<button>Submit</button>", "Submit"],
    ["string after a deep AST", "App.tsx", deepParens + 'const label = "Submit";', "Submit"],
  ];
  describe.each(modes)("corner cases in %s", mode => {
    it.each(cornerNonText)("ignores %s in %s", async (_label, name, code, snippet) => {
      const result = await resolveText(mode, name, code, snippet);
      expect(result.evidence?.map(e => e.kind)).not.toContain("text-match");
      expect(result.confidence).toBe(mode === "layer A" ? "medium" : "low");
      expect(result.candidates).toEqual([]);
    });

    it.each(cornerDisplayed)("keeps %s in %s", async (_label, name, code, snippet) => {
      const result = await resolveText(mode, name, code, snippet);
      expect(result.confidence).toBe("high");
      expect(result.evidence).toContainEqual({ kind: "text-match", detail: snippet });
    });
  });

  it("does not rescan the whole file for every unclosed handler", async () => {
    const started = performance.now();
    const result = await resolveText("layer A", "App.svelte", "<b>Submit</b>" + "<i on:x={ ".repeat(5000));
    expect(result.confidence).toBe("high");
    expect(performance.now() - started).toBeLessThan(3000); // 毎回走査すると 10 秒以上かかる
  });

  it("keeps non-ASCII angle brackets in Markdown, where they are not tags", async () => {
    const result = await resolveText("layer A", "App.md", "<保存> を押す", "保存");
    expect(result.confidence).toBe("high");
  });

  const commentedModulePaths = [
    'const x = import( // lazy\n "./Submit");',
    'const x = import( // lazy\r\n "./Submit");',
    'const x = require( // lazy\n "./Submit");',
    'const x = import( // one\n /* two */ // three\n "./Submit");',
    'const x = import /* lazy */ ( "./Submit");',
    `const x = import( // ${"long ".repeat(100)}\n "./Submit");`,
    'import x from // lazy\n "./Submit";',
    'const x = import(/* lazy */ ("./Submit"));',
    'const x = import((/* a */ ( // b\n "./Submit")));',
    "const x = require(('./Submit'));",
    'const x = import((`./Submit`));',
  ];
  const spreadHandlers = [
    '<button {...{onClick: () => log("Submit")}}>Cancel</button>',
    '<button {...{"onClick": () => log("Submit")}}>Cancel</button>',
    "<button {...{'onClick': () => log('Submit')}}>Cancel</button>",
    '<button {...{onClick() { log("Submit") }}}>Cancel</button>',
    '<button {...{async onClick(e = f()): Promise<void> { log("Submit") }}}>Cancel</button>',
    '<button {...{id: "a", // note\n onClick: (a, b) => { log(a, "}", "Submit") }}}>Cancel</button>',
    '<button {...{onClick: ok ? run : () => log(`${a}, Submit`, "Submit")}}>Cancel</button>',
    'const props = { onClick: () => log(1, "Submit") };',
    '<button {...{["onClick"]: () => log("Submit")}}>Cancel</button>',
    "<button {...{['onClick']: () => log('Submit')}}>Cancel</button>",
    '<button {...{[`onClick`]: () => log("Submit")}}>Cancel</button>',
    '<button {...{id: "a", [ /* a */ "onClick" // b\n ] /* c */ : () => { log("}", "Submit") }}}>Cancel</button>',
    '<button {...{[("onClick")]: () => log("Submit")}}>Cancel</button>',
    '<button {...{["onClick"]() { log("Submit") }}}>Cancel</button>',
    '<button {...{async ["onClick"](e): Promise<void> { log("Submit") }}}>Cancel</button>',
    '<button {...{async["onClick"]() { log("Submit") }}}>Cancel</button>',
  ];

  describe.each(modes.slice(1))("beyond the AST parse cap: %s", mode => {
    const crowd = (count: number, code: string) => Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`a${String(i).padStart(3, "0")}.tsx`, code])
    );
    const resolveIn = async (files: Record<string, string>) => {
      const root = await fixture(files);
      if (mode.includes("node")) __resolverTestHooks.forceRgUsable(false);
      return { root, result: await resolveSource(root, mkD({ textSnippet: "Submit" })) };
    };

    it.each([
      ["plain text", "<button>Submit</button>"],
      ["entity", "<button>&nbsp;Submit</button>"],
      ["string literal", 'const label = "Submit";'],
      ["next to expressions", "<p>{ok && <i />} Submit {f({ a: 1 })}</p>"],
      ["semicolon in the text", "<button>Submit; continue</button>"],
      ["statement-like text", "<p>Please import Submit; const x = 1</p>"],
      ["fragment", "<>Submit</>"],
      ["fragment in a function body", "function App(){return <>Submit</>}"],
      ["fragment in an expression", "<div>{ok && <>Submit</>}</div>"],
      ["string next to a module path", 'import a from "./a"; const label = "Submit";'],
      ["string passed to Array.from", 'const a = Array.from("Submit");'],
      ["quoted text after from", '<p>Sent from "Submit"</p>'],
      ["type arguments", '<Select<string> title="a > b">Submit</Select>'],
      ["element in an attribute", "<A icon={<b />}>Submit</A>"],
      ["element in an expression", "<ul>{items.map(i => <li key={i}>Submit {i}</li>)}</ul>"],
      ["comparison in an expression", "<p>{a<b && c} Submit</p>"],
      ["deeply nested", "<div>".repeat(60) + "<i />Submit" + "</div>".repeat(60)],
      ["string before a commented import()", 'const label = "Submit"; const x = import( // lazy\n "./a");'],
      ["string mentioning from", `const label = "Sent from 'Submit'";`],
      ["property after a handler", '<A {...{onClick: () => f(1, "}"), title: "Submit"}} />'],
      ["property after a handler method", '<A {...{onClick(e) { f({ e }) }, title: "Submit"}} />'],
      ["text after a spread handler", '<A {...{onClick: () => f("x")}}>Submit</A>'],
      ["non-event property", '<A {...{onLabel: "Submit"}} />'],
      ["computed non-event property", '<A {...{["onLabel"]: "Submit"}} />'],
      ["property after a computed handler", '<A {...{["onClick"]: () => f(1, "}"), title: "Submit"}} />'],
      ["property after a computed handler method", '<A {...{["onClick"](e) { f({ e }) }, title: "Submit"}} />'],
      ["event name in an array", '<p>{[a, ["onClick"], "Submit"]}</p>'],
      ["string after a parenthesized import()", 'const x = import(("./a")); const label = "Submit";'],
      ["branch after an event-like name", '<p>{ok ? onLoad : "Submit"}</p>'],
      ["call of an event-like name", '<p>{[a, onFormat("Submit")]}</p>'],
      ["event-like text in a string", 'const a = "x, onClick: y"; const label = "Submit";'],
      ["after an arrow function", "<A f={() => { if (a) { b() } }}>Submit</A>"],
    ])("still finds the real text in the 201st file: %s", async (_label, code) => {
      const { root, result } = await resolveIn({ ...crowd(200, "<Submit />"), "z.tsx": code });
      expect(result).toMatchObject({ file: join(root, "z.tsx"), line: 1, confidence: "high" });
    });

    it.each([
      "<Submit />",
      "if (a > Submit) {}",
      "if (a > Submit) {}\nconst b = <b />;",
      "const A = () => <i />\nfunction Submit() {\n  return <b />\n}",
      "<p>{Submit && <i />}</p>",
      "const x = a<b && c > Submit && d <e;",
      "const x = a<b && c > Submit && d <e;\nconst y = <b>Cancel</b>;",
      "const x = useState<string>(Submit);\nconst y = <b />;",
      '<button onClick={() => log("Submit")}>Cancel</button>',
      'import Submit from "./Submit";',
      "import {\n  Submit,\n} from './Submit';",
      'import "./Submit";',
      'export * from "./Submit";',
      'const S = require("./Submit");',
      'const S = lazy(() => import("./Submit"));',
      'const S = import(/* @vite-ignore */ "./Submit");',
      ...commentedModulePaths,
      ...spreadHandlers,
    ])("still ignores identifiers in the 201st file: %j", async code => {
      const { result } = await resolveIn({ ...crowd(200, "<Submit />"), "z.tsx": code });
      expect(result).toMatchObject({ file: "", confidence: "low", candidates: [] });
    });
  });

  it.each(modes.flatMap(mode => commentedModulePaths.map(code => [mode, code])))(
    "ignores module paths after comments: %s: %j", async (mode, code) => {
      const result = await resolveText(mode, "App.tsx", code);
      expect(result.evidence?.map(e => e.kind)).not.toContain("text-match");
      expect(result.confidence).toBe(mode === "layer A" ? "medium" : "low");
    });

  it.each(modes.flatMap(mode => spreadHandlers.map(code => [mode, code])))("ignores event handlers in spread attributes: %s: %s", async (mode, code) => {
    const result = await resolveText(mode, "App.tsx", code);
    expect(result.evidence?.map(e => e.kind)).not.toContain("text-match");
    expect(result.confidence).toBe(mode === "layer A" ? "medium" : "low");
  });

  it.each(modes.flatMap(mode => [
    '<Switch {...{onLabel: "Submit"}} />',
    '<Switch {...{["onLabel"]: "Submit"}} />',
    '<Switch {...{[onClick]: "Submit"}} />',
    '<A {...{["onClick"]: () => f(1, "}"), title: "Submit"}} />',
  ].map(code => [mode, code])))("keeps non-event properties in spread attributes: %s: %s", async (mode, code) => {
    const result = await resolveText(mode, "App.tsx", code);
    expect(result.confidence).toBe("high");
  });

  it.each(modes.slice(1))("does not let identifiers crowd out or split into text matches: %s", async mode => {
    const forms = "<form onSubmit={save}/>\n".repeat(30);
    const result = await resolveText(mode, "App.tsx", forms + "<button>Submit</button>");
    expect(result).toMatchObject({ line: 31, confidence: "high" });
    // 全文が見つからず単語に分割した場合も同じ。
    const partial = await resolveText(mode, "App.tsx", "<form onSubmit={save}/>", "Submit 12");
    expect(partial).toMatchObject({ file: "", confidence: "low", evidence: [] });
  });

  it.each(modes.slice(1))("keeps Japanese substrings and names shared with the text: %s", async mode => {
    const japanese = await resolveText(mode, "App.tsx", "<button>変更を保存する</button>", "保存");
    expect(japanese).toMatchObject({ line: 1, confidence: "high" });
    const root = await fixture({ "App.tsx": "<Checkout />" });
    const named = await resolveSource(root, mkD({ textSnippet: "Checkout", widgetType: "Checkout" }));
    expect(named.evidence?.map(e => e.kind)).toEqual(["component-match"]);
  });

  it("accepts a matching two-character stable attribute at the 20-line boundary", async () => {
    const root = await fixture({
      "App.tsx": "<button" + "\n".repeat(20) + ' title="OK" />',
    });
    const result = await resolveSource(root, mkD({
      source: { fileName: "App.tsx", lineNumber: 1 }, attrs: { title: "OK" },
    }));
    expect(result.confidence).toBe("high");
    expect(result.evidence).toContainEqual({ kind: "attribute-match", detail: "OK" });
  });

  it.each([
    "const ref = useRef<HTMLDivElement>(null);",
    "// <Foo>",
    "/* example\n<Foo />\n*/",
    'const label = "<Foo />";',
  ])("does not treat %j as a JSX component call", async code => {
    const root = await fixture({ "App.tsx": code });
    const result = await resolveSource(root, mkD({
      source: { fileName: "App.tsx", lineNumber: code.includes("\n") ? 2 : 1 },
      textSnippet: "Submit",
    }));
    expect(result.confidence).toBe("medium");
    expect(result.evidence?.map(e => e.kind)).toContain("source-mismatch");
  });

  it("accepts a component call with dynamic content and records direct matches", async () => {
    const root = await fixture({
      "App.tsx": "<Action label={label} />",
      "Other.tsx": '<button id="primary">Submit</button>',
    });
    const result = await resolveSource(root, mkD({
      source: { fileName: "App.tsx", lineNumber: 1 }, textSnippet: "Submit",
    }));
    expect(result.confidence).toBe("high");
    const direct = await resolveSource(root, mkD({ id: "primary", textSnippet: "Submit" }));
    expect(direct.evidence?.map(e => e.kind)).toEqual(["tag-match", "text-match", "attribute-match"]);
  });

  it.each(["15", "候補 2", "1.5", "-1", " 14\n"])("checks the entire LLM answer %j against shown candidates", async answer => {
    const claude = await import("./claude.ts");
    vi.spyOn(claude, "hasKey").mockReturnValue(true);
    const complete = vi.spyOn(claude, "complete").mockResolvedValue(answer);
    try {
      __resolverTestHooks.forceRgUsable(false);
      const root = await fixture({ "App.tsx": "<button>Submit</button>\n".repeat(16) });
      const result = await resolveSource(root, mkD({ textSnippet: "Submit" }));
      expect(complete).toHaveBeenCalledOnce();
      expect(result.line).toBe(answer.trim() === "14" ? 15 : 1);
      expect(result.evidence?.some(e => e.kind === "llm-selection")).toBe(answer.trim() === "14");
    } finally {
      vi.restoreAllMocks();
    }
  });
});
