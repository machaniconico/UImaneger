import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectPackageManager,
  hasInstalledDependencies,
  packageBinaryPlan,
  packageInstallPlan,
  packageScriptPlan,
  prepareCommandInvocation,
} from "./package-manager.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "uim-pm-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true })));
});

describe("detectPackageManager", () => {
  it("prefers package.json packageManager over lockfiles", () => {
    const root = tempDir();
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
    expect(detectPackageManager(root, "yarn@4.6.0")).toEqual({
      name: "yarn",
      version: "4.6.0",
    });
  });

  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"],
  ] as const)("detects %s", (lockfile, expected) => {
    const root = tempDir();
    writeFileSync(join(root, lockfile), "");
    expect(detectPackageManager(root).name).toBe(expected);
  });
});

describe("package manager command plans", () => {
  it("uses each package manager's project binary command", () => {
    expect(packageBinaryPlan("npm", "vite", ["--port", "5180"])).toEqual({
      command: "npx",
      args: ["vite", "--port", "5180"],
    });
    expect(packageBinaryPlan("pnpm", "vite", [])).toEqual({
      command: "pnpm",
      args: ["exec", "vite"],
    });
    expect(packageBinaryPlan("yarn", "vite", [])).toEqual({
      command: "yarn",
      args: ["exec", "vite"],
    });
    expect(packageBinaryPlan("bun", "vite", [])).toEqual({
      command: "bunx",
      args: ["vite"],
    });
  });

  it("runs generic scripts with the selected package manager", () => {
    expect(packageScriptPlan("pnpm", "dev")).toEqual({
      command: "pnpm",
      args: ["run", "dev"],
    });
  });

  it("uses skip-build for modern Yarn and ignore-scripts elsewhere", () => {
    expect(packageInstallPlan({ name: "yarn", version: "4.6.0" }).args).toEqual([
      "install",
      "--mode=skip-build",
    ]);
    expect(packageInstallPlan({ name: "pnpm" }).args).toEqual([
      "install",
      "--ignore-scripts",
      "--ignore-pnpmfile",
    ]);
    expect(packageInstallPlan({ name: "npm" }).args).toEqual(["install", "--ignore-scripts"]);
    expect(packageInstallPlan({ name: "bun" }).args).toEqual(["install", "--ignore-scripts"]);
  });
});

