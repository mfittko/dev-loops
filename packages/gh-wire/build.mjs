#!/usr/bin/env node
// Builds the publishable package into <packageDir>/dist; npm pack and npm publish run only there.
// The optional argument lets the package tests build a copy.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const packageDir = path.resolve(process.argv[2] || import.meta.dirname);
// Read src before the delete, so a wrong directory throws and keeps its dist.
const sources = readdirSync(path.join(packageDir, "src"), { recursive: true })
  .filter((file) => file.endsWith(".ts"))
  .sort()
  .map((file) => path.join("src", file));
const dist = path.join(packageDir, "dist");
rmSync(dist, { recursive: true, force: true });
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const result = spawnSync(process.execPath, [
  tsc,
  "--strict",
  "--erasableSyntaxOnly",
  "--verbatimModuleSyntax",
  "--noEmitOnError",
  "--declaration",
  "--rewriteRelativeImportExtensions",
  "--module", "nodenext",
  "--target", "es2023",
  "--rootDir", "src",
  "--outDir", "dist",
  ...sources,
], { cwd: packageDir, stdio: "inherit", timeout: 120_000 });

if (result.status !== 0) {
  console.error(`gh-wire build failed: ${result.error?.message ?? "fix the tsc errors above and build again"}`);
  process.exit(1);
}

const { private: _private, ...manifest } = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
manifest.exports = { ".": { types: "./index.d.ts", default: "./index.js" } };
writeFileSync(path.join(dist, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
