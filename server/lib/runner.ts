import { once } from "node:events";
import { sliceUtf8Bytes } from "./utf8.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants, readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { buildChildEnv } from "./child-env.ts";
import { recordChild, removeChildRecord } from "./orphans.ts";
import {
  detectPackageManager,
  packageBinaryPlan,
  packageScriptPlan,
  prepareCommandInvocation,
  type PackageManagerName,
} from "./package-manager.ts";
import { isInsideRoot, isProtectedPath } from "./path-policy.ts";
import { probeExists, probeReaddir, probeReadText, withProbeBoundary } from "./project-probe.ts";
import type { TargetPlatform } from "./types.ts";

export interface RunnerPlan {
  framework: string;
  command: string;
  args: string[];
  /** ポートをコマンド側で固定できるか (false の場合は stdout から検出) */
  knownPort: boolean;
  env?: Record<string, string>;
  shell?: boolean;
  /** 対象アプリのプラットフォーム種別 (未指定時は "web") */
  platform?: TargetPlatform;
  /** プレビュー制約・ヒント */
  previewNote?: string;
}

/**
 * 検出に必要な事実情報。ファイルシステム非依存の純粋なデータ。
 * detectRunnerFromFacts への入力。
 */
export interface ProjectFacts {
  hasPackageJson: boolean;
  packageManager?: PackageManagerName;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
  devScript: string;
  startScript: string;
  pkgName?: string;
  hasGemfile: boolean;
  hasRailsBin: boolean;
  hasManagePy: boolean;
  djangoPython?: string;
  pythonBin?: string;
  fastApiTarget?: string;
  flaskTarget?: string;
  hasGoMod: boolean;
  hasGoMain: boolean;
  hasComposerJson: boolean;
  hasArtisan: boolean;
  hasPublicIndexPhp: boolean;
  hasIndexPhp: boolean;
  hasPublicDir: boolean;
  hasIndexHtml: boolean;
  hasSvelteConfig: boolean;
  hasAstroConfig: boolean;
  hasNuxtConfig: boolean;
  hasVueConfig: boolean;
  hasRemixConfig: boolean;
  hasReactRouterConfig?: boolean;
  hasSpringBootMaven?: boolean;
  hasMavenWrapper?: boolean;
  hasSpringBootGradle?: boolean;
  hasGradleWrapper?: boolean;
  aspNetProject?: string;
  hasPhoenix?: boolean;
  hasTrunk?: boolean;
  hasRustWeb?: boolean;
  hasDenoConfig?: boolean;
  hasFresh?: boolean;
  denoTask?: "dev" | "start";
  denoTaskCommand?: string;
  hasHugo?: boolean;
  hasJekyll?: boolean;
  hasSymfony?: boolean;
  hasQuarkusMaven?: boolean;
  hasQuarkusGradle?: boolean;
  hasSinatra?: boolean;
  hasRackup?: boolean;
  rackServer?: "rackup" | "puma";
  hasTauriConfig?: boolean;
  hasElectronDep?: boolean;
  hasCapacitorConfig?: boolean;
  hasIonicConfig?: boolean;
  hasExpoDep?: boolean;
  hasFlutterWeb?: boolean;
}

const STATIC_SERVER_PATH = fileURLToPath(
  new URL("../static-server.mjs", import.meta.url)
);

/**
 * プロジェクトの起動方法を純粋関数として検出する。
 * ファイルシステムアクセスを行わないため scripts/runner-selftest.mjs で単体テスト可能。
 * 強いアプリサーバ指標 → Node依存/dev script → 汎用ファイル指標の順で判定。
 */
