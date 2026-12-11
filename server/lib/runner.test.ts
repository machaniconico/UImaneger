import { describe, it, expect, vi } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectRunner,
  detectRunnerFromFacts,
  extractPort,
  extractPortForRunnerOutput,
  reduceDetectedPort,
  splitOutputChunk,
  OUTPUT_LINE_MAX_CHARS,
  killGroup,
  readFacts,
  detectMonorepoApps,
  SUBAPPS_MAX,
  type ProjectFacts,
} from "./runner.ts";

function emptyFacts(over: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    hasPackageJson: false,
    dependencies: {},
    devDependencies: {},
    scripts: {},
    devScript: "",
    startScript: "",
    pkgName: undefined,
    hasGemfile: false,
    hasRailsBin: false,
    hasManagePy: false,
    hasGoMod: false,
    hasGoMain: false,
    hasComposerJson: false,
    hasArtisan: false,
    hasPublicIndexPhp: false,
    hasIndexPhp: false,
    hasPublicDir: false,
    hasIndexHtml: false,
    hasSvelteConfig: false,
    hasAstroConfig: false,
    hasNuxtConfig: false,
    hasVueConfig: false,
    hasRemixConfig: false,
    ...over,
  };
}

function nodeFacts(
  deps: Record<string, string> = {},
  scripts: Record<string, string> = {},
  extra: Partial<ProjectFacts> = {}
): ProjectFacts {
  return emptyFacts({
    hasPackageJson: true,
    dependencies: deps,
    scripts,
    devScript: scripts.dev ?? "",
    startScript: scripts.start ?? "",
    ...extra,
  });
}

describe("detectRunnerFromFacts — Node.js 系 FW 判別", () => {
  it("detects Vite via dependency", () => {
    const plan = detectRunnerFromFacts(nodeFacts({ vite: "^5.0.0" }, {}), 5173);
    expect(plan.framework).toBe("Vite");
    expect(plan.knownPort).toBe(true);
    expect(plan.args).toContain(String(5173));
    expect(plan.args).toContain("--strictPort");
  });

  it("detects Vite via dev script heuristic", () => {
    const plan = detectRunnerFromFacts(nodeFacts({}, { dev: "vite" }), 5173);
    expect(plan.framework).toBe("Vite");
  });

  it("detects Next.js via dependency", () => {
    const plan = detectRunnerFromFacts(nodeFacts({ next: "^14.0.0" }, {}), 3000);
    expect(plan.framework).toBe("Next.js");
    expect(plan.knownPort).toBe(true);
    expect(plan.args).toContain("-p");
  });

  it("detects Next.js via dev script", () => {
    const plan = detectRunnerFromFacts(nodeFacts({}, { dev: "next dev" }), 3000);
    expect(plan.framework).toBe("Next.js");
  });

  it("detects Create React App and sets PORT env", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ "react-scripts": "5.0.1" }, {}),
      3000
    );
    expect(plan.framework).toBe("Create React App");
    expect(plan.knownPort).toBe(true);
    expect(plan.env?.PORT).toBe("3000");
    expect(plan.env?.BROWSER).toBe("none");
  });

  it("detects modern React Router and respects pnpm", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts(
        { "@react-router/dev": "^7.0.0" },
        { dev: "react-router dev" },
        { packageManager: "pnpm" }
      ),
      5173
    );
    expect(plan.framework).toBe("React Router");
    expect(plan.command).toBe("pnpm");
    expect(plan.args).toEqual(["run", "dev"]);
  });

  it("detects modern Remix through @remix-run/dev", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ "@remix-run/dev": "^2.0.0" }, { dev: "remix vite:dev" }),
      5173
    );
    expect(plan.framework).toBe("Remix");
    expect(plan.args).toEqual(["run", "dev"]);
  });

  it("detects SolidStart, Qwik, Docusaurus, Eleventy, and Gatsby ahead of generic Vite", () => {
    const solid = detectRunnerFromFacts(
      nodeFacts({ "@solidjs/start": "^1.0.0", vite: "^5.0.0" }),
      3000
    );
    expect(solid.framework).toBe("SolidStart");
    expect(solid.knownPort).toBe(true);
    expect(solid.args).toEqual(["vinxi", "dev", "--port", "3000"]);

    const qwik = detectRunnerFromFacts(
      nodeFacts({ "@builder.io/qwik-city": "^1.9.0", vite: "^5.0.0" }),
      5173
    );
    expect(qwik.framework).toBe("Qwik");
    expect(qwik.knownPort).toBe(true);
    expect(qwik.args).toEqual(["vite", "--mode", "ssr", "--port", "5173", "--strictPort"]);

    const qwikScript = detectRunnerFromFacts(
      nodeFacts({ "@builder.io/qwik-city": "^1.9.0" }, { dev: "vite --mode ssr" }),
      5173
    );
    expect(qwikScript.framework).toBe("Qwik");
    expect(qwikScript.args).toEqual(["run", "dev"]);

    const docusaurus = detectRunnerFromFacts(
      nodeFacts({ "@docusaurus/core": "^3.7.0" }),
      3000
    );
    expect(docusaurus.framework).toBe("Docusaurus");
    expect(docusaurus.knownPort).toBe(true);
    expect(docusaurus.args).toEqual(["docusaurus", "start", "--port", "3000", "--no-open"]);

    const eleventy = detectRunnerFromFacts(
      nodeFacts({ "@11ty/eleventy": "^3.0.0" }),
      8080
    );
    expect(eleventy.framework).toBe("Eleventy");
    expect(eleventy.knownPort).toBe(true);
    expect(eleventy.args).toEqual(["eleventy", "--serve", "--port=8080"]);

    const eleventyScript = detectRunnerFromFacts(
      nodeFacts({ "@11ty/eleventy": "^3.0.0" }, { dev: "eleventy --serve --input=src" }),
      8080
    );
    expect(eleventyScript.framework).toBe("Eleventy");
    expect(eleventyScript.args).toEqual(["run", "dev"]);

    const gatsby = detectRunnerFromFacts(
      nodeFacts({ gatsby: "^5.14.0" }),
      8000
    );
    expect(gatsby.framework).toBe("Gatsby");
    expect(gatsby.knownPort).toBe(true);
    expect(gatsby.args).toEqual(["gatsby", "develop", "-p", "8000", "-H", "127.0.0.1"]);
  });

  it("reads deno.jsonc (preserving URLs, object tasks, deno serve --port, and package.json fallback)", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-deno-"));
    try {
      writeFileSync(
        join(root, "deno.jsonc"),
        `{
  // comment
  "tasks": {
    "start": "deno run -A dev.ts",
  },
  "imports": {
    "$fresh/": "https://deno.land/x/fresh@1.7.3/",
  }
}\n`
      );
      let plan = detectRunner(root, 8000);
      expect(plan.framework).toBe("Fresh");
      expect(plan.command).toBe("deno");
      expect(plan.args).toEqual(["task", "start"]);
      expect(plan.knownPort).toBe(false);
      expect(plan.env?.PORT).toBe("8000");

      // Object-form deno serve task gets --port appended
      rmSync(join(root, "deno.jsonc"));
      writeFileSync(
        join(root, "deno.json"),
        JSON.stringify({ tasks: { dev: { command: "deno serve main.ts" } } })
      );
      plan = detectRunner(root, 8001);
      expect(plan.framework).toBe("Deno");
      expect(plan.command).toBe("deno");
      expect(plan.args).toEqual(["task", "dev", "--port", "8001"]);
      expect(plan.knownPort).toBe(true);
      expect(plan.env?.PORT).toBe("8001");

      // package.json without runnable Node FW/script falls back to Deno task
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ dependencies: { zod: "^3.0.0" } })
      );
      expect(detectRunner(root, 8002).framework).toBe("Deno");

      // package.json WITH a runnable Node FW takes precedence over plain Deno
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ dependencies: { vite: "^7.0.0" } })
      );
      expect(detectRunner(root, 5173).framework).toBe("Vite");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("detectRunnerFromFacts — 非 Node プロジェクト判別", () => {
  it("detects Django via manage.py", () => {
    const plan = detectRunnerFromFacts(emptyFacts({ hasManagePy: true }), 8000);
    expect(plan.framework).toBe("Django");
    expect(plan.knownPort).toBe(true);
    expect(plan.args).toContain("runserver");
    expect(plan.args).toContain(String(8000));
  });

  it("detects Rails via Gemfile + bin/rails", () => {
    const plan = detectRunnerFromFacts(
      emptyFacts({ hasGemfile: true, hasRailsBin: true }),
      3000
    );
    expect(plan.framework).toBe("Rails");
    expect(plan.command).toBe("ruby");
    expect(plan.args).toContain("bin/rails");
    expect(plan.args).toContain("-p");
  });

  it("detects Laravel via artisan", () => {
    const plan = detectRunnerFromFacts(emptyFacts({ hasArtisan: true }), 8000);
    expect(plan.framework).toBe("Laravel");
    expect(plan.args).toContain("artisan");
  });

  it("detects only a root Go main package as an executable server", () => {
    const plan = detectRunnerFromFacts(
      emptyFacts({ hasGoMod: true, hasGoMain: true }),
      8080
    );
    expect(plan.framework).toBe("Go");
    expect(plan.args).toEqual(["run", "."]);
    expect(() =>
      detectRunnerFromFacts(emptyFacts({ hasGoMod: true }), 8080)
    ).toThrow(/runCommand/);
  });

  it("detects Spring Boot Maven and uses the repository wrapper", () => {
    const plan = detectRunnerFromFacts(
      emptyFacts({ hasSpringBootMaven: true, hasMavenWrapper: true }),
      8080
    );
    expect(plan.framework).toBe("Spring Boot (Maven)");
    expect(plan.command).toContain("mvnw");
    expect(plan.args.join(" ")).toContain("server.port=8080");
  });

  it("detects Spring Boot Gradle and pins the server port", () => {
    const plan = detectRunnerFromFacts(
      emptyFacts({ hasSpringBootGradle: true, hasGradleWrapper: true }),
      8081
    );
    expect(plan.framework).toBe("Spring Boot (Gradle)");
    expect(plan.command).toContain("gradlew");
    expect(plan.args.join(" ")).toContain("server.port=8081");
  });

  it("detects ASP.NET Core web projects", () => {
    const plan = detectRunnerFromFacts(
      emptyFacts({ aspNetProject: "WebApp.csproj" }),
      5050
    );
    expect(plan.framework).toBe("ASP.NET Core");
    expect(plan.command).toBe("dotnet");
    expect(plan.args).toContain("WebApp.csproj");
    expect(plan.env?.ASPNETCORE_URLS).toBe("http://127.0.0.1:5050");
  });

  it("detects Phoenix projects", () => {
    const plan = detectRunnerFromFacts(emptyFacts({ hasPhoenix: true }), 4000);
    expect(plan.framework).toBe("Phoenix");
    expect(plan.command).toBe("mix");
    expect(plan.args).toEqual(["phx.server"]);
    expect(plan.env?.PORT).toBe("4000");
  });

  it("detects static site via index.html", () => {
    const plan = detectRunnerFromFacts(emptyFacts({ hasIndexHtml: true }), 5000);
    expect(plan.framework).toBe("Static");
    expect(plan.knownPort).toBe(true);
    expect(plan.command).toBe(process.execPath);
    expect(plan.args.some((arg) => arg.endsWith("static-server.mjs"))).toBe(true);
  });

  it("throws a clear error when nothing is detected", () => {
    expect(() => detectRunnerFromFacts(emptyFacts(), 3000)).toThrow(
      /runCommand/
    );
  });
});