describe("prepareCommandInvocation on Windows PATH lookup", () => {
  it("routes extension-less commands that resolve to .cmd/.bat through cmd.exe", () => {
    const bin = mkdtempSync(join(tmpdir(), "uim-winpath-"));
    try {
      writeFileSync(join(bin, "mvn.cmd"), "");
      writeFileSync(join(bin, "go.exe"), "");
      const env = { PATH: `C:\\nowhere;${bin}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      expect(
        prepareCommandInvocation("mvn", ["spring-boot:run"], {
          platform: "win32",
          comspec: "C:\\Windows\\System32\\cmd.exe",
          env,
        })
      ).toMatchObject({
        command: "C:\\Windows\\System32\\cmd.exe",
        args: ["/d", "/s", "/c", expect.any(String)],
        windowsVerbatimArguments: true,
      });
      // 開いたリポジトリ直下の同名バッチより PATH 上の実体を優先させるため、絶対パスで渡す。
      // Windows ではパスの大文字小文字と、空白・記号を含む場合の引用符が変わるので正規化して比べる。
      const commandLine = (invocation: { args: string[] }) =>
        invocation.args.at(-1)!.replace(/"/g, "").toLowerCase();
      const expectedPath = join(bin, "mvn.cmd").toLowerCase();
      expect(
        commandLine(prepareCommandInvocation("mvn", ["spring-boot:run"], { platform: "win32", env }))
      ).toBe(`${expectedPath} spring-boot:run`);
      // 引用符付きの PATH 要素と、空白だけの PATHEXT
      expect(
        commandLine(
          prepareCommandInvocation("mvn", [], { platform: "win32", env: { PATH: `"${bin}"`, PATHEXT: "   " } })
        )
      ).toBe(expectedPath);
      // 相対の PATH 要素は探さない(cmd.exe が開いたリポジトリ基準で解決してしまう)。
      // 一時ディレクトリは別ドライブになり得る(Windows CI では C: と D:)ので、cwd 配下に作って相対化する。
      mkdirSync(join(process.cwd(), ".tmp"), { recursive: true });
      const local = mkdtempSync(join(process.cwd(), ".tmp", "uim-relpath-"));
      try {
        writeFileSync(join(local, "mvn.cmd"), "");
        const relativeDir = relative(process.cwd(), local);
        expect(isAbsolute(relativeDir)).toBe(false);
        expect(
          prepareCommandInvocation("mvn", [], {
            platform: "win32",
            env: { PATH: relativeDir, PATHEXT: ".CMD" },
          }).command
        ).toBe("mvn");
      } finally {
        rmSync(local, { recursive: true, force: true });
      }
      // cmd.exe が展開・分割してしまう引数は拒否する
      writeFileSync(join(bin, "npm.cmd"), "");
      expect(() =>
        prepareCommandInvocation("mvn", ["-Dvalue=%TEMP%"], { platform: "win32", env })
      ).toThrow(/%/);
      expect(() => prepareCommandInvocation("npm", ["run", "a\nb"], { platform: "win32", env })).toThrow();
      // .exe は cmd.exe を挟まず PATH 上の絶対パスを直接起動する
      const goInvocation = prepareCommandInvocation("go", ["run", "."], { platform: "win32", env });
      expect(goInvocation.command.toLowerCase()).toBe(join(bin, "go.exe").toLowerCase());
      expect(goInvocation).toMatchObject({
        args: ["run", "."],
        shell: false,
        detached: false,
      });
      expect(goInvocation.windowsVerbatimArguments).toBeUndefined();
      // 見つからないコマンドはそのまま渡し、spawn の ENOENT として報告させる
      expect(prepareCommandInvocation("missing-tool", [], { platform: "win32", env }).command).toBe(
        "missing-tool"
      );
      // POSIX では PATH を見ない
      expect(prepareCommandInvocation("mvn", [], { platform: "linux", env }).command).toBe("mvn");
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("resolves npm and pnpm shims to absolute PATH .cmd files instead of bare names", () => {
    const bin = tempDir();
    writeFileSync(join(bin, "npm.cmd"), "");
    writeFileSync(join(bin, "pnpm.cmd"), "");
    const env = { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const commandLine = (invocation: { args: string[] }) =>
      invocation.args.at(-1)!.replace(/"/g, "").toLowerCase();

    const npmInvocation = prepareCommandInvocation("npm", ["run", "dev"], {
      platform: "win32",
      comspec: "C:\\Windows\\System32\\cmd.exe",
      env,
    });
    expect(npmInvocation).toMatchObject({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", expect.any(String)],
      shell: false,
      detached: false,
      windowsVerbatimArguments: true,
    });
    expect(commandLine(npmInvocation)).toBe(`${join(bin, "npm.cmd").toLowerCase()} run dev`);

    const pnpmInvocation = prepareCommandInvocation("pnpm", ["install", "--ignore-scripts"], {
      platform: "win32",
      comspec: "C:\\Windows\\System32\\cmd.exe",
      env,
    });
    expect(pnpmInvocation).toMatchObject({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", expect.any(String)],
      shell: false,
      detached: false,
      windowsVerbatimArguments: true,
    });
    expect(commandLine(pnpmInvocation)).toBe(
      `${join(bin, "pnpm.cmd").toLowerCase()} install --ignore-scripts`
    );
  });

  it("runs bun directly from its resolved PATH .exe without cmd.exe", () => {
    const bin = tempDir();
    writeFileSync(join(bin, "bun.exe"), "");
    const env = { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

    const bunInvocation = prepareCommandInvocation("bun", ["install", "--ignore-scripts"], {
      platform: "win32",
      comspec: "C:\\Windows\\System32\\cmd.exe",
      env,
    });
    expect(bunInvocation.command.toLowerCase()).toBe(join(bin, "bun.exe").toLowerCase());
    expect(bunInvocation).toMatchObject({
      args: ["install", "--ignore-scripts"],
      shell: false,
      detached: false,
    });
    expect(bunInvocation.windowsVerbatimArguments).toBeUndefined();
  });

  it("fails closed when a known package manager shim is missing from absolute PATH", () => {
    const emptyBin = tempDir();
    const env = { PATH: emptyBin, PATHEXT: ".COM;.EXE;.BAT;.CMD" };

    expect(() =>
      prepareCommandInvocation("pnpm", ["install"], {
        platform: "win32",
        comspec: "C:\\Windows\\System32\\cmd.exe",
        env,
      })
    ).toThrow(/PATH.*pnpm/);
    expect(() =>
      prepareCommandInvocation("npm", ["run", "dev"], {
        platform: "win32",
        comspec: "C:\\Windows\\System32\\cmd.exe",
        env: { PATH: "" },
      })
    ).toThrow(/PATH.*npm/);
  });

  it("ignores relative PATH entries such as '.' for package manager shims", () => {
    mkdirSync(join(process.cwd(), ".tmp"), { recursive: true });
    const local = mkdtempSync(join(process.cwd(), ".tmp", "uim-relshim-"));
    const safeBin = tempDir();
    try {
      writeFileSync(join(local, "pnpm.cmd"), "");
      writeFileSync(join(local, "npm.cmd"), "");
      writeFileSync(join(safeBin, "pnpm.cmd"), "");
      const relativeDir = relative(process.cwd(), local);
      expect(isAbsolute(relativeDir)).toBe(false);

      // 相対 PATH 要素しか無ければ fail-closed（例外送出）
      expect(() =>
        prepareCommandInvocation("npm", ["run", "dev"], {
          platform: "win32",
          comspec: "C:\\Windows\\System32\\cmd.exe",
          env: { PATH: `.;${relativeDir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        })
      ).toThrow(/PATH.*npm/);

      // 相対 PATH 要素の後ろに絶対 PATH があればそちらを使う
      const resolved = prepareCommandInvocation("pnpm", ["run", "dev"], {
        platform: "win32",
        comspec: "C:\\Windows\\System32\\cmd.exe",
        env: { PATH: `.;${relativeDir};${safeBin}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      });
      expect(resolved).toMatchObject({
        command: "C:\\Windows\\System32\\cmd.exe",
        windowsVerbatimArguments: true,
      });
      expect(resolved.args.at(-1)!.replace(/"/g, "").toLowerCase()).toBe(
        `${join(safeBin, "pnpm.cmd").toLowerCase()} run dev`
      );
    } finally {
      rmSync(local, { recursive: true, force: true });
    }
  });

  it("preserves explicit .cmd/.bat commands such as mvnw.cmd and gradlew.bat even with empty PATH", () => {
    expect(
      prepareCommandInvocation("mvnw.cmd", ["spring-boot:run"], {
        platform: "win32",
        comspec: "C:\\Windows\\System32\\cmd.exe",
        env: { PATH: "" },
      })
    ).toMatchObject({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"mvnw.cmd spring-boot:run"'],
      shell: false,
      detached: false,
      windowsVerbatimArguments: true,
    });

    expect(
      prepareCommandInvocation("gradlew.bat", ["bootRun"], {
        platform: "win32",
        comspec: "C:\\Windows\\System32\\cmd.exe",
        env: { PATH: "" },
      })
    ).toMatchObject({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"gradlew.bat bootRun"'],
      shell: false,
      detached: false,
      windowsVerbatimArguments: true,
    });

    expect(
      prepareCommandInvocation(".\\scripts\\build.cmd", ["--watch"], {
        platform: "win32",
        comspec: "C:\\Windows\\System32\\cmd.exe",
        env: { PATH: "" },
      })
    ).toMatchObject({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '".\\scripts\\build.cmd --watch"'],
      shell: false,
      detached: false,
      windowsVerbatimArguments: true,
    });
  });
});

describe("prepareCommandInvocation", () => {
  it("keeps Windows npm dev output attached", () => {
    const bin = tempDir();
    writeFileSync(join(bin, "npm.cmd"), "");
    expect(prepareCommandInvocation("npm", ["run", "dev"], {
      platform: "win32",
      detached: true,
      env: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    })).toMatchObject({ shell: false, detached: false });
  });

  it("keeps Windows npm JSON output attached", () => {
    const bin = tempDir();
    writeFileSync(join(bin, "npm.cmd"), "");
    expect(prepareCommandInvocation("npm", ["ls", "--depth=0", "--json"], {
      platform: "win32",
      detached: true,
      env: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    })).toMatchObject({ shell: false, detached: false });
  });

  it("passes a verbatim cmd command line with a spaced shim path", () => {
    expect(
      prepareCommandInvocation("C:\\Program Files\\nodejs\\npx.cmd", ["vite", "--port", "5180"], {
        platform: "win32",
        comspec: "C:\\Windows\\System32\\cmd.exe",
      })
    ).toMatchObject({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\npx.cmd" vite --port 5180"'],
      shell: false,
      windowsVerbatimArguments: true,
    });
  });

  it("keeps the detached process group on Linux", () => {
    expect(prepareCommandInvocation("npm", ["run", "dev"], {
      platform: "linux",
      detached: true,
    })).toMatchObject({ command: "npm", args: ["run", "dev"], shell: false, detached: true });
  });

  it("keeps native commands direct", () => {
    expect(
      prepareCommandInvocation("python", ["manage.py"], { platform: "win32", env: { PATH: "" } })
    ).toEqual({ command: "python", args: ["manage.py"], shell: false, detached: false });
  });
});

describe("hasInstalledDependencies", () => {
  it("recognizes Yarn Plug'n'Play installs", () => {
    const root = tempDir();
    writeFileSync(join(root, ".pnp.cjs"), "module.exports = {};");
    expect(hasInstalledDependencies(root, "yarn")).toBe(true);
    expect(hasInstalledDependencies(root, "npm")).toBe(false);
  });
});
