import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectPackageManager,
  packageBinaryPlan,
  packageScriptPlan,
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