describe("readFacts — backend project markers", () => {
  it("prefers executable project Python in .venv, then venv, for Django", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-django-runner-"));
    const [bin, executable] = process.platform === "win32"
      ? ["Scripts", "python.exe"]
      : ["bin", "python"];
    const previousPath = process.env.PATH;
    const fakeBin = mkdtempSync(join(tmpdir(), "uim-fake-bin-"));
    try {
      // ホストの PATH に依存しないよう、python だけがある PATH に固定する。
      writeFileSync(join(fakeBin, "python"), "", { mode: 0o755 });
      process.env.PATH = fakeBin;
      writeFileSync(join(root, "manage.py"), "DJANGO_SETTINGS_MODULE\nexecute_from_command_line\n");
      expect(detectRunner(root, 8000).command).toBe("python");

      const venv = join(root, "venv", bin);
      const dotVenv = join(root, ".venv", bin);
      const venvPython = join(venv, executable);
      const dotVenvPython = join(dotVenv, executable);
      mkdirSync(venv, { recursive: true });
      mkdirSync(dotVenv, { recursive: true });
      writeFileSync(venvPython, "", { mode: 0o755 });
      mkdirSync(dotVenvPython);
      expect(detectRunner(root, 8000).command).toBe(venvPython);

      rmSync(dotVenvPython, { recursive: true });
      writeFileSync(dotVenvPython, "", { mode: 0o755 });
      expect(detectRunner(root, 8000).command).toBe(dotVenvPython);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "falls back to python3 when no venv exists and only python3 is on PATH",
    () => {
      const root = mkdtempSync(join(tmpdir(), "uim-django-python3-"));
      const fakeBin = mkdtempSync(join(tmpdir(), "uim-fake-bin-"));
      const previousPath = process.env.PATH;
      try {
        writeFileSync(join(root, "manage.py"), "DJANGO_SETTINGS_MODULE\nexecute_from_command_line\n");
        writeFileSync(join(fakeBin, "python3"), "", { mode: 0o755 });
        process.env.PATH = fakeBin;
        expect(detectRunner(root, 8000).command).toBe("python3");

        // python が PATH にあればそれを優先する(実行権限のないファイルは数えない)
        writeFileSync(join(fakeBin, "python"), "", { mode: 0o644 });
        expect(detectRunner(root, 8000).command).toBe("python3");
        chmodSync(join(fakeBin, "python"), 0o755);
        expect(detectRunner(root, 8000).command).toBe("python");
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
        rmSync(fakeBin, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "resolves empty and relative PATH entries against the project root",
    () => {
      const root = mkdtempSync(join(tmpdir(), "uim-django-relpath-"));
      const previousPath = process.env.PATH;
      try {
        writeFileSync(join(root, "manage.py"), "DJANGO_SETTINGS_MODULE\nexecute_from_command_line\n");
        writeFileSync(join(root, "python3"), "", { mode: 0o755 });
        process.env.PATH = ":/nonexistent";
        expect(detectRunner(root, 8000).command).toBe("python3");
        mkdirSync(join(root, "bin"));
        rmSync(join(root, "python3"));
        writeFileSync(join(root, "bin", "python3"), "", { mode: 0o755 });
        process.env.PATH = "bin";
        expect(detectRunner(root, 8000).command).toBe("python3");

        // PATH 未定義は「既定パス」で、プロジェクト直下は探さない
        delete process.env.PATH;
        const hostHasPython = existsSync("/usr/bin/python") || existsSync("/bin/python");
        const hostHasPython3 = existsSync("/usr/bin/python3") || existsSync("/bin/python3");
        expect(detectRunner(root, 8000).command).toBe(
          !hostHasPython && hostHasPython3 ? "python3" : "python"
        );
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "skips non-executable and dangling venv interpreters",
    () => {
      const root = mkdtempSync(join(tmpdir(), "uim-django-badvenv-"));
      const fakeBin = mkdtempSync(join(tmpdir(), "uim-fake-bin-"));
      const previousPath = process.env.PATH;
      try {
        writeFileSync(join(root, "manage.py"), "DJANGO_SETTINGS_MODULE\nexecute_from_command_line\n");
        writeFileSync(join(fakeBin, "python"), "", { mode: 0o755 });
        process.env.PATH = fakeBin;
        mkdirSync(join(root, ".venv", "bin"), { recursive: true });
        writeFileSync(join(root, ".venv", "bin", "python"), "", { mode: 0o644 });
        mkdirSync(join(root, "venv", "bin"), { recursive: true });
        symlinkSync(join(root, "missing-python"), join(root, "venv", "bin", "python"));
        expect(detectRunner(root, 8000).command).toBe("python");
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
        rmSync(fakeBin, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("reads Spring Boot, ASP.NET Core, and Phoenix markers from project files", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-runner-facts-"));
    try {
      writeFileSync(
        join(root, "pom.xml"),
        "<dependency><artifactId>spring-boot-starter-web</artifactId></dependency>"
      );
      writeFileSync(
        join(root, "build.gradle.kts"),
        'plugins { id("org.springframework.boot") version "3.5.0" }'
      );
      writeFileSync(
        join(root, "WebApp.csproj"),
        '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>'
      );
      writeFileSync(join(root, "mix.exs"), '{:phoenix, "~> 1.7"}');
      writeFileSync(join(root, "mvnw.cmd"), "");
      writeFileSync(join(root, "gradlew.bat"), "");

      const facts = readFacts(root);
      expect(facts.hasSpringBootMaven).toBe(true);
      expect(facts.hasMavenWrapper).toBe(true);
      expect(facts.hasSpringBootGradle).toBe(true);
      expect(facts.hasGradleWrapper).toBe(true);
      expect(facts.aspNetProject).toBe("WebApp.csproj");
      expect(facts.hasPhoenix).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects generic manage.py and go.mod files without web entrypoints", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-runner-entrypoints-"));
    try {
      writeFileSync(join(root, "manage.py"), "print('maintenance helper')");
      writeFileSync(join(root, "go.mod"), "module example.test/library\n");
      writeFileSync(join(root, "library.go"), "package library\n");
      let facts = readFacts(root);
      expect(facts.hasManagePy).toBe(false);
      expect(facts.hasGoMain).toBe(false);

      writeFileSync(
        join(root, "manage.py"),
        "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'app.settings')\nexecute_from_command_line(sys.argv)\n"
      );
      writeFileSync(join(root, "main.go"), "package main\nfunc main() {}\n");
      facts = readFacts(root);
      expect(facts.hasManagePy).toBe(true);
      expect(facts.hasGoMain).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects Symfony, Quarkus (Maven/Gradle), and Sinatra/Rack projects", () => {
    const symfonyRoot = mkdtempSync(join(tmpdir(), "uim-symfony-"));
    const quarkusRoot = mkdtempSync(join(tmpdir(), "uim-quarkus-"));
    const sinatraRoot = mkdtempSync(join(tmpdir(), "uim-sinatra-"));
    try {
      // Symfony requires public/index.php + symfony.lock or symfony/framework-bundle
      mkdirSync(join(symfonyRoot, "public"), { recursive: true });
      writeFileSync(join(symfonyRoot, "public", "index.php"), "<?php echo 'hi';");
      writeFileSync(
        join(symfonyRoot, "composer.json"),
        JSON.stringify({ require: { "symfony/framework-bundle": "^7.0" } })
      );
      const symfonyPlan = detectRunner(symfonyRoot, 8000);
      expect(symfonyPlan.framework).toBe("Symfony");
      expect(symfonyPlan.command).toBe("php");
      expect(symfonyPlan.args).toEqual(["-S", "127.0.0.1:8000", "-t", "public"]);

      // Quarkus Maven requires quarkus-maven-plugin (BOM-only parent is ignored)
      writeFileSync(
        join(quarkusRoot, "pom.xml"),
        "<project><dependencyManagement><dependencies><dependency><groupId>io.quarkus</groupId></dependency></dependencies></dependencyManagement></project>"
      );
      expect(readFacts(quarkusRoot).hasQuarkusMaven).toBe(false);
      writeFileSync(
        join(quarkusRoot, "pom.xml"),
        "<project><build><plugins><plugin><artifactId>quarkus-maven-plugin</artifactId></plugin></plugins></build></project>"
      );
      const quarkusMaven = detectRunner(quarkusRoot, 8080);
      expect(quarkusMaven.framework).toBe("Quarkus (Maven)");
      expect(quarkusMaven.args).toContain("quarkus:dev");
      expect(quarkusMaven.args).toContain("-Dquarkus.http.port=8080");
      expect(quarkusMaven.args).toContain("-Dquarkus.console.enabled=false");

      // Quarkus Gradle ignores `apply false` and detects applied plugin
      rmSync(join(quarkusRoot, "pom.xml"));
      writeFileSync(
        join(quarkusRoot, "build.gradle.kts"),
        'plugins { id("io.quarkus") version "3.17.0" apply false }\n'
      );
      expect(readFacts(quarkusRoot).hasQuarkusGradle).toBe(false);
      writeFileSync(
        join(quarkusRoot, "build.gradle.kts"),
        'plugins { id("io.quarkus") version "3.17.0" }\n'
      );
      const quarkusGradle = detectRunner(quarkusRoot, 8081);
      expect(quarkusGradle.framework).toBe("Quarkus (Gradle)");
      expect(quarkusGradle.args).toContain("quarkusDev");
      expect(quarkusGradle.args).toContain("-Dquarkus.http.port=8081");

      // Sinatra / Rack requires rackup or puma in Gemfile (Rack 3 safety)
      writeFileSync(join(sinatraRoot, "config.ru"), "run Sinatra::Application\n");
      writeFileSync(join(sinatraRoot, "Gemfile"), 'source "https://rubygems.org"\ngem "sinatra"\n');
      expect(readFacts(sinatraRoot).hasSinatra).toBe(false);

      writeFileSync(join(sinatraRoot, "Gemfile"), 'source "https://rubygems.org"\ngem "sinatra"\ngem "rackup"\n');
      const sinatraPlan = detectRunner(sinatraRoot, 4567);
      expect(sinatraPlan.framework).toBe("Sinatra");
      expect(sinatraPlan.command).toBe("bundle");
      expect(sinatraPlan.args).toEqual(["exec", "rackup", "-o", "127.0.0.1", "-p", "4567"]);

      writeFileSync(join(sinatraRoot, "Gemfile"), 'source "https://rubygems.org"\ngem "sinatra"\ngem "puma"\n');
      const pumaPlan = detectRunner(sinatraRoot, 4569);
      expect(pumaPlan.framework).toBe("Sinatra");
      expect(pumaPlan.args).toEqual(["exec", "puma", "-b", "tcp://127.0.0.1:4569"]);

      writeFileSync(join(sinatraRoot, "Gemfile"), 'source "https://rubygems.org"\ngem "rackup"\n');
      expect(detectRunner(sinatraRoot, 4568).framework).toBe("Rack");
    } finally {
      rmSync(symfonyRoot, { recursive: true, force: true });
      rmSync(quarkusRoot, { recursive: true, force: true });
      rmSync(sinatraRoot, { recursive: true, force: true });
    }
  });

  it("detects Hugo sites via hugo.toml, config/_default, or legacy config.toml with Hugo dirs", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-hugo-"));
    try {
      // Static site with unrelated config.yml + themes/ must stay on Static fallback
      writeFileSync(join(root, "index.html"), "<h1>Hi</h1>");
      writeFileSync(join(root, "config.yml"), "theme: light\n");
      mkdirSync(join(root, "themes"));
      expect(readFacts(root).hasHugo).toBe(false);
      expect(detectRunner(root, 4000).framework).toBe("Static");

      // Adding layouts/ + content/ turns legacy config.yml into a Hugo site
      mkdirSync(join(root, "layouts"));
      mkdirSync(join(root, "content"));
      let plan = detectRunner(root, 1313);
      expect(plan.framework).toBe("Hugo");
      expect(plan.command).toBe("hugo");
      expect(plan.args).toEqual([
        "server",
        "--bind",
        "127.0.0.1",
        "--port",
        "1313",
        "--baseURL",
        "http://127.0.0.1:1313/",
        "--appendPort=false",
      ]);
      expect(plan.knownPort).toBe(true);

      // Split config directory config/_default/hugo.toml is also detected
      rmSync(join(root, "config.yml"));
      rmSync(join(root, "layouts"), { recursive: true });
      rmSync(join(root, "content"), { recursive: true });
      mkdirSync(join(root, "config", "_default"), { recursive: true });
      writeFileSync(join(root, "config", "_default", "hugo.toml"), 'baseURL = "https://example.org/docs/"\n');
      plan = detectRunner(root, 1314);
      expect(plan.framework).toBe("Hugo");
      expect(plan.args).toContain("http://127.0.0.1:1314/");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects Rust web servers only with src/main.rs and a web crate in [dependencies]", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-rust-web-"));
    try {
      // Library or CLI without web crate -> not detected
      writeFileSync(
        join(root, "Cargo.toml"),
        '[package]\nname = "cli"\ndescription = "axum helper"\n[dependencies]\nserde = "1"\n[dev-dependencies]\naxum = "0.8"\n'
      );
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "main.rs"), "fn main() {}\n");
      expect(readFacts(root).hasRustWeb).toBe(false);

      // Web crate in [dependencies] without src/main.rs (library crate) -> not detected
      rmSync(join(root, "src", "main.rs"));
      writeFileSync(
        join(root, "Cargo.toml"),
        '[package]\nname = "web"\n[dependencies]\naxum = "0.8"\n'
      );
      expect(readFacts(root).hasRustWeb).toBe(false);

      // Web crate in [dependencies] + src/main.rs -> detected
      writeFileSync(join(root, "src", "main.rs"), "fn main() {}\n");
      const plan = detectRunner(root, 8080);
      expect(plan.framework).toBe("Rust");
      expect(plan.command).toBe("cargo");
      expect(plan.args).toEqual(["run"]);
      expect(plan.knownPort).toBe(false);
      expect(plan.env?.PORT).toBe("8080");
      expect(plan.env?.ROCKET_PORT).toBe("8080");
      expect(plan.env?.ROCKET_ADDRESS).toBe("127.0.0.1");

      // Quoted and aliased package declarations are also recognized
      writeFileSync(
        join(root, "Cargo.toml"),
        '[package]\nname = "web"\n[dependencies]\nweb = { package = "axum", version = "0.8" }\n'
      );
      expect(readFacts(root).hasRustWeb).toBe(true);

      // Multiple binaries (src/bin/migrate.rs without default-run) -> fail closed
      mkdirSync(join(root, "src", "bin"), { recursive: true });
      writeFileSync(join(root, "src", "bin", "migrate.rs"), "fn main() {}\n");
      expect(readFacts(root).hasRustWeb).toBe(false);

      // default-run resolves ambiguity
      writeFileSync(
        join(root, "Cargo.toml"),
        '[package]\nname = "web"\ndefault-run = "web"\n[dependencies]\n"axum" = "0.8"\n'
      );
      expect(readFacts(root).hasRustWeb).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects Jekyll sites via Gemfile + _config.yml and ignores commented gems", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-jekyll-"));
    try {
      writeFileSync(join(root, "_config.yml"), "title: Demo\nbaseurl: /docs\n");
      writeFileSync(join(root, "Gemfile"), '# gem "jekyll"\nsource "https://rubygems.org"\n');
      expect(readFacts(root).hasJekyll).toBe(false);

      writeFileSync(join(root, "Gemfile"), 'source "https://rubygems.org"\ngem "jekyll", "~> 4.3"\n');
      const plan = detectRunner(root, 4000);
      expect(plan.framework).toBe("Jekyll");
      expect(plan.command).toBe("bundle");
      expect(plan.args).toEqual([
        "exec",
        "jekyll",
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        "4000",
        "--baseurl",
        "",
      ]);
      expect(plan.knownPort).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects Trunk WASM apps and prefers Trunk over generic Rust Web", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-rust-trunk-"));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(
        join(root, "Cargo.toml"),
        '[package]\nname = "wasm-ui"\n[dependencies]\nleptos = "0.7"\n'
      );
      writeFileSync(join(root, "src", "main.rs"), "fn main() {}\n");
      writeFileSync(join(root, "Trunk.toml"), "[build]\n");
      const plan = detectRunner(root, 8080);
      expect(plan.framework).toBe("Trunk");
      expect(plan.command).toBe("trunk");
      expect(plan.args).toEqual(["serve", "--address", "127.0.0.1", "--port", "8080"]);
      expect(plan.knownPort).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects FastAPI from requirements.txt or pyproject.toml with unambiguous entrypoint", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-fastapi-"));
    try {
      // Dependency alone without entrypoint is not detected
      writeFileSync(join(root, "requirements.txt"), "fastapi==0.115.0\nuvicorn==0.34.0\n");
      expect(readFacts(root).fastApiTarget).toBeUndefined();

      // Single main.py entrypoint
      writeFileSync(
        join(root, "main.py"),
        "from fastapi import FastAPI\napp = FastAPI()\n"
      );
      const plan = detectRunner(root, 8000);
      expect(plan.framework).toBe("FastAPI");
      expect(plan.knownPort).toBe(true);
      expect(plan.args).toEqual(["-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", "8000"]);

      // Ambiguous multiple entrypoints -> fail closed (not detected)
      writeFileSync(
        join(root, "app.py"),
        "from fastapi import FastAPI\napi = FastAPI()\n"
      );
      expect(readFacts(root).fastApiTarget).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects FastAPI in app/main.py with pyproject.toml and prefers .venv python", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-fastapi-venv-"));
    const [bin, executable] = process.platform === "win32"
      ? ["Scripts", "python.exe"]
      : ["bin", "python"];
    try {
      mkdirSync(join(root, "app"), { recursive: true });
      mkdirSync(join(root, ".venv", bin), { recursive: true });
      const venvPython = join(root, ".venv", bin, executable);
      writeFileSync(venvPython, "", { mode: 0o755 });
      writeFileSync(
        join(root, "pyproject.toml"),
        '[project]\nname = "demo"\ndependencies = ["fastapi[standard]>=0.115"]\n'
      );
      writeFileSync(
        join(root, "app", "main.py"),
        "from fastapi import FastAPI\nserver: FastAPI = FastAPI()\n"
      );
      const plan = detectRunner(root, 8100);
      expect(plan.framework).toBe("FastAPI");
      expect(plan.command).toBe(venvPython);
      expect(plan.args).toEqual(["-m", "uvicorn", "app.main:server", "--host", "127.0.0.1", "--port", "8100"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not detect FastAPI when uvicorn is missing or dependency is only in description", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-fastapi-false-pos-"));
    try {
      // Description mentioning Flask/FastAPI must not trigger detection
      writeFileSync(
        join(root, "pyproject.toml"),
        '[project]\nname = "helper"\ndescription = "Flask, FastAPI, and Django integrations"\ndependencies = ["httpx>=0.27"]\n'
      );
      writeFileSync(join(root, "main.py"), "app = FastAPI()\ndef create_app(): return None\n");
      expect(readFacts(root).fastApiTarget).toBeUndefined();
      expect(readFacts(root).flaskTarget).toBeUndefined();

      // Plain fastapi without uvicorn (and without fastapi[standard]) must not trigger uvicorn launch
      writeFileSync(
        join(root, "pyproject.toml"),
        '[project]\nname = "helper"\ndependencies = ["fastapi>=0.115"]\n'
      );
      expect(readFacts(root).fastApiTarget).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores FastAPI/Flask examples inside triple-quoted docstrings", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-python-docstring-"));
    try {
      writeFileSync(join(root, "requirements.txt"), "fastapi==0.115.0\nuvicorn==0.34.0\n");
      writeFileSync(
        join(root, "main.py"),
        '"""Example:\nexample = FastAPI()\n"""\nfrom fastapi import FastAPI\napp = FastAPI()\n'
      );
      expect(readFacts(root).fastApiTarget).toBe("main:app");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects Flask from requirements.txt or pyproject.toml (instance or zero-arg factory) and fails closed on ambiguity", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-flask-"));
    try {
      writeFileSync(join(root, "requirements.txt"), "Flask>=3.0\n");
      expect(readFacts(root).flaskTarget).toBeUndefined();

      writeFileSync(
        join(root, "app.py"),
        "from flask import Flask\napp = Flask(__name__)\n"
      );
      let plan = detectRunner(root, 5000);
      expect(plan.framework).toBe("Flask");
      expect(plan.knownPort).toBe(true);
      expect(plan.args).toEqual(["-m", "flask", "run", "--host", "127.0.0.1", "--port", "5000"]);
      expect(plan.env?.FLASK_APP).toBe("app:app");

      // Multiple Flask apps inside a single file -> fail closed
      writeFileSync(
        join(root, "app.py"),
        "from flask import Flask\npublic_app = Flask(__name__)\nadmin_app = Flask(__name__)\n"
      );
      expect(readFacts(root).flaskTarget).toBeUndefined();

      // Factory requiring arguments (including after nested parens) -> fail closed
      rmSync(join(root, "app.py"));
      writeFileSync(
        join(root, "wsgi.py"),
        "from flask import Flask\ndef create_app(config=dict(), *, secret):\n    return Flask(__name__)\n"
      );
      expect(readFacts(root).flaskTarget).toBeUndefined();

      // Factory without Flask evidence -> fail closed
      writeFileSync(
        join(root, "wsgi.py"),
        "def create_app():\n    return None\n"
      );
      expect(readFacts(root).flaskTarget).toBeUndefined();

      // Multiline zero-arg (default-arg) factory with Flask evidence -> detected
      writeFileSync(
        join(root, "wsgi.py"),
        "from flask import Flask\ndef create_app(\n    config=None,\n):\n    return Flask(__name__)\n"
      );
      plan = detectRunner(root, 5001);
      expect(plan.framework).toBe("Flask");
      expect(plan.args).toEqual(["-m", "flask", "run", "--host", "127.0.0.1", "--port", "5001"]);
      expect(plan.env?.FLASK_APP).toBe("wsgi:create_app");

      // Ambiguous multiple entrypoints across files -> fail closed
      writeFileSync(join(root, "main.py"), "app = Flask(__name__)\n");
      expect(readFacts(root).flaskTarget).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips FastAPI nested target shadowed by root app.py without __init__.py", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-fastapi-shadow-"));
    try {
      mkdirSync(join(root, "app"), { recursive: true });
      writeFileSync(join(root, "requirements.txt"), "fastapi[standard]==0.115.0\n");
      writeFileSync(join(root, "app.py"), "print('helper')\n");
      writeFileSync(join(root, "app", "main.py"), "from fastapi import FastAPI\napp = FastAPI()\n");
      expect(readFacts(root).fastApiTarget).toBeUndefined();

      // Adding app/__init__.py resolves shadowing cleanly
      writeFileSync(join(root, "app", "__init__.py"), "");
      expect(readFacts(root).fastApiTarget).toBe("app.main:app");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prefers Django over FastAPI/Flask when manage.py is also present", () => {
    const plan = detectRunnerFromFacts(
      emptyFacts({ hasManagePy: true, fastApiTarget: "main:app", flaskTarget: "app" }),
      8000
    );
    expect(plan.framework).toBe("Django");
  });
});

