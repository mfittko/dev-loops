#!/usr/bin/env node
// Writes the publishable trees <outDir>/dev-loops and <outDir>/core; npm pack and npm publish run there.
// `.mts` sources become `.mjs`, every other file is copied. The optional repo argument lets tests build a fixture.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { isDirectCliRun } from "../lib/direct-run.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = "usage: build-packages.mjs <outDir> [repoDir]";

function buildPackages(out: string, repo: string) {
  // Git hooks set these, and they override cwd.
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, env, encoding: "utf8", maxBuffer: 1 << 28, timeout: 60_000 }).split("\0");

  const packages = [["dev-loops", ""], ["core", "packages/core/"]].map(([name, dir]) => {
    const from = path.join(repo, dir!);
    const { files: entries }: { files: string[] } = JSON.parse(readFileSync(path.join(from, "package.json"), "utf8"));
    // The `files` entries without their globs, plus what npm always packs; npm pack applies the globs again.
    const tops = [...entries.map((entry) => entry.replace(/\/?\*.*$|\/$/, "")), "package.json", "README.md", "LICENSE"];
    const files = tracked.filter((file) => file.startsWith(dir!)).map((file) => file.slice(dir!.length))
      // A `.d.mts` declaration types a `.mjs` file for this repo only: it has no build output, and npm packs none.
      .filter((file) => tops.some((top) => file === top || file.startsWith(`${top}/`)) && !file.endsWith(".d.mts"));
    return { dir: dir!, from, files, target: path.join(out, name!) };
  });

  const moved = packages.flatMap(({ dir, files }) => files.filter((file) => file.endsWith(".mts")).map((file) => dir + file));
  // A path that names a moved file gets `.mjs`; any other `.mts` text stays.
  const renamePaths = (text: string) => text.replace(/[\w./-]*[\w-]\.mts\b/g, (found) => {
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
}

interface Args extends OutputOptions {
  outDir?: string;
  repoDir?: string;
}

const SHELL: CommandShell<Args, void> = {
  usage: `${USAGE}\n`,
  parse: (argv) => {
    if (argv.some((arg) => arg === "--help" || arg === "-h")) return { help: true };
    const unknown = argv.find((arg) => arg.startsWith("-"));
    if (unknown !== undefined) throw new Error(`Unknown argument: ${unknown}\n${USAGE}`);
    const [outDir, repoDir] = argv;
    if (!outDir) throw new Error(USAGE);
    return { outDir, repoDir };
  },
  formatArgumentError: (error) => (error as Error).message,
  operate: ({ outDir, repoDir }) => buildPackages(path.resolve(outDir!), path.resolve(repoDir ?? path.join(import.meta.dirname, "../.."))),
  // The build writes no result.
  render: () => "",
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
