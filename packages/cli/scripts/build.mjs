import { chmodSync, copyFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";

const pkgDir = resolve(import.meta.dirname, "..");
const repoRoot = resolve(pkgDir, "../..");

const anthropicJson = readFileSync(resolve(repoRoot, "prices/anthropic.json"), "utf8");
const openaiJson = readFileSync(resolve(repoRoot, "prices/openai.json"), "utf8");
const localJson = readFileSync(resolve(repoRoot, "prices/local.json"), "utf8");
const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8"));

await build({
  entryPoints: [resolve(pkgDir, "src/cli.ts")],
  outfile: resolve(pkgDir, "dist/cli.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as __qwCreateRequire } from "node:module";\nconst require = __qwCreateRequire(import.meta.url);\n',
  },
  mainFields: ["module", "main"],
  external: ["node:sqlite"],
  define: {
    __QUOTAWARDEN_VERSION__: JSON.stringify(pkgJson.version),
    __BUNDLED_PRICES_ANTHROPIC__: JSON.stringify(anthropicJson),
    __BUNDLED_PRICES_OPENAI__: JSON.stringify(openaiJson),
    __BUNDLED_PRICES_LOCAL__: JSON.stringify(localJson),
  },
});

chmodSync(resolve(pkgDir, "dist/cli.js"), 0o755);
copyFileSync(resolve(repoRoot, "README.md"), resolve(pkgDir, "README.md"));
copyFileSync(resolve(repoRoot, "LICENSE"), resolve(pkgDir, "LICENSE"));
console.log("Built packages/cli/dist/cli.js");
