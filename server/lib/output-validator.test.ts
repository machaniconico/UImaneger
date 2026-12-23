import { expect, it, vi } from "vitest";
import { validateEditOutput } from "./output-validator.ts";

it.each([
  ["a.json", "{}", "{]"],
  ["a.css", "a {}", "a {"],
  ["a.css", "a {}", "}{ "],
  ["a.ts", "const a = 2;", "const a = ;"],
  ["a.js", "f()", "f("],
  ["a.tsx", "<A/>", "<A></B>"],
  ["a.jsx", "<div/>", "<div>"],
])("blocks new syntax errors in %s", (file, original, proposed) => {
  expect(validateEditOutput(file, original, proposed)).toMatchObject({
    ok: false, blocking: true, issues: expect.arrayContaining([
      expect.objectContaining({ severity: "error", code: "SYNTAX_ERROR", file }),
    ]),
  });
});

it("ignores existing errors, moved comments, strings and CSS comments", () => {
  for (const [file, before, after] of [
    ["a.ts", "// ... existing code\nconst a = ;", "\n// ... existing code\nconst a = ;"],
    ["a.json", "{", "{ "],
    ["a.css", "a {", "p {"],
    ["a.css", "", 'a { content: "}"; /* { */ }'],
    ["a.js", "", 'const s = "// ... existing code";'],
  ]) expect(validateEditOutput(file, before, after).issues).toEqual([]);
});

it.each(["\n", "\r\n", "\r"])("detects omissions after JSX punctuation across %j", newline => {
  for (const quote of ["'", '"']) {
    const proposed = [
      `const A = () => <p>Don${quote}t</p>;`,
      "// ... existing code",
      `const s = ${quote}x${quote};`,
    ].join(newline);
    expect(validateEditOutput("a.tsx", "", proposed).issues).toMatchObject([
      { code: "OMISSION_COMMENT", line: 2 },
    ]);
  }
});

it("counts repeated diagnostics and omission comments separately", () => {
  const source = "const a = ;\n/* ... */\n";
  const result = validateEditOutput("a.ts", source, source.repeat(2));
  expect(result.issues).toMatchObject([
    { code: "SYNTAX_ERROR", line: 3 }, { code: "OMISSION_COMMENT", line: 4 },
  ]);
});

it("warns without blocking at the inclusive 30 line / 50% thresholds", () => {
  const before = "import {\n a\n} from 'a';\nimport 'b';\n" + "f();\n".repeat(26);
  const after = "// ... rest of file\n" + "f();\n".repeat(14);
  expect(validateEditOutput("a.ts", before, after)).toMatchObject({
    ok: true, blocking: false, issues: [
      { code: "OMISSION_COMMENT" }, { code: "MASS_DELETION" }, { code: "IMPORT_REMOVED" },
    ],
  });
  expect(validateEditOutput("a.ts", "f();\n".repeat(29), "").issues).toEqual([]);
  expect(validateEditOutput("a.ts", "f();\n".repeat(30), "f();\n".repeat(16)).issues).toEqual([]);
});

it("checks brackets and JSX when TypeScript is absent at runtime", async () => {
  vi.resetModules();
  vi.doMock("node:module", () => ({
    createRequire: () => () => { throw new Error("typescript unavailable"); },
  }));
  try {
    const { validateEditOutput: validate } = await import("./output-validator.ts");
    expect(validate("a.ts", "", "const a = ;").blocking).toBe(false);
    expect(validate("a.ts", "", "f([)]").blocking).toBe(true);
    expect(validate("a.jsx", "", "<A><B /></A>").blocking).toBe(false);
    expect(validate("a.tsx", "", "<A></B>").blocking).toBe(true);
  } finally {
    vi.doUnmock("node:module");
    vi.resetModules();
  }
});
