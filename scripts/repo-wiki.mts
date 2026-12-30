#!/usr/bin/env node
// Primary repo-wiki wrapper. Proxies to either the published @mfittko/repo-wiki
// npm package (default) or a pinned local source checkout when --source local or
// REPO_WIKI_SOURCE=local is set.
import { spawnSync } from "node:child_process";
import type { StdioOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { gitEnvNoDirOverrides } from "./loop/_repo-root-resolver.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "./lib/jq-output.mts";

// Pinned to the latest published release at the time this slice was opened.
export const REPO_WIKI_NPM_PACKAGE = "@mfittko/repo-wiki";
export const REPO_WIKI_NPM_VERSION = "0.2.6";
export const REPO_WIKI_MIN_NODE_MAJOR = 20;

export const REPO_WIKI_GIT_URL = "https://github.com/mfittko/repo-wiki.git";
export const REPO_WIKI_REF = "d7e772e3d702a75896a6f4eec574a4e4e5bfa6dd";
export const REPO_WIKI_LOCAL_MIN_NODE_MAJOR = 24;

const projectDir = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface RunOptions { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: StdioOptions; encoding?: BufferEncoding; allowNonZero?: boolean }
interface NpxInvocation { command: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }
type RunNpx = (invocation: NpxInvocation) => { status: number | null };

export function resolveRepoWikiConfigPath(projectRoot: string = projectDir()): string {
  return path.join(projectRoot, ".llmwiki", "config.json");
}

export function assertSupportedNodeVersion(version: string, floor: number, requirement: string): void {
  const major = Number.parseInt(String(version).split(".")[0] ?? "", 10);
  if (!Number.isInteger(major) || major < floor) {
    throw new Error(`${requirement}. Current runtime: ${version}`);
  }
}

export function assertConsumerConfigPresent({ projectRoot = projectDir() }: { projectRoot?: string } = {}): string {
  const resolvedConfigPath = resolveRepoWikiConfigPath(projectRoot);
  if (!existsSync(resolvedConfigPath)) {
    throw new Error(
      `Missing required repo-wiki config at ${path.relative(projectRoot, resolvedConfigPath) || resolvedConfigPath}.\n` +
      `This repository expects a checked-in \`.llmwiki/config.json\`. ` +
      `If you deleted it intentionally, restore it from git or regenerate it with \`repo-wiki init --repo .\`.`,
    );
  }
  return resolvedConfigPath;
}

export function buildNpxInvocation({
  packageName = REPO_WIKI_NPM_PACKAGE,
  version = REPO_WIKI_NPM_VERSION,
  passthroughArgs = [],
}: { packageName?: string; version?: string; passthroughArgs?: string[] } = {}): string[] {
  return ["npx", "--yes", `${packageName}@${version}`, ...passthroughArgs];
}

function run(command: string, args: string[], options: RunOptions = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? projectDir(),
    env: gitEnvNoDirOverrides({ ...process.env, ...options.env }),
    stdio: options.stdio ?? "inherit",
    encoding: options.encoding ?? "utf8",
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !options.allowNonZero) {
    const printable = [command, ...args].join(" ");
    throw new Error(`Command failed (${result.status ?? "unknown"}): ${printable}`);
  }

  return result;
}

function runNpxInvocation({
  command,
  args,
  cwd = projectDir(),
  env = process.env,
}: NpxInvocation = {} as NpxInvocation) { // cast: every caller passes command and args.
  return run(command, args, { cwd, env, stdio: "inherit", allowNonZero: true });
}

const VALID_REPO_WIKI_SOURCES = new Set(["npm", "local"]);

export function parseCliArgs(argv: string[]): { source: string; prepareOnly: boolean; passthroughArgs: string[] } {
  const args = Array.isArray(argv) ? [...argv] : [];
  const { values } = parseArgs({
    args,
    options: {
      source: { type: "string" },
    },
    strict: false,
  });

  const sourceEnv = process.env.REPO_WIKI_SOURCE;
  // cast: a bare `--source` gives `true`, which the set below rejects.
  const source = values.source as string || sourceEnv || "npm";
  if (!VALID_REPO_WIKI_SOURCES.has(source)) {
    throw new Error(`Unknown repo-wiki source "${source}". Valid sources: npm, local`);
  }

  const passthroughArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--source") {
      i++;
      continue;
    }
    if (a.startsWith("--source=")) continue;
    passthroughArgs.push(a);
  }

  if (passthroughArgs.length === 0 || passthroughArgs[0] === "help" || passthroughArgs[0] === "--help" || passthroughArgs[0] === "-h") {
    return { source, prepareOnly: false, passthroughArgs: ["--help"] };
  }

  if (passthroughArgs[0] === "prepare") {
    return { source, prepareOnly: true, passthroughArgs: [] };
  }

  return { source, prepareOnly: false, passthroughArgs };
}

export function resolveRepoWikiPaths(projectRoot: string = projectDir(), ref: string = REPO_WIKI_REF) {
  const baseDir = path.join(projectRoot, ".tmp", "repo-wiki", ref);
  const sourceDir = path.join(baseDir, "source");
  const cliPath = path.join(sourceDir, "dist", "bin", "repo-wiki.js");
  const buildStampPath = path.join(baseDir, "build-stamp.json");
  return { projectRoot, baseDir, sourceDir, cliPath, buildStampPath };
}