describe("detectRunnerFromFacts — generic node fallback", () => {
  it("falls back to npm run dev with PORT env (knownPort=false)", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({}, { dev: "node server.js" }, { pkgName: "myapp" }),
      3000
    );
    expect(plan.framework).toContain("myapp");
    expect(plan.knownPort).toBe(false);
    expect(plan.args).toEqual(["run", "dev"]);
    expect(plan.env?.PORT).toBe("3000");
  });

  it("does not treat hyphenated script names as framework commands", () => {
    expect(
      detectRunnerFromFacts(nodeFacts({}, { dev: "my-next dev" }), 3000)
        .framework
    ).toBe("node");
    expect(
      detectRunnerFromFacts(nodeFacts({}, { dev: "next-foo --serve" }), 3000)
        .framework
    ).toBe("node");
  });
});

describe("detectRunnerFromFacts — conflict priority", () => {
  it("prefers Next.js over Vite when both dependencies are present", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ next: "^14.0.0", vite: "^5.0.0" }, {}),
      3000
    );
    expect(plan.framework).toBe("Next.js");
  });

  it("prefers a full-stack application server over its Vite asset server", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ vite: "^5.0.0" }, {}, { hasGemfile: true, hasRailsBin: true }),
      5173
    );
    expect(plan.framework).toBe("Rails");
  });

  it("prefers a Next dev script over a Vite dependency", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ vite: "^5.0.0" }, { dev: "next dev" }),
      3000
    );
    expect(plan.framework).toBe("Next.js");
  });
});

