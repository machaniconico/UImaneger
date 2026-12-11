import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PROBE_BYTES, isFdInsideRoot, probeExists, probeReadText, withProbeBoundary } from "./project-probe.ts";

function withTmp(fn: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "uim-probe-"));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function makeFifo(path: string): boolean {
  try {
    execFileSync("mkfifo", [path]);
    return true;
  } catch {
    return false;
  }
}

describe("project-probe", () => {
  it("通常ファイルは読める", () => {
    withTmp((root) => {
      writeFileSync(join(root, "package.json"), '{"a":1}');
      expect(probeReadText(join(root, "package.json"))).toBe('{"a":1}');
      expect(probeReadText(join(root, "missing.json"))).toBeNull();
    });
  });

  it("FIFO は止まらず無視する(読まず、存在もしない扱い)", () => {
    withTmp((root) => {
      const fifo = join(root, "package.json");
      if (!makeFifo(fifo)) return;
      expect(probeReadText(fifo)).toBeNull();
      expect(probeExists(fifo)).toBe(false);
    });
  });

  it("root の外を指す symlink は境界指定中は読まない", () => {
    withTmp((base) => {
      const root = join(base, "root");
      mkdirSync(root);
      writeFileSync(join(base, "outside.json"), "{}");
      symlinkSync(join(base, "outside.json"), join(root, "package.json"));
      expect(withProbeBoundary(root, () => probeReadText(join(root, "package.json")))).toBeNull();
    });
  });

  it("境界未指定時は symlink の package.json も読める", () => {
    withTmp((root) => {
      mkdirSync(join(root, "real"));
      writeFileSync(join(root, "real", "package.json"), '{"c":3}');
      symlinkSync(join(root, "real", "package.json"), join(root, "package.json"));
      expect(probeReadText(join(root, "package.json"))).toBe('{"c":3}');
    });
  });

  it("上限ちょうどのファイルは読め、1 バイトでも超えると null", () => {
    withTmp((root) => {
      const pad = (n: number) => '{"a":"' + "x".repeat(n - 8) + '"}';
      writeFileSync(join(root, "ok.json"), pad(MAX_PROBE_BYTES));
      writeFileSync(join(root, "big.json"), pad(MAX_PROBE_BYTES + 1));
      expect(probeReadText(join(root, "ok.json"))?.length).toBe(MAX_PROBE_BYTES);
      expect(probeReadText(join(root, "big.json"))).toBeNull();
      expect(withProbeBoundary(root, () => probeReadText(join(root, "big.json")))).toBeNull();
    });
  });

  it("root 自体が symlink 経由でも境界内のファイルは読める", () => {
    withTmp((base) => {
      const real = join(base, "real");
      mkdirSync(real);
      writeFileSync(join(real, "package.json"), '{"b":2}');
      symlinkSync(real, join(base, "link"));
      const root = join(base, "link");
      expect(withProbeBoundary(root, () => probeReadText(join(root, "package.json")))).toBe('{"b":2}');
    });
  });

  it.runIf(process.platform === "linux")("fd 検証は root 外を開いた fd を拒否し、root 内は許可する", () => {
    withTmp((base) => {
      const root = join(base, "root");
      mkdirSync(root);
      writeFileSync(join(root, "in.json"), "{}");
      writeFileSync(join(base, "out.json"), "{}");
      const fdIn = openSync(join(root, "in.json"), "r");
      const fdOut = openSync(join(base, "out.json"), "r");
      try {
        expect(isFdInsideRoot(root, fdIn)).toBe(true);
        expect(isFdInsideRoot(root, fdOut)).toBe(false);
        expect(isFdInsideRoot(root, 99999)).toBe(false);
      } finally {
        closeSync(fdIn);
        closeSync(fdOut);
      }
    });
  });
});
