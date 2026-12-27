#!/usr/bin/env node
// Writes the publishable trees <outDir>/dev-loops and <outDir>/core; npm pack and npm publish run there.
// `.mts` sources become `.mjs`, every other file is copied. The optional repo argument lets tests build a fixture.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [outArg, repoArg] = process.argv.slice(2);
if (!outArg) throw new Error("usage: build-packages.mjs <outDir> [repoDir]");
const out = path.resolve(outArg);
const repo = path.resolve(repoArg ?? path.join(import.meta.dirname, "../.."));
// Git hooks set these, and they override cwd.
const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, env, encoding: "utf8", maxBuffer: 1 << 28, timeout: 60_000 }).split("\0");

const packages = [["dev-loops", ""], ["core", "packages/core/"]].map(([name, dir]) => {
  const from = path.join(repo, dir);
  const { files: entries } = JSON.parse(readFileSync(path.join(from, "package.json"), "utf8"));
  // The `files` entries without their globs, plus what npm always packs; npm pack applies the globs again.
  const tops = [...entries.map((entry) => entry.replace(/\/?\*.*$|\/$/, "")), "package.json", "README.md", "LICENSE"];
  const files = tracked.filter((file) => file.startsWith(dir)).map((file) => file.slice(dir.length))
    .filter((file) => tops.some((top) => file === top || file.startsWith(`${top}/`)));
  return { dir, from, files, target: path.join(out, name) };
});

const moved = packages.flatMap(({ dir, files }) => files.filter((file) => file.endsWith(".mts")).map((file) => dir + file));
// A path that names a moved file gets `.mjs`; any other `.mts` text stays.
const renamePaths = (text) => text.replace(/[\w./-]*[\w-]\.mts\b/g, (found) => {
  const tail = found.replace(/^(?:\.{0,2}\/)+/, "");
  // shortcut: a bare file name matches any moved file of that name; compare full paths if a false match appears.
  return moved.some((file) => file === tail || file.endsWith(`/${tail}`)) ? found.replace(/mts$/, "mjs") : found;
});

mkdirSync(out, { recursive: true });
for (const { from, files, target } of packages) {
  mkdirSync(target); // fails on an old output, which could hold stale files
  const sources = files.filter((file) => file.endsWith(".mts"));
  if (sources.length > 0) {
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "--noCheck", "--verbatimModuleSyntax",
      "--rewriteRelativeImportExtensions", "--module", "nodenext", "--target", "es2023",
      "--rootDir", ".", "--outDir", target, ...sources], { cwd: from, stdio: "inherit", timeout: 300_000 });
  }
  for (const file of files) {
    const built = path.join(target, file.replace(/\.mts$/, ".mjs"));
    if (!file.endsWith(".mts")) {
      mkdirSync(path.dirname(built), { recursive: true });
      cpSync(path.join(from, file), built);
    }
    if (moved.length === 0 || !/\.(mts|mjs|cjs|js|ts|json)$/.test(file)) continue;
    const text = readFileSync(built, "utf8");
    const next = renamePaths(text);
    if (next !== text) writeFileSync(built, next);
  }
}