describe("extractPort — scheme付きURL", () => {
  it("extracts port from Vite-style Local line", () => {
    expect(extractPort("  ➜  Local:   http://localhost:5173/")).toBe(5173);
  });

  it("extracts port from plain http URL anywhere in the line", () => {
    expect(extractPort("Server running at http://localhost:9000")).toBe(9000);
  });

  it("extracts port from IPv4 host", () => {
    expect(extractPort("* Listening on http://0.0.0.0:3000")).toBe(3000);
  });

  it("extracts port from IPv6 host", () => {
    expect(extractPort("Listening on http://[::1]:4000/")).toBe(4000);
  });
});

describe("extractPort — 裸数値 / listening on 形式", () => {
  it("extracts port from 'listening on :PORT'", () => {
    expect(extractPort("listening on :8080")).toBe(8080);
  });

  it("extracts port from 'listening on port PORT'", () => {
    expect(extractPort("listening on port 3000")).toBe(3000);
  });

  it("extracts port from 'Server running on port PORT'", () => {
    expect(extractPort("Server running on port 8080")).toBe(8080);
  });

  it("extracts port from bare 'started on PORT'", () => {
    expect(extractPort("started on 7000")).toBe(7000);
  });
});

describe("extractPort — 境界値", () => {
  it("returns null for lines without a port", () => {
    expect(extractPort("Compiling... done")).toBeNull();
    expect(extractPort("")).toBeNull();
  });

  it("rejects out-of-range port numbers (>65535)", () => {
    expect(extractPort("http://localhost:99999/")).toBeNull();
  });

  it("rejects too-short port-like numbers (<2 digits)", () => {
    // 1 桁の数字は \\d{2,5} にマッチしない
    expect(extractPort("listening on :8")).toBeNull();
  });

  it("returns the first match when multiple patterns could match", () => {
    // URL パターンが先に 3000 を拾うべき
    expect(
      extractPort("Local: http://localhost:3000 also listening on :4000")
    ).toBe(3000);
  });

  it("ignores a port number cut off at a truncation ellipsis boundary", () => {
    expect(extractPort("Listening on 51…(省略)")).toBeNull();
    expect(extractPort("Local: http://localhost:51…(省略)")).toBeNull();
    expect(extractPort("Listening on 51…")).toBeNull();
    // 切り詰め境界より前に完結したポート番号は通常どおり検出する
    expect(extractPort("Listening on 5173 " + "x".repeat(20) + "…(省略)")).toBe(5173);
  });
});