async function readBuildStamp(buildStampPath: string): Promise<any> {
  try {
    return JSON.parse(await readFile(buildStampPath, "utf8"));
  } catch {
    return null;
  }
}

async function writeBuildStamp(buildStampPath: string) {
  await writeFile(buildStampPath, JSON.stringify({ ref: REPO_WIKI_REF }, null, 2) + "\n", "utf8");
}

export async function ensureRepoWikiPrepared(projectRoot: string = projectDir()) {
  assertSupportedNodeVersion(
    process.versions.node,
    REPO_WIKI_LOCAL_MIN_NODE_MAJOR,
    `repo-wiki local helper requires Node.js ${REPO_WIKI_LOCAL_MIN_NODE_MAJOR}+ because repo-wiki itself requires Node.js ${REPO_WIKI_LOCAL_MIN_NODE_MAJOR}+`,
  );
  const { baseDir, sourceDir, cliPath, buildStampPath } = resolveRepoWikiPaths(projectRoot);
  await mkdir(baseDir, { recursive: true });

  let currentHead: string | null = null;
  try {
    run("git", ["-C", sourceDir, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
    currentHead = run("git", ["-C", sourceDir, "rev-parse", "HEAD"], { stdio: "pipe" }).stdout.trim();
  } catch {
    run("git", ["clone", REPO_WIKI_GIT_URL, sourceDir], { cwd: baseDir });
  }

  if (currentHead !== REPO_WIKI_REF) {
    run("git", ["-C", sourceDir, "fetch", "origin", REPO_WIKI_REF, "--depth", "1"]);
    run("git", ["-C", sourceDir, "checkout", "--force", REPO_WIKI_REF]);
  }

  let built = (await readBuildStamp(buildStampPath))?.ref === REPO_WIKI_REF;
  if (built) {
    try {
      run(process.execPath, [cliPath, "--help"], { stdio: "ignore" });
    } catch {
      built = false;
    }
  }
  if (!built) {
    run("npm", ["install", "--silent"], { cwd: sourceDir });
    run("npm", ["run", "build", "--silent"], { cwd: sourceDir });
    await writeBuildStamp(buildStampPath);
  }

  return resolveRepoWikiPaths(projectRoot);
}

async function runRepoWikiNpm(passthroughArgs: string[], projectRoot: string, { runNpx = runNpxInvocation }: { runNpx?: RunNpx } = {}) {
  assertSupportedNodeVersion(
    process.versions.node,
    REPO_WIKI_MIN_NODE_MAJOR,
    `repo-wiki npm wrapper requires Node.js ${REPO_WIKI_MIN_NODE_MAJOR}+`,
  );
  assertConsumerConfigPresent({ projectRoot });
  const invocation = buildNpxInvocation({ passthroughArgs });
  const result = runNpx({ command: invocation[0], args: invocation.slice(1), cwd: projectRoot });

  if (result.status !== 0) {
    return { ok: false, status: result.status ?? 1, source: "npm", invocation };
  }
  return { ok: true, status: 0, source: "npm", invocation };
}

async function _runRepoWikiLocal(passthroughArgs: string[], projectRoot: string) {
  const { cliPath } = await ensureRepoWikiPrepared(projectRoot);
  const result = spawnSync(process.execPath, [cliPath, ...passthroughArgs], {
    cwd: projectRoot,
    env: gitEnvNoDirOverrides(),
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    return { ok: false, status: result.status ?? 1, source: "local", cliPath };
  }
  return { ok: true, status: 0, source: "local", cliPath };
}

// Composable entry point: returns a structured result instead of calling
// process.exit so importers can reuse this wrapper without terminating the host
// process. The direct-run block below owns the process-level exit-code mapping.

export async function runRepoWiki(argv: string[], projectRoot: string = projectDir(), { runNpx = runNpxInvocation }: { runNpx?: RunNpx } = {}) {
  const { source, prepareOnly, passthroughArgs } = parseCliArgs(argv);

  if (source === "local") {
    if (prepareOnly) {
      const { cliPath } = await ensureRepoWikiPrepared(projectRoot);
      return { ok: true, status: 0, source: "local", prepared: true, cliPath };
    }
    return _runRepoWikiLocal(passthroughArgs, projectRoot);
  }

  if (prepareOnly) {
    // prepare is meaningless for the npm source; treat as help.
    return runRepoWikiNpm(["--help"], projectRoot, { runNpx });
  }
  return runRepoWikiNpm(passthroughArgs, projectRoot, { runNpx });
}

// Every argument, --help too, goes to repo-wiki, which writes to the inherited streams.
interface Options extends OutputOptions {
  argv: string[];
}

interface Seams {
  runNpx?: RunNpx;
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof runRepoWiki>>, Seams> = {
  usage: "",
  parse: (argv) => ({ argv }),
  operate: ({ argv }, { runNpx }) => runRepoWiki(argv, undefined, { runNpx }),
  formatError: (error) => (error instanceof Error ? error.message : String(error)),
  render: () => "",
  exitCode: (result) => (result.ok ? 0 : result.status),
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
