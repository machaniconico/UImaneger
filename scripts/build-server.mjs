import { build } from "esbuild";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "dist-server");

// Keep import.meta.url one level below the assets, just like server/lib/.
// env.ts also uses this depth to locate the repository's .env.
await build({
  absWorkingDir: root,
  entryPoints: ["server/index.ts"],
  outfile: "dist-server/lib/server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "info",
});

for (const asset of ["inspector-client.js", "static-server.mjs"]) {
  await copyFile(join(root, "server", asset), join(out, asset));
}
// createRequire(import.meta.url)("typescript") resolves at runtime, outside esbuild.
const compiler = join("node_modules", "typescript");
await mkdir(join(out, compiler, "lib"), { recursive: true });
for (const file of ["package.json", "lib/typescript.js"]) {
  await copyFile(join(root, compiler, file), join(out, compiler, file));
}

await writeFile(join(out, "index.mjs"), 'import "./lib/server.mjs";\n');