describe("splitOutputChunk", () => {
  it("reassembles a port log split across process chunks", () => {
    const first = splitOutputChunk("", "Listening on http://localhost:30");
    expect(first.lines).toEqual([]);
    const second = splitOutputChunk(first.remainder, "80/\nready\n");
    expect(second.lines).toEqual([
      "Listening on http://localhost:3080/",
      "ready",
    ]);
    expect(second.remainder).toBe("");
  });

  it("caps a newline-less line and drops the rest until the next newline", () => {
    let remainder = "";
    // 改行なしで 1MB 流しても remainder は上限 + 省略記号を超えない
    for (let i = 0; i < 64; i++) {
      const split = splitOutputChunk(remainder, "x".repeat(16 * 1024));
      expect(split.lines).toEqual([]);
      remainder = split.remainder;
      expect(remainder.length).toBeLessThanOrEqual(OUTPUT_LINE_MAX_CHARS + "…(省略)".length);
    }
    expect(remainder.endsWith("…(省略)")).toBe(true);
    const done = splitOutputChunk(remainder, "yyy\nnext\n");
    expect(done.lines).toHaveLength(2);
    expect(done.lines[0]).toBe("x".repeat(OUTPUT_LINE_MAX_CHARS) + "…(省略)");
    expect(done.lines[1]).toBe("next");
    expect(done.remainder).toBe("");
  });

  it("truncates an over-long complete line too", () => {
    const { lines } = splitOutputChunk("", "a".repeat(OUTPUT_LINE_MAX_CHARS + 100) + "\nok\n");
    expect(lines).toEqual(["a".repeat(OUTPUT_LINE_MAX_CHARS) + "…(省略)", "ok"]);
  });

  it("caps multibyte UTF-8 lines by byte length at a valid character boundary", () => {
    // 「あ」6000 文字 = 18000 バイト > 16 KiB (16384 バイト)
    const { lines } = splitOutputChunk("", "あ".repeat(6000) + "\nok\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("ok");
    expect(lines[0].endsWith("…(省略)")).toBe(true);
    const body = lines[0].slice(0, -"…(省略)".length);
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(body).not.toContain("\uFFFD");
    // 16384 / 3 = 5461 文字 = 16383 バイト
    expect(body).toBe("あ".repeat(Math.floor((16 * 1024) / 3)));

    // 4 バイト文字（絵文字）が境界にかかっても壊れず、追記で省略記号が二重にならない
    let rem = "";
    const emojiLine = "a" + "😀".repeat(5000); // 1 + 20000 bytes
    const s1 = splitOutputChunk(rem, emojiLine);
    rem = s1.remainder;
    expect(rem.endsWith("…(省略)")).toBe(true);
    const s2 = splitOutputChunk(rem, "😀".repeat(100) + "\nend\n");
    expect(s2.lines).toHaveLength(2);
    expect(s2.lines[0]).toBe(rem);
    expect(s2.lines[0].endsWith("…(省略)")).toBe(true);
    expect(s2.lines[0].endsWith("……(省略)")).toBe(false);
    const emojiBody = s2.lines[0].slice(0, -"…(省略)".length);
    expect(Buffer.byteLength(emojiBody, "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(emojiBody).not.toContain("\uFFFD");
  });
});

describe("extractPortForRunnerOutput — knownPort の上書き制限", () => {
  it("knownPort では無関係な依存ポートを無視し listen 行だけ採用する", () => {
    expect(
      extractPortForRunnerOutput("cache: redis://localhost:6379", true)
    ).toBeNull();
    expect(
      extractPortForRunnerOutput("db: postgres://localhost:5432", true)
    ).toBeNull();
    expect(
      extractPortForRunnerOutput(
        "dependency dashboard: http://127.0.0.1:6379",
        true
      )
    ).toBeNull();

    expect(
      extractPortForRunnerOutput("  ➜  Local:   http://localhost:61234/", true)
    ).toBe(61234);
  });

  it("knownPort でない場合は従来どおり最初に見つかったポートを採用する", () => {
    expect(
      extractPortForRunnerOutput(
        "dependency dashboard: http://127.0.0.1:6379",
        false
      )
    ).toBe(6379);
  });

  it("Django/旧 Laravel の development server 行を listen 行として拾う", () => {
    expect(
      extractPortForRunnerOutput(
        "Starting development server at http://127.0.0.1:8001/",
        true
      )
    ).toBe(8001);
  });
});

describe("reduceDetectedPort — 次ポート決定", () => {
  it("knownPort: listen 行の実ポートに上書きする(#11 の再検出)", () => {
    // assumed port 3000 で起動 → 実際は 3001 に listen
    expect(
      reduceDetectedPort(3000, "- Local: http://localhost:3001", true)
    ).toBe(3001);
  });

  it("knownPort: 無関係な依存ポート行では上書きしない(デコイ耐性)", () => {
    expect(
      reduceDetectedPort(3000, "cache: redis://localhost:6379", true)
    ).toBe(3000);
  });

  it("非 knownPort: 最初に検出したポートを維持する(first-wins、last-wins 回帰を防ぐ)", () => {
    // 最初の実ポートを採用
    expect(reduceDetectedPort(0, "listening on http://localhost:4000", false)).toBe(
      4000
    );
    // 後続の無関係トークンでは 4000 から動かさない
    expect(
      reduceDetectedPort(4000, "Proxying /api -> http://localhost:9999", false)
    ).toBe(4000);
  });

  it("同一ポート・ポート無し行では現在値を維持する", () => {
    expect(reduceDetectedPort(5173, "  Local: http://localhost:5173/", true)).toBe(
      5173
    );
    expect(reduceDetectedPort(5173, "compiling...", true)).toBe(5173);
  });
});

describe("killGroup", () => {
  it("uses the platform process-tree shutdown path even when the leader has already exited", async () => {
    const proc = {
      pid: 12345,
      exitCode: 0,
      signalCode: null,
      kill: vi.fn(),
    } as unknown as ChildProcess;
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);

    try {
      await killGroup(proc, { graceMs: 0 });

      if (process.platform === "win32") {
        expect(killSpy).not.toHaveBeenCalled();
      } else {
        expect(killSpy).toHaveBeenCalledWith(-12345, "SIGTERM");
        expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
      }
      expect(proc.kill).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });
});

describe("detectRunnerFromFacts — desktop & mobile hybrid frameworks", () => {
  it("detects Tauri (Web UI) with Vite frontend as desktop platform", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ vite: "^6.0.0", "@tauri-apps/api": "^2.0.0" }, {}, { hasTauriConfig: true }),
      5180
    );
    expect(plan.framework).toBe("Tauri (Web UI)");
    expect(plan.platform).toBe("desktop");
    expect(plan.previewNote).toBeTruthy();
    expect(plan.knownPort).toBe(true);
    expect(plan.args).toContain("5180");
  });

  it("detects Electron (Renderer) with Vite frontend as desktop platform", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ vite: "^6.0.0", electron: "^33.0.0" }, {}, { hasElectronDep: true }),
      5181
    );
    expect(plan.framework).toBe("Electron (Renderer)");
    expect(plan.platform).toBe("desktop");
    expect(plan.previewNote).toBeTruthy();
    expect(plan.knownPort).toBe(true);
  });

  it("detects Expo (Web) as mobile platform", () => {
    const plan = detectRunnerFromFacts(
      nodeFacts({ expo: "^52.0.0", "react-native": "0.76.0" }, {}, { hasExpoDep: true }),
      5182
    );
    expect(plan.framework).toBe("Expo (Web)");
    expect(plan.platform).toBe("mobile");
    expect(plan.knownPort).toBe(true);
    expect(plan.args).toContain("--web");
    expect(plan.args).toContain("5182");
  });

  it("detects Capacitor and Ionic as mobile platform", () => {
    const cap = detectRunnerFromFacts(
      nodeFacts({ vite: "^6.0.0", "@capacitor/core": "^6.0.0" }, {}, { hasCapacitorConfig: true }),
      5183
    );
    expect(cap.framework).toBe("Capacitor");
    expect(cap.platform).toBe("mobile");
    expect(cap.previewNote).toBeTruthy();

    const ionic = detectRunnerFromFacts(
      nodeFacts({ vite: "^6.0.0", "@ionic/react": "^8.0.0" }, {}, { hasIonicConfig: true }),
      5184
    );
    expect(ionic.framework).toBe("Ionic");
    expect(ionic.platform).toBe("mobile");
  });

  it("detects Flutter (Web) from pubspec.yaml + web/ directory", () => {
    const root = mkdtempSync(join(tmpdir(), "uim-flutter-"));
    try {
      mkdirSync(join(root, "web"), { recursive: true });
      writeFileSync(
        join(root, "pubspec.yaml"),
        "name: demo\nflutter:\n  uses-material-design: true\n"
      );
      const plan = detectRunner(root, 5185);
      expect(plan.framework).toBe("Flutter (Web)");
      expect(plan.platform).toBe("mobile");
      expect(plan.command).toBe("flutter");
      expect(plan.args).toEqual([
        "run",
        "-d",
        "web-server",
        "--web-hostname",
        "127.0.0.1",
        "--web-port",
        "5185",
      ]);
      expect(plan.knownPort).toBe(true);
      expect(plan.previewNote).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("detectMonorepoApps", () => {
  function withTree(run: (root: string, outside: string) => void) {
    const base = mkdtempSync(join(tmpdir(), "uim-mono-"));
    const root = join(base, "repo");
    const outside = join(base, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    try {
      run(root, outside);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }

  const staticApp = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "<h1>app</h1>");
  };

  it("定番ディレクトリの 1 階層下から起動可能な候補だけを返す", () => {
    withTree((root) => {
      for (const group of ["apps", "packages", "services", "web", "frontend"]) {
        staticApp(join(root, group, "site"));
      }
      mkdirSync(join(root, "apps", "viteapp"));
      writeFileSync(
        join(root, "apps", "viteapp", "package.json"),
        JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "8" } })
      );
      mkdirSync(join(root, "packages", "lib-only"));
      writeFileSync(join(root, "apps", "README.md"), "file, not a directory");
      staticApp(join(root, "apps", "group", "too-deep"));
      staticApp(join(root, "other", "site"));

      const apps = detectMonorepoApps(root);

      expect(apps.map((a) => a.relPath)).toEqual([
        "apps/site",
        "apps/viteapp",
        "packages/site",
        "services/site",
        "web/site",
        "frontend/site",
      ]);
      expect(apps[1]).toEqual({
        name: "viteapp",
        relPath: "apps/viteapp",
        path: join(root, "apps", "viteapp"),
        framework: "Vite",
      });
    });
  });

  it(`候補は最大 ${SUBAPPS_MAX} 件`, () => {
    withTree((root) => {
      for (let i = 0; i < SUBAPPS_MAX + 4; i++) {
        staticApp(join(root, "apps", `a${String(i).padStart(2, "0")}`));
      }
      expect(detectMonorepoApps(root)).toHaveLength(SUBAPPS_MAX);
    });
  });

  it("隠しディレクトリと node_modules は候補にしない", () => {
    withTree((root) => {
      staticApp(join(root, "apps", ".hidden"));
      staticApp(join(root, "apps", "node_modules"));
      expect(detectMonorepoApps(root)).toEqual([]);
    });
  });

  it("monorepo でなければ空配列", () => {
    withTree((root) => {
      staticApp(root);
      expect(detectMonorepoApps(root)).toEqual([]);
    });
  });

  it.skipIf(process.platform === "win32")("root の外へ出る symlink は辿らない", () => {
    withTree((root, outside) => {
      staticApp(join(outside, "evil"));
      mkdirSync(join(root, "apps"));
      // サブアプリ自体の symlink と、定番ディレクトリごとの symlink
      symlinkSync(join(outside, "evil"), join(root, "apps", "evil"));
      symlinkSync(outside, join(root, "packages"));

      expect(detectMonorepoApps(root)).toEqual([]);
    });
  });

  it.skipIf(process.platform === "win32")(
    "サブアプリ内のファイルが root の外への symlink なら、リンク先を読んで判定しない",
    () => {
      withTree((root, outside) => {
        writeFileSync(
          join(outside, "package.json"),
          JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "8" } })
        );
        writeFileSync(join(outside, "index.html"), "<h1>outside</h1>");
        writeFileSync(join(outside, "main.go"), "package main\nfunc main() {}\n");
        writeFileSync(join(outside, "go.mod"), "module x\n");
        const link = (app: string, ...names: string[]) => {
          mkdirSync(join(root, "apps", app), { recursive: true });
          for (const name of names) {
            symlinkSync(join(outside, name), join(root, "apps", app, name));
          }
        };
        link("pkg", "package.json");
        link("html", "index.html");
        link("go", "go.mod", "main.go");

        expect(detectMonorepoApps(root)).toEqual([]);
      });
    }
  );

  it.skipIf(process.platform === "win32")("root の内側を指す symlink は読んで判定する", () => {
    withTree((root) => {
      mkdirSync(join(root, "shared"));
      writeFileSync(
        join(root, "shared", "package.json"),
        JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "8" } })
      );
      mkdirSync(join(root, "apps", "linked"), { recursive: true });
      symlinkSync(
        join(root, "shared", "package.json"),
        join(root, "apps", "linked", "package.json")
      );

      expect(detectMonorepoApps(root).map((a) => a.framework)).toEqual(["Vite"]);
    });
  });

  it.skipIf(process.platform === "win32")(
    "FIFO は読まずに飛ばし、書き手を待って止まらない",
    () => {
      withTree((root) => {
        const fifos = ["package.json", "index.html", "deno.json", "requirements.txt", "Gemfile"].map(
          (name, i) => {
            const dir = join(root, "apps", `fifo${i}`);
            mkdirSync(dir, { recursive: true });
            expect(spawnSync("mkfifo", [join(dir, name)]).status).toBe(0);
            return join(dir, name);
          }
        );
        // FIFO を指す symlink も同じ扱い
        mkdirSync(join(root, "apps", "fifolink"));
        symlinkSync(fifos[0], join(root, "apps", "fifolink", "package.json"));
        staticApp(join(root, "apps", "ok"));
        // 修正が外れて読みに行った場合もテストが固まらないよう、3 秒後に書き手を用意する
        const writer = spawn(
          "sh",
          ["-c", 'sleep 3; for f; do (while :; do echo "{}" > "$f"; sleep 0.1; done) & done; wait', "sh", ...fifos],
          { detached: true, stdio: "ignore" }
        );
        try {
          const started = Date.now();
          const apps = detectMonorepoApps(root);

          expect(Date.now() - started).toBeLessThan(2000);
          expect(apps.map((a) => a.relPath)).toEqual(["apps/ok"]);
        } finally {
          process.kill(-writer.pid!, "SIGKILL");
        }
      });
    },
    20_000
  );
});