export function detectRunnerFromFacts(
  facts: ProjectFacts,
  port: number
): RunnerPlan {
  // Rails/Laravel/Django等はフロントエンド用package.jsonも持つため、
  // アプリサーバの強い指標をNodeのアセットサーバより優先する。
  if (facts.hasGemfile && facts.hasRailsBin) {
    return {
      framework: "Rails",
      command: "ruby",
      args: ["bin/rails", "server", "-p", String(port)],
      knownPort: true,
    };
  }
  if (facts.hasManagePy) {
    return {
      framework: "Django",
      command: facts.pythonBin ?? facts.djangoPython ?? "python",
      args: ["manage.py", "runserver", String(port)],
      knownPort: true,
    };
  }
  if (facts.fastApiTarget) {
    return {
      framework: "FastAPI",
      command: facts.pythonBin ?? facts.djangoPython ?? "python",
      args: [
        "-m",
        "uvicorn",
        facts.fastApiTarget,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      knownPort: true,
    };
  }
  if (facts.flaskTarget) {
    return {
      framework: "Flask",
      command: facts.pythonBin ?? facts.djangoPython ?? "python",
      args: [
        "-m",
        "flask",
        "run",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      knownPort: true,
      env: { FLASK_APP: facts.flaskTarget },
    };
  }
  if (facts.hasArtisan) {
    return {
      framework: "Laravel",
      command: "php",
      args: ["artisan", "serve", "--port", String(port)],
      knownPort: true,
    };
  }
  if (facts.hasSymfony) {
    return {
      framework: "Symfony",
      command: "php",
      args: ["-S", `127.0.0.1:${port}`, "-t", "public"],
      knownPort: true,
    };
  }
  if (facts.hasSpringBootMaven) {
    return {
      framework: "Spring Boot (Maven)",
      command: facts.hasMavenWrapper
        ? process.platform === "win32"
          ? "mvnw.cmd"
          : "./mvnw"
        : "mvn",
      args: [
        "spring-boot:run",
        `-Dspring-boot.run.arguments=--server.port=${port}`,
      ],
      knownPort: true,
    };
  }
  if (facts.hasQuarkusMaven) {
    return {
      framework: "Quarkus (Maven)",
      command: facts.hasMavenWrapper
        ? process.platform === "win32"
          ? "mvnw.cmd"
          : "./mvnw"
        : "mvn",
      args: [
        "quarkus:dev",
        `-Dquarkus.http.port=${port}`,
        "-Dquarkus.http.host=127.0.0.1",
        "-Dquarkus.console.enabled=false",
      ],
      knownPort: true,
    };
  }
  if (facts.hasSpringBootGradle) {
    return {
      framework: "Spring Boot (Gradle)",
      command: facts.hasGradleWrapper
        ? process.platform === "win32"
          ? "gradlew.bat"
          : "./gradlew"
        : "gradle",
      args: ["bootRun", `--args=--server.port=${port}`],
      knownPort: true,
    };
  }
  if (facts.hasQuarkusGradle) {
    return {
      framework: "Quarkus (Gradle)",
      command: facts.hasGradleWrapper
        ? process.platform === "win32"
          ? "gradlew.bat"
          : "./gradlew"
        : "gradle",
      args: [
        "quarkusDev",
        `-Dquarkus.http.port=${port}`,
        "-Dquarkus.http.host=127.0.0.1",
        "-Dquarkus.console.enabled=false",
      ],
      knownPort: true,
    };
  }
  if (facts.aspNetProject) {
    return {
      framework: "ASP.NET Core",
      command: "dotnet",
      args: ["run", "--project", facts.aspNetProject],
      knownPort: true,
      env: { ASPNETCORE_URLS: `http://127.0.0.1:${port}` },
    };
  }
  if (facts.hasPhoenix) {
    return {
      framework: "Phoenix",
      command: "mix",
      args: ["phx.server"],
      knownPort: true,
      env: { PORT: String(port), MIX_ENV: "dev" },
    };
  }
  if (facts.hasSinatra || facts.hasRackup) {
    const usePuma = facts.rackServer === "puma";
    return {
      framework: facts.hasSinatra ? "Sinatra" : "Rack",
      command: "bundle",
      args: usePuma
        ? ["exec", "puma", "-b", `tcp://127.0.0.1:${port}`]
        : ["exec", "rackup", "-o", "127.0.0.1", "-p", String(port)],
      knownPort: true,
    };
  }
  if (facts.hasTrunk) {
    return {
      framework: "Trunk",
      command: "trunk",
      args: ["serve", "--address", "127.0.0.1", "--port", String(port)],
      knownPort: true,
    };
  }
  if (facts.hasRustWeb) {
    return {
      framework: "Rust",
      command: "cargo",
      args: ["run"],
      knownPort: false,
      env: {
        PORT: String(port),
        ROCKET_PORT: String(port),
        ROCKET_ADDRESS: "127.0.0.1",
      },
    };
  }
  if (facts.hasGoMod && facts.hasGoMain) {
    return {
      framework: "Go",
      command: "go",
      args: ["run", "."],
      knownPort: false,
      env: { PORT: String(port) },
    };
  }
  if (facts.hasPublicIndexPhp || facts.hasIndexPhp) {
    const docroot = facts.hasPublicDir ? "public" : ".";
    return {
      framework: "PHP",
      command: "php",
      args: ["-S", `127.0.0.1:${port}`, "-t", docroot],
      knownPort: true,
    };
  }
  const denoPlan = (framework: "Fresh" | "Deno"): RunnerPlan => {
    const task = facts.denoTask!;
    const tokens = (facts.denoTaskCommand ?? "").trim().split(/\s+/);
    const hasPortFlag = tokens.some(
      (t) => t === "--port" || t.startsWith("--port=") || t === "-p" || t.startsWith("-p=")
    );
    const isDenoServeWithoutPort =
      tokens[0] === "deno" && tokens[1] === "serve" && !hasPortFlag;
    return {
      framework,
      command: "deno",
      args: isDenoServeWithoutPort
        ? ["task", task, "--port", String(port)]
        : ["task", task],
      knownPort: isDenoServeWithoutPort,
      env: { PORT: String(port) },
    };
  };
  if (facts.hasFresh && facts.denoTask) {
    return denoPlan("Fresh");
  }
  if (facts.hasFlutterWeb) {
    return {
      framework: "Flutter (Web)",
      command: "flutter",
      args: [
        "run",
        "-d",
        "web-server",
        "--web-hostname",
        "127.0.0.1",
        "--web-port",
        String(port),
      ],
      knownPort: true,
      platform: "mobile",
      previewNote:
        "Flutter Web の CanvasKit 描画では DOM 要素選択が制限されます。HTML レンダラまたは候補検索をご利用ください。",
    };
  }

  if (facts.hasPackageJson) {
    const deps: Record<string, string> = {
      ...facts.dependencies,
      ...facts.devDependencies,
    };
    const devScript = facts.devScript || facts.startScript || "";
    const packageManager = facts.packageManager ?? "npm";

    const binaryPlan = (binary: string, args: string[]) =>
      packageBinaryPlan(packageManager, binary, args);
    const scriptPlan = (framework: string): RunnerPlan => ({
      framework,
      ...packageScriptPlan(
        packageManager,
        facts.devScript ? "dev" : "start"
      ),
      knownPort: false,
      env: { PORT: String(port) },
    });

    if (facts.hasExpoDep || deps.expo) {
      return {
        framework: "Expo (Web)",
        ...binaryPlan("expo", ["start", "--web", "--port", String(port)]),
        knownPort: true,
        platform: "mobile",
      };
    }

    const annotateHybrid = (base: RunnerPlan): RunnerPlan => {
      if (facts.hasTauriConfig || deps["@tauri-apps/api"] || deps["@tauri-apps/cli"]) {
        return {
          ...base,
          framework: "Tauri (Web UI)",
          platform: "desktop",
          previewNote:
            "Tauri のフロントエンド UI を Web プレビューしています。Rust コマンド (invoke) はブラウザ上では動作しない場合があります。",
        };
      }
      if (facts.hasElectronDep || deps.electron || deps["electron-vite"]) {
        return {
          ...base,
          framework: "Electron (Renderer)",
          platform: "desktop",
          previewNote:
            "Electron のレンダラー UI を Web プレビューしています。Main プロセス専用 API はブラウザ上では動作しない場合があります。",
        };
      }
      if (facts.hasCapacitorConfig || deps["@capacitor/core"] || deps["@capacitor/cli"]) {
        return {
          ...base,
          framework: "Capacitor",
          platform: "mobile",
          previewNote:
            "Capacitor の Web UI をモバイルプレビューしています。ネイティブプラグインはブラウザ上では制限される場合があります。",
        };
      }
      if (
        facts.hasIonicConfig ||
        deps["@ionic/core"] ||
        deps["@ionic/react"] ||
        deps["@ionic/vue"] ||
        deps["@ionic/angular"]
      ) {
        return {
          ...base,
          framework: "Ionic",
          platform: "mobile",
        };
      }
      return base;
    };

    const detectNodeWebPlan = (): RunnerPlan | null => {
    // --- Node.js 系 FW (依存パッケージを最優先) ---
    if (
      deps.next ||
      /(?<![\w-])next(?![\w-])(?:\s+dev)?/.test(devScript)
    ) {
      return {
        framework: "Next.js",
        ...binaryPlan("next", ["dev", "-p", String(port)]),
        knownPort: true,
      };
    }
    if (
      deps.nuxt ||
      facts.hasNuxtConfig ||
      /(?<![\w-])nuxt(?![\w-])/.test(devScript)
    ) {
      return {
        framework: "Nuxt",
        ...binaryPlan("nuxt", ["dev", "--port", String(port)]),
        knownPort: true,
      };
    }
    if (deps["@react-router/dev"] || facts.hasReactRouterConfig) {
      if (devScript) return scriptPlan("React Router");
      return {
        framework: "React Router",
        ...binaryPlan("react-router", ["dev", "--port", String(port)]),
        knownPort: true,
      };
    }
    if (deps["@remix-run/dev"] || deps.remix || facts.hasRemixConfig) {
      if (devScript) return scriptPlan("Remix");
      return {
        framework: "Remix",
        ...binaryPlan("remix", ["vite:dev", "--port", String(port)]),
        knownPort: true,
      };
    }
    if (deps["@sveltejs/kit"] || facts.hasSvelteConfig) {
      // SvelteKit は vite ベース、--port で固定可能
      return {
        framework: "SvelteKit",
        ...binaryPlan("vite", [
          "dev",
          "--port",
          String(port),
          "--strictPort",
        ]),
        knownPort: true,
      };
    }
    if (deps.astro || facts.hasAstroConfig) {
      return {
        framework: "Astro",
        ...binaryPlan("astro", ["dev", "--port", String(port)]),
        knownPort: true,
      };
    }
    if (deps["@solidjs/start"]) {
      return {
        framework: "SolidStart",
        ...binaryPlan("vinxi", ["dev", "--port", String(port)]),
        knownPort: true,
      };
    }
    if (deps["@builder.io/qwik-city"]) {
      if (devScript) return scriptPlan("Qwik");
      return {
        framework: "Qwik",
        ...binaryPlan("vite", ["--mode", "ssr", "--port", String(port), "--strictPort"]),
        knownPort: true,
      };
    }
    if (deps["@builder.io/qwik"] && deps.vite) {
      return {
        framework: "Qwik",
        ...binaryPlan("vite", ["--port", String(port), "--strictPort"]),
        knownPort: true,
      };
    }
    if (deps["@docusaurus/core"]) {
      return {
        framework: "Docusaurus",
        ...binaryPlan("docusaurus", ["start", "--port", String(port), "--no-open"]),
        knownPort: true,
      };
    }
    if (deps["@11ty/eleventy"]) {
      if (devScript) return scriptPlan("Eleventy");
      return {
        framework: "Eleventy",
        ...binaryPlan("eleventy", ["--serve", `--port=${port}`]),
        knownPort: true,
      };
    }
    if (deps.gatsby) {
      return {
        framework: "Gatsby",
        ...binaryPlan("gatsby", ["develop", "-p", String(port), "-H", "127.0.0.1"]),
        knownPort: true,
      };
    }
    if (deps.vite || /(?<![\w-])vite(?![\w-])/.test(devScript)) {
      return {
        framework: "Vite",
        ...binaryPlan("vite", ["--port", String(port), "--strictPort"]),
        knownPort: true,
      };
    }
    if (deps["@angular/cli"]) {
      return {
        framework: "Angular",
        ...binaryPlan("ng", ["serve", "--port", String(port)]),
        knownPort: true,
      };
    }
    if (deps["@vue/cli-service"] || facts.hasVueConfig) {
      return {
        framework: "Vue CLI",
        ...binaryPlan("vue-cli-service", ["serve", "--port", String(port)]),
        knownPort: true,
      };
    }
    if (deps["react-scripts"]) {
      return {
        framework: "Create React App",
        ...binaryPlan("react-scripts", ["start"]),
        knownPort: true,
        env: { PORT: String(port), BROWSER: "none" },
      };
    }
    if (devScript) {
      // 汎用: プロジェクトの dev/start スクリプト。ポートは stdout から検出。
      return scriptPlan(
        facts.pkgName ? `node (${facts.pkgName})` : "node"
      );
    }
    return null;
    };

    const nodePlan = detectNodeWebPlan();
    if (nodePlan) return annotateHybrid(nodePlan);
  }

  // package.json に起動可能な Node FW/script が無い場合も Deno task へフォールバックする。
  if (facts.hasDenoConfig && facts.denoTask) {
    return denoPlan("Deno");
  }
  if (facts.hasHugo) {
    return {
      framework: "Hugo",
      command: "hugo",
      args: [
        "server",
        "--bind",
        "127.0.0.1",
        "--port",
        String(port),
        "--baseURL",
        `http://127.0.0.1:${port}/`,
        "--appendPort=false",
      ],
      knownPort: true,
    };
  }
  if (facts.hasJekyll) {
    return {
      framework: "Jekyll",
      command: "bundle",
      args: [
        "exec",
        "jekyll",
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--baseurl",
        "",
      ],
      knownPort: true,
    };
  }

  // 静的サイト (index.html → 同梱 read-only server)
  if (facts.hasIndexHtml) {
    return {
      framework: "Static",
      command: process.execPath,
      args: [STATIC_SERVER_PATH, "--port", String(port)],
      knownPort: true,
    };
  }

  throw new Error(
    "起動方法を自動検出できませんでした。open 時に runCommand を指定してください。"
  );
}

function readPkg(root: string): any | null {
  const raw = probeReadText(join(root, "package.json"));
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 文字列リテラル内の // や /* を壊さずに JSONC のコメントと末尾カンマを除去する。 */
function stripJsonc(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") out += "\n";
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseDenoTaskSpec(value: unknown): { defined: boolean; command?: string } {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? { defined: true, command: trimmed } : { defined: false };
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const command =
      typeof obj.command === "string" && obj.command.trim().length > 0
        ? obj.command.trim()
        : undefined;
    const hasDeps =
      Array.isArray(obj.dependencies) &&
      obj.dependencies.some((d) => typeof d === "string" && d.trim().length > 0);
    if (command || hasDeps) return { defined: true, command };
  }
  return { defined: false };
}

function readDenoConfig(root: string): {
  hasDenoConfig: boolean;
  hasFresh: boolean;
  denoTask?: "dev" | "start";
  denoTaskCommand?: string;
} {
  let raw = "";
  for (const name of ["deno.json", "deno.jsonc"]) {
    const content = readProjectText(root, name);
    if (content) {
      raw = content;
      break;
    }
  }
  if (!raw) return { hasDenoConfig: false, hasFresh: false };

  let parsed: any = null;
  try {
    parsed = JSON.parse(stripJsonc(raw));
  } catch {
    return { hasDenoConfig: true, hasFresh: false };
  }
  const tasks =
    parsed && typeof parsed.tasks === "object" && parsed.tasks !== null
      ? (parsed.tasks as Record<string, unknown>)
      : {};
  const devSpec = parseDenoTaskSpec(tasks.dev);
  const startSpec = parseDenoTaskSpec(tasks.start);
  const denoTask: "dev" | "start" | undefined = devSpec.defined
    ? "dev"
    : startSpec.defined
      ? "start"
      : undefined;
  const denoTaskCommand = devSpec.defined ? devSpec.command : startSpec.command;

  const imports =
    parsed && typeof parsed.imports === "object" && parsed.imports !== null
      ? (parsed.imports as Record<string, unknown>)
      : {};
  const hasFreshImport = Object.entries(imports).some(
    ([k, v]) =>
      k === "$fresh/" ||
      k === "fresh" ||
      (typeof v === "string" && /(?:deno\.land\/x\/fresh\b|jsr:@fresh\/)/i.test(v))
  );
  const hasFresh =
    hasFreshImport ||
    hasAnyConfig(root, ["fresh.config.ts", "fresh.config.js", "fresh.config.mjs"]);

  return { hasDenoConfig: true, hasFresh, denoTask, denoTaskCommand };
}

function hasAnyConfig(root: string, names: string[]): boolean {
  return names.some((n) => probeExists(join(root, n)));
}

function readProjectText(root: string, name: string): string {
  return probeReadText(join(root, name)) ?? "";
}

function findAspNetProject(root: string): string | undefined {
  const names = probeReaddir(root)
    .filter((name) => name.toLowerCase().endsWith(".csproj"))
    .sort();
  const webProjects = names.filter((name) =>
    /Microsoft\.NET\.Sdk\.(?:Web|BlazorWebAssembly)/i.test(
      readProjectText(root, name)
    )
  );
  return webProjects.length === 1 ? webProjects[0] : undefined;
}

function hasGoEntrypoint(root: string): boolean {
  const names = probeReaddir(root).filter(
    (name) => name.endsWith(".go") && !name.endsWith("_test.go")
  );
  const source = names.map((name) => readProjectText(root, name)).join("\n");
  return /^\s*package\s+main\b/m.test(source) && /\bfunc\s+main\s*\(/m.test(source);
}

function findProjectPython(root: string): string | undefined {
  const interpreter = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  for (const directory of [".venv", "venv"]) {
    const path = resolve(root, directory, ...interpreter);
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // 実行できる Python が見つかるまで次の候補を調べる。
    }
  }
  // venv が無い POSIX 環境では `python` が無く `python3` だけのディストリビューション(Ubuntu 等)が多い。
  if (process.platform !== "win32" && !isOnPath("python", root) && isOnPath("python3", root)) {
    return "python3";
  }
}

/** POSIX の PATH 探索。空要素と相対要素は spawn の cwd(プロジェクト root)基準で解決する。 */
function isOnPath(command: string, cwd: string): boolean {
  // PATH 未定義時は spawn(execvp)と同じく既定の探索パスを使う。空文字列は「cwd のみ」を意味する。
  for (const directory of (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
    try {
      const path = resolve(cwd, directory || ".", command);
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      // 次の PATH 要素へ
    }
  }
  return false;
}

function hasAppliedQuarkusGradlePlugin(gradleText: string): boolean {
  for (const rawLine of gradleText.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    if (/apply\s*(?:\(\s*plugin\s*=|\s+plugin\s*:)\s*["']io\.quarkus["']/.test(line)) {
      return true;
    }
    if (/id\s*(?:\(\s*["']io\.quarkus["']\s*\)|\s+["']io\.quarkus["'])/.test(line)) {
      if (!/\bapply\s*(?:\(\s*false\s*\)|\s+false\b)/.test(line)) {
        return true;
      }
    }
  }
  return false;
}

function hasComposerRequire(root: string, pkgName: string): boolean {
  const raw = readProjectText(root, "composer.json");
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed?.require && typeof parsed.require[pkgName] === "string");
  } catch {
    return false;
  }
}

const RUST_WEB_CRATES = new Set([
  "axum",
  "actix-web",
  "rocket",
  "warp",
  "poem",
  "tide",
  "salvo",
  "rouille",
  "tiny_http",
  "ntex",
  "viz",
]);

function hasRustWebDependency(cargoToml: string): boolean {
  let inDeps = false;
  let inSubCrate = false;
  for (const rawLine of cargoToml.split(/\r?\n/)) {
    const trimmed = rawLine.replace(/#.*$/, "").trim();
    if (!trimmed) continue;
    const header = trimmed.match(/^\[([^\]]+)\]$/);
    if (header) {
      const section = header[1].trim().toLowerCase();
      // [dependencies.axum] または [target.'...'.dependencies.axum] 形式
      const subCrate = section.match(/^(?:target\.[^.]+\.)?dependencies\.["']?([a-z0-9_-]+)["']?$/);
      if (subCrate) {
        if (RUST_WEB_CRATES.has(subCrate[1])) return true;
        inDeps = false;
        inSubCrate = true;
        continue;
      }
      inSubCrate = false;
      inDeps =
        section === "dependencies" ||
        /^target\.[^.]+\.dependencies$/.test(section);
      continue;
    }
    if (inSubCrate) {
      const pkg = trimmed.match(/^package\s*=\s*["']([A-Za-z0-9_-]+)["']/);
      if (pkg && RUST_WEB_CRATES.has(pkg[1].toLowerCase())) return true;
      continue;
    }
    if (!inDeps) continue;
    const dep = trimmed.match(/^["']?([A-Za-z0-9_-]+)["']?\s*=/);
    if (dep && RUST_WEB_CRATES.has(dep[1].toLowerCase())) {
      return true;
    }
    const aliased = trimmed.match(/\bpackage\s*=\s*["']([A-Za-z0-9_-]+)["']/);
    if (aliased && RUST_WEB_CRATES.has(aliased[1].toLowerCase())) {
      return true;
    }
  }
  return false;
}

function hasUnambiguousRustBin(root: string, cargoToml: string): boolean {
  if (!probeExists(join(root, "src/main.rs"))) return false;
  // default-run が明示されていれば cargo run のターゲットは一意
  if (/^\s*default-run\s*=\s*["'][^"']+["']/m.test(cargoToml)) return true;
  // [[bin]] 宣言や src/bin/*.rs があると cargo run が曖昧で失敗するため除外
  if (/^\s*\[\[bin\]\]/m.test(cargoToml)) return false;
  return !probeReaddir(join(root, "src/bin")).some((n) => n.endsWith(".rs"));
}

const PYTHON_DEP_PATTERNS = {
  fastapi: {
    req: /^\s*fastapi(?:\[[^\]]*\])?(?:\s*(?:[<>=!~;@]|$))/i,
    arrayItem: /["']\s*fastapi(?:\[[^\]]*\])?\s*(?:[<>=!~;,]|["'])/i,
    tableKey: /^\s*fastapi\s*=/i,
  },
  fastapiWithUvicorn: {
    req: /^\s*fastapi\[[^\]]*\b(?:standard|all)\b[^\]]*\](?:\s*(?:[<>=!~;@]|$))/i,
    arrayItem: /["']\s*fastapi\[[^\]]*\b(?:standard|all)\b[^\]]*\]\s*(?:[<>=!~;,]|["'])/i,
    tableKey: /^\s*fastapi\s*=\s*\{[^}]*\b(?:standard|all)\b/i,
  },
  uvicorn: {
    req: /^\s*uvicorn(?:\[[^\]]*\])?(?:\s*(?:[<>=!~;@]|$))/i,
    arrayItem: /["']\s*uvicorn(?:\[[^\]]*\])?\s*(?:[<>=!~;,]|["'])/i,
    tableKey: /^\s*uvicorn\s*=/i,
  },
  flask: {
    req: /^\s*flask(?:\[[^\]]*\])?(?:\s*(?:[<>=!~;@]|$))/i,
    arrayItem: /["']\s*flask(?:\[[^\]]*\])?\s*(?:[<>=!~;,]|["'])/i,
    tableKey: /^\s*flask\s*=/i,
  },
} as const;

/** pyproject.toml から依存宣言ブロック(配列と table key)だけを抽出する。 */
function extractPyprojectDependencyLines(text: string): {
  arrayText: string;
  tableLines: string[];
} {
  let section = "";
  let inDepArray = false;
  let bracketDepth = 0;
  const arrayChunks: string[] = [];
  const tableLines: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (!inDepArray) {
      const header = trimmed.match(/^\[([^\]]+)\]$/);
      if (header) {
        section = header[1].trim().toLowerCase();
        continue;
      }
    }

    if (inDepArray) {
      arrayChunks.push(line);
      for (const ch of line) {
        if (ch === "[") bracketDepth++;
        else if (ch === "]") bracketDepth--;
      }
      if (bracketDepth <= 0) {
        inDepArray = false;
        bracketDepth = 0;
      }
      continue;
    }

    const isPoetryDeps = section === "tool.poetry.dependencies";
    if (isPoetryDeps) {
      tableLines.push(trimmed);
      continue;
    }

    const isPepDepArray =
      section === "project" && /^dependencies\s*=\s*\[/.test(trimmed);
    if (isPepDepArray) {
      arrayChunks.push(line);
      bracketDepth = 0;
      for (const ch of line) {
        if (ch === "[") bracketDepth++;
        else if (ch === "]") bracketDepth--;
      }
      if (bracketDepth > 0) inDepArray = true;
    }
  }

  return { arrayText: arrayChunks.join("\n"), tableLines };
}

function hasPythonDependency(
  root: string,
  pkg: keyof typeof PYTHON_DEP_PATTERNS
): boolean {
  const { req, arrayItem, tableKey } = PYTHON_DEP_PATTERNS[pkg];
  const reqText = readProjectText(root, "requirements.txt");
  if (reqText) {
    for (const rawLine of reqText.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (line && req.test(line)) return true;
    }
  }
  const pyprojectText = readProjectText(root, "pyproject.toml");
  if (pyprojectText) {
    const { arrayText, tableLines } = extractPyprojectDependencyLines(pyprojectText);
    if (arrayItem.test(arrayText)) return true;
    if (tableLines.some((line) => tableKey.test(line))) return true;
  }
  return false;
}

/** Python の三重クォート文字列(docstring 等)を除去し、行構造を維持してスキャン誤爆を防ぐ。 */
function stripPythonTripleQuotedStrings(source: string): string {
  return source.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, (match) =>
    match.replace(/[^\n]/g, " ")
  );
}

function isZeroArgCallableParams(rawParams: string): boolean {
  const params = rawParams.trim();
  if (!params) return true;
  // 括弧のネストを考慮してトップレベルのカンマで分割
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of params) {
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts.every(
    (p) =>
      p === "/" ||
      p === "*" ||
      p.startsWith("*") ||
      p.includes("=")
  );
}

/** `def create_app(...)` の括弧バランスを考慮した完全な仮引数リストを抽出する。 */
function extractBalancedParenContent(source: string, openParenIndex: number): string | null {
  let depth = 0;
  let inComment = false;
  for (let i = openParenIndex; i < source.length; i++) {
    const ch = source[i];
    if (inComment) {
      if (ch === "\n") inComment = false;
      continue;
    }
    if (ch === "#") {
      inComment = true;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return source.slice(openParenIndex + 1, i);
    }
  }
  return null;
}

function isShadowedNamespacePackage(root: string, module: string): boolean {
  const dot = module.indexOf(".");
  if (dot === -1) return false;
  const topPkg = module.slice(0, dot);
  return (
    probeExists(join(root, `${topPkg}.py`)) &&
    !probeExists(join(root, topPkg, "__init__.py"))
  );
}

function findFastApiTarget(root: string): string | undefined {
  const candidates: Array<{ file: string; module: string }> = [
    { file: "main.py", module: "main" },
    { file: "app.py", module: "app" },
    { file: "app/main.py", module: "app.main" },
    { file: "src/main.py", module: "src.main" },
  ];
  const matches: string[] = [];
  for (const { file, module } of candidates) {
    if (isShadowedNamespacePackage(root, module)) continue;
    const raw = readProjectText(root, file);
    if (!raw) continue;
    const content = stripPythonTripleQuotedStrings(raw);
    for (const m of content.matchAll(
      /^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=\s*(?:fastapi\.)?FastAPI\s*\(/gm
    )) {
      matches.push(`${module}:${m[1]}`);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function findFlaskTarget(root: string): string | undefined {
  const candidates: Array<{ file: string; module: string }> = [
    { file: "app.py", module: "app" },
    { file: "wsgi.py", module: "wsgi" },
    { file: "main.py", module: "main" },
  ];
  const matches: string[] = [];
  for (const { file, module } of candidates) {
    const raw = readProjectText(root, file);
    if (!raw) continue;
    const content = stripPythonTripleQuotedStrings(raw);
    for (const m of content.matchAll(
      /^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=\s*(?:flask\.)?Flask\s*\(/gm
    )) {
      matches.push(`${module}:${m[1]}`);
    }
    const hasFlaskEvidence = /\b(?:flask\.)?Flask\s*\(/.test(content);
    if (hasFlaskEvidence) {
      for (const m of content.matchAll(/^def\s+create_app\s*\(/gm)) {
        const openIdx = (m.index ?? 0) + m[0].length - 1;
        const rawParams = extractBalancedParenContent(content, openIdx);
        if (rawParams !== null && isZeroArgCallableParams(rawParams)) {
          matches.push(`${module}:create_app`);
        }
      }
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/** ファイルシステムから ProjectFacts を構築する。 */
export function readFacts(root: string): ProjectFacts {
  const pkg = readPkg(root);
  const deps: Record<string, string> = pkg?.dependencies ?? {};
  const devDeps: Record<string, string> = pkg?.devDependencies ?? {};
  const scripts: Record<string, string> = pkg?.scripts ?? {};
  const pom = readProjectText(root, "pom.xml");
  const gradle = [
    readProjectText(root, "build.gradle"),
    readProjectText(root, "build.gradle.kts"),
  ].join("\n");
  const mix = readProjectText(root, "mix.exs");
  const cargoToml = readProjectText(root, "Cargo.toml");
  const deno = readDenoConfig(root);
  const gemfile = readProjectText(root, "Gemfile");
  const hasPublicIndexPhp = probeExists(join(root, "public/index.php"));
  const hasConfigRu = probeExists(join(root, "config.ru"));
  const managePy = readProjectText(root, "manage.py");
  const hasManagePy =
    /DJANGO_SETTINGS_MODULE/.test(managePy) &&
    /execute_from_command_line/.test(managePy);
  const hasFastApiWithUvicorn =
    hasPythonDependency(root, "fastapi") &&
    (hasPythonDependency(root, "uvicorn") ||
      hasPythonDependency(root, "fastapiWithUvicorn"));
  const fastApiTarget =
    !hasManagePy && hasFastApiWithUvicorn
      ? findFastApiTarget(root)
      : undefined;
  const flaskTarget =
    !hasManagePy && !fastApiTarget && hasPythonDependency(root, "flask")
      ? findFlaskTarget(root)
      : undefined;
  const pythonBin =
    hasManagePy || fastApiTarget || flaskTarget
      ? findProjectPython(root)
      : undefined;
  const hasGemRackup = Boolean(gemfile) && /^\s*gem\s+["']rackup["']/m.test(gemfile);
  const hasGemPuma = Boolean(gemfile) && /^\s*gem\s+["']puma["']/m.test(gemfile);
  const rackServer: "rackup" | "puma" | undefined = hasGemRackup
    ? "rackup"
    : hasGemPuma
      ? "puma"
      : undefined;
  return {
    hasPackageJson: pkg != null,
    packageManager: detectPackageManager(root, pkg?.packageManager).name,
    dependencies: deps,
    devDependencies: devDeps,
    scripts,
    devScript: scripts.dev ?? "",
    startScript: scripts.start ?? "",
    pkgName: pkg?.name,
    hasGemfile: probeExists(join(root, "Gemfile")),
    hasRailsBin: probeExists(join(root, "bin/rails")),
    hasManagePy,
    djangoPython: hasManagePy ? pythonBin : undefined,
    pythonBin,
    fastApiTarget,
    flaskTarget,
    hasGoMod: probeExists(join(root, "go.mod")),
    hasGoMain: hasGoEntrypoint(root),
    hasComposerJson: probeExists(join(root, "composer.json")),
    hasArtisan: probeExists(join(root, "artisan")),
    hasPublicIndexPhp,
    hasIndexPhp: probeExists(join(root, "index.php")),
    hasPublicDir: probeExists(join(root, "public")),
    hasIndexHtml: probeExists(join(root, "index.html")),
    hasSvelteConfig: hasAnyConfig(root, [
      "svelte.config.js",
      "svelte.config.mjs",
      "svelte.config.ts",
    ]),
    hasAstroConfig: hasAnyConfig(root, [
      "astro.config.mjs",
      "astro.config.js",
      "astro.config.ts",
    ]),
    hasNuxtConfig: hasAnyConfig(root, [
      "nuxt.config.js",
      "nuxt.config.mjs",
      "nuxt.config.ts",
    ]),
    hasVueConfig: hasAnyConfig(root, ["vue.config.js", "vue.config.mjs"]),
    hasRemixConfig: hasAnyConfig(root, [
      "remix.config.js",
      "remix.config.mjs",
      "remix.config.cjs",
      "remix.config.ts",
    ]),
    hasReactRouterConfig: hasAnyConfig(root, [
      "react-router.config.js",
      "react-router.config.mjs",
      "react-router.config.ts",
    ]),
    hasSpringBootMaven:
      Boolean(pom) && /spring-boot(?:-starter|-maven-plugin)/i.test(pom),
    hasMavenWrapper: hasAnyConfig(root, ["mvnw", "mvnw.cmd"]),
    hasSpringBootGradle:
      Boolean(gradle.trim()) && /org\.springframework\.boot/i.test(gradle),
    hasGradleWrapper: hasAnyConfig(root, ["gradlew", "gradlew.bat"]),
    aspNetProject: findAspNetProject(root),
    hasPhoenix: Boolean(mix) && /:phoenix\b/.test(mix),
    hasTrunk: Boolean(cargoToml) && probeExists(join(root, "Trunk.toml")),
    hasRustWeb:
      Boolean(cargoToml) &&
      hasUnambiguousRustBin(root, cargoToml) &&
      hasRustWebDependency(cargoToml),
    hasDenoConfig: deno.hasDenoConfig,
    hasFresh: deno.hasFresh,
    denoTask: deno.denoTask,
    denoTaskCommand: deno.denoTaskCommand,
    hasHugo:
      hasAnyConfig(root, [
        "hugo.toml",
        "hugo.yaml",
        "hugo.yml",
        "hugo.json",
        "config/_default/hugo.toml",
        "config/_default/hugo.yaml",
        "config/_default/hugo.yml",
        "config/_default/hugo.json",
        "config/_default/config.toml",
        "config/_default/config.yaml",
        "config/_default/config.yml",
      ]) ||
      (hasAnyConfig(root, ["config.toml", "config.yaml", "config.yml"]) &&
        (probeExists(join(root, "archetypes")) ||
          (probeExists(join(root, "layouts")) && probeExists(join(root, "content"))))),
    hasJekyll:
      Boolean(gemfile) &&
      hasAnyConfig(root, ["_config.yml", "_config.yaml"]) &&
      /^\s*gem\s+["'](?:jekyll|github-pages)["']/m.test(gemfile),
    hasSymfony:
      hasPublicIndexPhp &&
      (probeExists(join(root, "symfony.lock")) ||
        hasComposerRequire(root, "symfony/framework-bundle")),
    hasQuarkusMaven:
      Boolean(pom) && /<artifactId>\s*quarkus-maven-plugin\s*<\/artifactId>/i.test(pom),
    hasQuarkusGradle:
      Boolean(gradle.trim()) && hasAppliedQuarkusGradlePlugin(gradle),
    hasSinatra:
      Boolean(gemfile) &&
      hasConfigRu &&
      Boolean(rackServer) &&
      /^\s*gem\s+["']sinatra["']/m.test(gemfile),
    hasRackup:
      Boolean(gemfile) &&
      hasConfigRu &&
      Boolean(rackServer) &&
      /^\s*gem\s+["'](?:rack|rackup)["']/m.test(gemfile),
    rackServer,
    hasTauriConfig: hasAnyConfig(root, [
      "src-tauri/tauri.conf.json",
      "tauri.conf.json",
    ]),
    hasElectronDep: Boolean(
      deps.electron ||
        devDeps.electron ||
        deps["electron-vite"] ||
        devDeps["electron-vite"]
    ),
    hasCapacitorConfig: hasAnyConfig(root, [
      "capacitor.config.ts",
      "capacitor.config.js",
      "capacitor.config.json",
    ]),
    hasIonicConfig: probeExists(join(root, "ionic.config.json")),
    hasExpoDep: Boolean(deps.expo || devDeps.expo),
    hasFlutterWeb: (() => {
      const pubspecPath = join(root, "pubspec.yaml");
      if (!probeExists(join(root, "web"))) return false;
      return /^\s*flutter\s*:/m.test(probeReadText(pubspecPath) ?? "");
    })(),
  };
}

/**
 * プロジェクトの起動方法を検出する (言語/FW 非依存)。
 * 明示 override があればそれを最優先。
 */
export function detectRunner(
  root: string,
  port: number,
  override?: { command?: string; framework?: string }
): RunnerPlan {
  if (override?.command) {
    return {
      framework: override.framework || "custom",
      command: override.command,
      args: [],
      knownPort: port > 0,
      env: { PORT: String(port) },
      shell: true,
    };
  }
  return detectRunnerFromFacts(readFacts(root), port);
}

export interface SubApp {
  /** ディレクトリ名 */
  name: string;
  /** root からの相対パス("/" 区切り) */
  relPath: string;
  /** 絶対パス */
  path: string;
  framework: string;
}

export const MONOREPO_APP_DIRS = ["apps", "packages", "services", "web", "frontend"] as const;
export const SUBAPPS_MAX = 12;
/** 検出はファイルを同期的に読むので、調べるディレクトリ数にも上限を置く */
const SUBAPPS_SCAN_MAX = 200;

/** root の内側にある(symlink で外へ出ない)、保護対象でないディレクトリか */
function isDirectoryInsideProject(root: string, dir: string): boolean {
  try {
    return isInsideRoot(root, dir) && !isProtectedPath(root, dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * monorepo の定番ディレクトリ直下から、起動方法を自動検出できるサブアプリを探す。
 */
export function detectMonorepoApps(root: string): SubApp[] {
  const base = resolve(root);
  const found: SubApp[] = [];
  let scanned = 0;
  for (const group of MONOREPO_APP_DIRS) {
    const groupDir = join(base, group);
    if (!isDirectoryInsideProject(base, groupDir)) continue;
    let names: string[];
    try {
      names = readdirSync(groupDir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (found.length >= SUBAPPS_MAX || scanned >= SUBAPPS_SCAN_MAX) return found;
      const dir = join(groupDir, name);
      if (!isDirectoryInsideProject(base, dir)) continue;
      scanned++;
      try {
        // 中のファイルが root の外を指す symlink なら、リンク先を読まずに無いものとして扱う
        const { framework } = withProbeBoundary(base, () => detectRunner(dir, 0));
        found.push({ name, relPath: `${group}/${name}`, path: dir, framework });
      } catch {
        // 起動方法が分からないディレクトリ(ライブラリ等)は候補にしない
      }
    }
  }
  return found;
}

export interface RunningTarget {
  proc: ChildProcess;
  plan: RunnerPlan;
  port: number;
  /** 実際に待受を確認できたループバックアドレス。 */
  host?: LoopbackHost;
  logs: string[];
}

export class TargetStartupError extends Error {
  readonly target: RunningTarget;

  constructor(message: string, target: RunningTarget) {
    super(message);
    this.name = "TargetStartupError";
    this.target = target;
  }
}

export type LoopbackHost = "127.0.0.1" | "::1";

const liveChildren = new Set<ChildProcess>();

function hasNonZombieInProcessGroup(pgid: number): boolean {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return true; // /proc が読めない場合は安全側(生存扱い)に倒す
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const paren = stat.lastIndexOf(")");
      if (paren === -1) continue;
      const rest = stat.slice(paren + 2).split(" ");
      if (rest[0] === "Z" || rest[0] === "X") continue;
      if (Number(rest[2]) === pgid) return true;
    } catch {
      // 競合で消えた・読めないプロセスは無視
    }
  }
  return false;
}

function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pgid, 0);
    // Linux の kill(-pgid, 0) は未回収ゾンビだけのグループでも成功するため、非ゾンビの生存を確認する。
    if (process.platform === "linux") return hasNonZombieInProcessGroup(pgid);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function registerChild(
  proc: ChildProcess,
  opts?: { keepUntilClose?: boolean }
): () => void {
  liveChildren.add(proc);
  // SIGKILL/OOM で server ごと落ちても次回起動で孤児を掃除できるよう識別情報を残す。
  const childPid = proc.pid;
  if (typeof childPid === "number" && childPid > 0) recordChild(childPid);
  const unregister = () => {
    liveChildren.delete(proc);
    // 先頭が終了しても同一プロセスグループが生存中なら孤児記録を即削除しない。
    if (typeof childPid === "number" && childPid > 0 && !isProcessGroupAlive(childPid)) {
      removeChildRecord(childPid);
    }
  };
  if (!opts?.keepUntilClose) {
    proc.once("exit", unregister);
  }
  proc.once("close", unregister);
  proc.once("error", unregister);
  return unregister;
}

function taskkill(pid: number, force: boolean): boolean {
  const args = ["/pid", String(pid), "/t"];
  if (force) args.push("/f");
  const result = spawnSync("taskkill", args, {
    stdio: "ignore",
    env: buildChildEnv(),
  });
  return result.status === 0;
}

export function killAllChildrenSync(): void {
  for (const proc of Array.from(liveChildren)) {
    liveChildren.delete(proc);
    if (typeof proc.pid === "number" && proc.pid > 0) {
      if (process.platform === "win32" && taskkill(proc.pid, true)) {
        removeChildRecord(proc.pid);
        continue;
      }
      try {
        process.kill(-proc.pid, "SIGKILL");
        removeChildRecord(proc.pid);
        continue;
      } catch {
        // プロセスグループ kill に失敗したら直接子へフォールバック
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // 既に終了済みなら無視
    }
    if (typeof proc.pid === "number" && proc.pid > 0 && !isProcessGroupAlive(proc.pid)) {
      removeChildRecord(proc.pid);
    }
  }
}

// --- プロセスグループ kill の単一実装 (runner.ts がプロセスの所有者) ---
// state.ts を含む全利用側は killGroup を import して使う。

export function signalGroup(
  proc: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM"
): void {
  if (typeof proc.pid === "number" && proc.pid > 0) {
    if (process.platform === "win32" && taskkill(proc.pid, signal === "SIGKILL")) {
      return;
    }
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // プロセスグループ kill に失敗したら直接子へフォールバック
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // 既に終了済みなら無視
  }
}

export function hasExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

export function waitForExit(
  proc: ChildProcess,
  timeoutMs: number
): Promise<boolean> {
  if (hasExited(proc)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      proc.off("exit", onExit);
      proc.off("error", onError);
      resolve(ok);
    };
    const onExit = () => done(true);
    const onError = () => {
      if (hasExited(proc)) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    proc.once("exit", onExit);
    proc.once("error", onError);
    if (hasExited(proc)) done(true);
  });
}

/**
 * プロセスグループへ SIGTERM → graceMs 待機 → SIGKILL で確実に停止。
 * プロセスの所有者である runner.ts でのみ定義し、export して全利用側で共有する。
 */
export async function killGroup(
  proc: ChildProcess,
  opts?: { graceMs?: number }
): Promise<void> {
  if (process.platform === "win32" && typeof proc.pid === "number" && proc.pid > 0) {
    // cmd.exe/npm.cmd 配下の Node プロセスまで同時に止める。親だけ先に終了すると
    // PID から子孫を辿れなくなるため、Windows では最初からツリーを強制終了する。
    taskkill(proc.pid, true);
    await waitForExit(proc, 1_000);
    return;
  }
  signalGroup(proc, "SIGTERM");
  await waitForExit(proc, opts?.graceMs ?? 3_000);
  signalGroup(proc, "SIGKILL");
  await waitForExit(proc, 1_000);
  if (typeof proc.pid === "number" && proc.pid > 0) {
    // グループ停止後に孤児記録を削除する(先頭終了時点で残っていた記録もここで掃除)。
    if (!isProcessGroupAlive(proc.pid)) {
      removeChildRecord(proc.pid);
    } else {
      // SIGKILL 直後のカーネル回収を短く待って再確認
      await new Promise((r) => setTimeout(r, 50));
      if (!isProcessGroupAlive(proc.pid)) removeChildRecord(proc.pid);
    }
  }
}

/**
 * 外部コマンド(git clone / パッケージインストール)を実行する。
 * POSIX では detached(独立したプロセスグループ)で起動し、registerChild でシャットダウン時の
 * 後始末に載せ、タイムアウト時は killGroup で孫プロセスまで止める。Windows は taskkill /t。
 */
export function execManaged(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer?: number;
    shell?: boolean;
    windowsVerbatimArguments?: boolean;
  }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const { timeout, maxBuffer = 8 * 1024 * 1024, ...spawnOptions } = opts;
    const proc = spawn(command, args, {
      ...spawnOptions,
      env: opts.env ?? buildChildEnv(),
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unregisterChild = registerChild(proc, { keepUntilClose: true });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let failure: Error | null = null;
    let settled = false;
    const decodeOutput = () => ({
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    });
    const killRemainingGroup = () => {
      if (process.platform === "win32") {
        if (!hasExited(proc)) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // 既に終了済みなら無視
          }
        }
        return;
      }
      if (typeof proc.pid === "number") {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          // 既に空
        }
      }
    };
    const releaseRegistration = () => {
      if (hasExited(proc)) {
        unregisterChild();
      } else {
        proc.once("exit", unregisterChild);
      }
    };
    const settleResolve = (val: { stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killRemainingGroup();
      releaseRegistration();
      resolve(val);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killRemainingGroup();
      releaseRegistration();
      reject(err);
    };
    const fail = (message: string) => {
      if (failure) return;
      failure = new Error(message);
      clearTimeout(timer);
      // 別プロセスグループへ逃げた孫がパイプを握っていてもハングしないようローカル側を閉じる。
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      void killGroup(proc, { graceMs: 200 }).finally(() => {
        settleReject(Object.assign(failure!, decodeOutput()));
      });
    };
    const append = (kind: "stdout" | "stderr", chunk: Buffer | string) => {
      if (failure) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (totalBytes + buf.byteLength > maxBuffer) {
        fail(`${command}: 出力が上限(${maxBuffer} bytes)を超えました`);
        return;
      }
      totalBytes += buf.byteLength;
      if (kind === "stdout") stdoutChunks.push(buf);
      else stderrChunks.push(buf);
    };
    proc.stdout?.on("data", (c: Buffer) => append("stdout", c));
    proc.stderr?.on("data", (c: Buffer) => append("stderr", c));
    const timer = setTimeout(
      () => fail(`${command}: ${Math.round(timeout / 1000)} 秒でタイムアウトしました`),
      timeout
    );
    proc.once("error", (err) => {
      settleReject(Object.assign(err, decodeOutput()));
    });
    proc.once("close", (code, signal) => {
      const { stdout, stderr } = decodeOutput();
      if (failure) return settleReject(Object.assign(failure, { stdout, stderr }));
      if (code === 0) return settleResolve({ stdout, stderr });
      settleReject(
        Object.assign(
          new Error(`Command failed: ${command} (${signal ?? `exit ${code}`})\n${stderr}`),
          { stdout, stderr, code }
        )
      );
    });
  });
}

/**
 * stdout 1行から待受ポートを抽出するための正規表現群。
 * 未知FWでも "Local:" / "localhost:PORT" / "listening on" / "Server running" 等
 * 主要な出力フォーマットをカバーする。上から順に試し、最初に一致したものを採用。
 */
export const PORT_PATTERNS: readonly RegExp[] = [
  // URL 形式: http(s)://host:PORT (Vite/Next/CRA/Nuxt/Astro/SvelteKit/Django/Laravel/php -S 等)
  /https?:\/\/(?:\[[0-9a-fA-F:]+\]|[^\s/:]+):(\d{2,5})\b/,
  // "Local:   http://host:PORT" (Vite/Next/Nuxt 等) — 上の URL パターンでも拾えるが明示的に
  /\bLocal:\s+https?:\/\/[^\s/:]+:(\d{2,5})\b/,
  // "Listening on host:PORT" / "listening on :PORT" / "listening on PORT" (Angular/Puma/Go)
  /[Ll]istening\s+on\s+(?:[^\s:]*:)?(\d{2,5})\b/,
  // "Listening on port PORT"
  /[Ll]istening\s+on\s+port\s+(\d{2,5})\b/,
  // "Server running at host:PORT" / "Server running on port PORT"
  /Server\s+running\s+(?:at\s+(?:[^\s:]*:)?|on\s+port\s+)(\d{2,5})\b/,
  // "started on host:PORT" / "started on PORT"
  /[Ss]tarted\s+on\s+(?:[^\s:]*:)?(\d{2,5})\b/,
  // "started server on host:PORT" / "started server on port PORT"
  /[Ss]tarted\s+server\s+(?:at\s+|on\s+)?(?:port\s+)?(?:[^\s:]*:)?(\d{2,5})\b/,
  // "started on 7000" / "listening on 7000" など scheme 無し裸ポート
  /\b(?:started|listening)\s+on\s+(\d{2,5})\b/,
  // "ready on http://host:PORT" (Next.js) は URL パターンでカバー済み
];

/** stdout 1行からポート番号を抽出。見つからなければ null。 */
export function extractPort(line: string): number | null {
  for (const re of PORT_PATTERNS) {
    const m = line.match(re);
    if (m) {
      // 16 KiB 切り詰め境界の "…" に接して途中で切れたポート番号は誤検出しない
      if (m.index !== undefined && line[m.index + m[0].length] === "…") {
        continue;
      }
      const p = Number(m[1]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
    }
  }
  return null;
}

const KNOWN_PORT_OVERRIDE_LINE_PATTERN =
  /(?:\blocal\s*:|\blistening\b|\bready\b|\bserver\s+running\b|\bstarted\s+server\b|\bdevelopment\s+server\b|\bon\s+your\s+network\b|https?:\/\/localhost:)/i;

export function extractPortForRunnerOutput(
  line: string,
  knownPort: boolean
): number | null {
  // nosemgrep: ajinabraham.njsscan.dos.regex_dos.regex_dos -- 選択肢の列挙のみで入れ子の量指定子なし
  if (knownPort && !KNOWN_PORT_OVERRIDE_LINE_PATTERN.test(line)) {
    return null;
  }
  return extractPort(line);
}

/**
 * 収集した 1 行から次の detectedPort を決める純関数。
 * - knownPort プラン: listen/ready 行で検出した実ポートに上書き(#11 の 60s ハング防止)。
 *   起動ログ中の無関係ポート(redis:// 等)には extractPortForRunnerOutput のガードで騙されない。
 * - 非 knownPort プラン: 最初に検出したポートを維持(first-wins)。後続の無関係トークンで
 *   正しいポートから外れる last-wins 回帰を避ける。
 */
export function reduceDetectedPort(
  current: number,
  line: string,
  knownPort: boolean
): number {
  const p = extractPortForRunnerOutput(line, knownPort);
  if (!p || p === current) return current;
  if (!knownPort && current) return current; // 非 knownPort は first-wins
  return p;
}

/** 子プロセス出力 1 行の上限（UTF-8 バイト数）。改行のない出力で remainder が無制限に伸びるのを防ぐ。 */
export const OUTPUT_LINE_MAX_BYTES = 16 * 1024;
/** 互換エイリアス（実体は UTF-8 バイト上限）。 */
export const OUTPUT_LINE_MAX_CHARS = OUTPUT_LINE_MAX_BYTES;
const OUTPUT_LINE_TRUNCATED = "…(省略)";

function capLine(line: string): string {
  return Buffer.byteLength(line, "utf8") > OUTPUT_LINE_MAX_BYTES
    ? sliceUtf8Bytes(line, OUTPUT_LINE_MAX_BYTES) + OUTPUT_LINE_TRUNCATED
    : line;
}

export function splitOutputChunk(
  remainder: string,
  chunk: Buffer | string
): { lines: string[]; remainder: string } {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
  const pieces = text.split(/\r?\n/);
  // 既に上限で切り詰め済みの行は、次の改行までの続きを捨てる。
  const alreadyCapped =
    remainder.endsWith(OUTPUT_LINE_TRUNCATED) &&
    Buffer.byteLength(remainder, "utf8") > OUTPUT_LINE_MAX_BYTES;
  if (alreadyCapped) {
    if (pieces.length === 1) {
      return { lines: [], remainder };
    }
    return {
      lines: [remainder, ...pieces.slice(1, -1).map(capLine)],
      remainder: capLine(pieces.at(-1) ?? ""),
    };
  }
  const parts = (remainder + text).split(/\r?\n/);
  return {
    lines: parts.slice(0, -1).map(capLine),
    remainder: capLine(parts.at(-1) ?? ""),
  };
}

/** 対象を起動し、ポートが listen するまで待つ。 */
export async function startTarget(
  root: string,
  port: number,
  override?: { command?: string; framework?: string; signal?: AbortSignal },
  onLog?: (line: string) => void
): Promise<RunningTarget> {
  const signal = override?.signal;
  signal?.throwIfAborted();
  const plan = detectRunner(root, port, override);
  const logs: string[] = [];

  if (port > 0 && (await startupWait(isListening(port), signal))) {
    throw new Error(`対象の起動ポート ${port} は既に使用されています。`);
  }

  signal?.throwIfAborted();
  const { command, args, ...spawnOptions } = prepareCommandInvocation(plan.command, plan.args, {
    shell: plan.shell,
    detached: true,
  });

  const proc = spawn(command, args, {
    ...spawnOptions,
    cwd: root,
    env: buildChildEnv({ ...plan.env, FORCE_COLOR: "0" }),
    windowsHide: true,
  });
  registerChild(proc);

  let killing: Promise<void> | undefined;
  const abort = () => { killing = killGroup(proc, { graceMs: 100 }); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await waitForTarget(proc, plan, port, logs, onLog, signal);
  } finally {
    signal?.removeEventListener("abort", abort);
    if (killing) {
      await killing;
      signal?.throwIfAborted();
    }
  }
}

// Interrupt a pending port probe or polling delay without leaving a polling loop running.
async function startupWait<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  signal.throwIfAborted();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort!);
  }
}

async function waitForTarget(
  proc: ChildProcess, plan: RunnerPlan, port: number, logs: string[],
  onLog?: (line: string) => void, signal?: AbortSignal
): Promise<RunningTarget> {
  let spawnFailed = false;
  let spawnErrorMessage = "";
  proc.on("error", (e) => {
    spawnFailed = true;
    spawnErrorMessage = e.message;
  });

  try {
    await once(proc, "spawn", { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(
      `${plan.command} を起動できません: ${String(
        (error as Error)?.message ?? error
      )}`
    );
  }

  let detectedPort = plan.knownPort ? port : 0;
  const failStartup = async (message: string): Promise<never> => {
    await killGroup(proc);
    throw new TargetStartupError(message, { proc, plan, port: detectedPort || port, logs });
  };
  const appendLog = (line: string) => {
    logs.push(line);
    if (logs.length > 500) logs.shift();
    onLog?.(line);
  };
  const collectLine = (line: string) => {
    if (!line.trim()) return;
    appendLog(line);
    const next = reduceDetectedPort(detectedPort, line, plan.knownPort);
    if (next !== detectedPort) {
      if (detectedPort) {
        appendLog(
          `[UImaneger] detected port ${next} from output; using it instead of ${detectedPort}`
        );
      }
      detectedPort = next;
    }
  };
  const attachOutput = (stream: NonNullable<typeof proc.stdout>) => {
    let remainder = "";
    stream.on("data", (chunk: Buffer | string) => {
      const split = splitOutputChunk(remainder, chunk);
      remainder = split.remainder;
      for (const line of split.lines) collectLine(line);
    });
    stream.on("end", () => {
      if (remainder.trim()) collectLine(remainder);
      remainder = "";
    });
  };
  if (proc.stdout) attachOutput(proc.stdout);
  if (proc.stderr) attachOutput(proc.stderr);

  // ポート確定 & listen 待ち
  // 同じ port・host に連続 2 回(poll 間隔を挟んで)接続できた時だけ確定する。Vite などは起動中に
  // 127.0.0.1 で一時的に listen してから本番を localhost(Windows では ::1)に bind するため、
  // 1 回の接続で確定すると一時リスナーの host を掴み、プレビューが ECONNREFUSED になる。
  let lastSeen: { port: number; host: LoopbackHost } | null = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (spawnFailed) {
      // spawn 直後の失敗: pid が無ければプロセスグループ kill は意味を持たず、
      // 発火しない exit イベントを待ってブロックすると即 reject すべきテストが
      // 壊れるため、best-effort/非ブロッキングで抜ける。
      const message = `${plan.command} を起動できません: ${spawnErrorMessage}`;
      if (proc.pid) return failStartup(message);
      throw new Error(message);
    }
    if (hasExited(proc)) {
      const exitDetail =
        proc.exitCode !== null
          ? `exit ${proc.exitCode}`
          : `signal ${proc.signalCode ?? "unknown"}`;
      return failStartup(
        `対象の起動に失敗しました (${exitDetail}).\n` +
          logs.slice(-15).join("\n")
      );
    }
    const portsToProbe = [detectedPort, port].filter(
      (candidate, index, all) => candidate > 0 && all.indexOf(candidate) === index
    );
    // 2 回目は前回見つけた host を直接確認する(両方で listen するサーバでも
    // Promise.any の勝者が poll ごとに入れ替わって確定できない、ということが起きない)。
    // 候補を優先順(出力で検出した port → 要求 port)に調べる。前回見つけた port の番では保存済み host を
    // 直接再確認し、通れば確定する。前回より優先度の高い候補が新たに listen していれば、それを次回の確認対象にする。
    // これで、ログの port が後から listen した場合の切替と、未 listen の場合の要求 port での確定を両立する。
    const detectedAtPollStart = detectedPort;
    let found: { port: number; host: LoopbackHost } | null = null;
    for (const candidate of portsToProbe) {
      if (lastSeen && candidate === lastSeen.port) {
        const host = lastSeen.host;
        const confirmed = await startupWait(probeHost(host, candidate).then(
          () => true,
          () => false
        ), signal);
        if (confirmed) {
          // 再確認の待ち中に出力から新しい port が検出されたら、確定を見送り次の poll で最新の候補順から調べ直す。
          if (detectedPort === detectedAtPollStart) return { proc, plan, port: candidate, host, logs };
          found = lastSeen;
          break;
        }
      }
      const host: LoopbackHost | null = await startupWait(findListeningHost(candidate), signal);
      if (host) {
        found = { port: candidate, host };
        break;
      }
    }
    lastSeen = found;
    await startupWait(sleep(300), signal);
  }
  // deadline 超過: プロセスグループを確実に停止してから reject。
  return failStartup(
    "対象 dev server が時間内に起動しませんでした。\n" + logs.slice(-15).join("\n")
  );
}

function probeHost(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port }, () => {
      sock.destroy();
      resolve();
    });
    sock.on("error", () => {
      sock.destroy();
      reject();
    });
    sock.setTimeout(800, () => {
      sock.destroy();
      reject();
    });
  });
}

export function findListeningHost(port: number): Promise<LoopbackHost | null> {
  return Promise.any([
    probeHost("127.0.0.1", port).then(() => "127.0.0.1" as const),
    probeHost("::1", port).then(() => "::1" as const),
  ]).catch(() => null);
}

export function isListening(port: number): Promise<boolean> {
  return findListeningHost(port).then((host) => host !== null);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function portFreeOn(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", (err: NodeJS.ErrnoException) => {
      if (host === "::1") {
        resolve(err.code !== "EADDRINUSE");
        return;
      }
      resolve(false);
    });
    srv.listen(port, host, () => {
      srv.close(() => resolve(true));
    });
  });
}

/** 空きポートを探す(IPv4/IPv6 両スタックで確認)。 */
export async function findFreePort(start: number): Promise<number> {
  if (start > 65_535) {
    throw new Error("no free port found");
  }
  const free4 = await portFreeOn("127.0.0.1", start);
  const free6 = await portFreeOn("::1", start);
  if (!free4 || !free6) {
    return findFreePort(start + 1);
  }
  return start;
}
