#!/usr/bin/env node
/**
 * Help-safety lint: runs every CLI script under scripts/controller, scripts/github, scripts/loop,
 * scripts/projects and scripts/refine with `--help`. Each run must exit 0, print a first stdout line that starts with
 * `Usage:`, call no `gh`, leave `git status --porcelain` unchanged, finish within the timeout and
 * name every option that the script declares to `parseArgs`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveScriptPath } from "../lib/command-routes.mts";
import { isDirectCliRun } from "../_core-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions, type Sink } from "../lib/jq-output.mts";
import { collectReport, REPORT_SHELL, type Report } from "../lib/report-shell.mts";
import { gitEnvNoDirOverrides } from "../loop/_repo-root-resolver.mts";

const SCRIPT_DIRS = Object.freeze(["scripts/controller", "scripts/github", "scripts/loop", "scripts/projects", "scripts/refine"]);
// shortcut: the flag check sees only options declared to `parseArgs` of `node:util` during `--help`. A script
// that prints its help first passes unchecked, also one that changes to that order. Upgrade when such a flag ships.
const PRELOAD = "./_record-parse-args.mts";

/** Non-`_` files that are library modules with no CLI. */
export const LIBRARY_MODULES = Object.freeze([
  "scripts/controller/coordinator-run.mjs",
  "scripts/controller/lock.mjs",
  "scripts/controller/loop.mjs",
  "scripts/controller/merge-order.mjs",
  "scripts/controller/store.mjs",
  "scripts/github/build-adjacent-bundle.mjs",
  "scripts/github/head-declared-keys-schema.mjs",
  "scripts/github/observe-head-ci.mjs",
  "scripts/github/record-dispatch-prompt-layout.mjs",
  "scripts/loop/adr-waiver-markers.mjs",
  "scripts/loop/check-shell-slug-injection.mjs",
  "scripts/loop/docs-grill-contract.mjs",
  "scripts/loop/early-surface-checks.mjs",
  "scripts/loop/gate-runbook.mjs",
  "scripts/loop/implementation-brief.mjs",
  "scripts/loop/resolve-human-merge-only.mjs",
  "scripts/loop/sanctioned-commands.mjs",
  "scripts/loop/standing-authorization.mjs",
  "scripts/loop/ui-designer-review-contract.mjs",
  "scripts/loop/ui-review-capture.mjs",
  "scripts/loop/usability-driver.mjs",
]);

/** A failed check: its name, its detail and its own recovery. */
type Failure = [string, string, string?];

const DEFAULT_TIMEOUT_MS = 30_000;
const RECOVERY = "Recovery: add an early `--help` branch that prints `USAGE` and exits 0, or add a library module to LIBRARY_MODULES in scripts/docs/lint-command-usage.mjs.";

/** Lists the CLI candidates (non-`_` `.mjs` or `.mts` files, not libraries) in the script dirs, sorted by path. A library entry names the `.mjs` path. */
export function listHelpScripts({ root, libraries = LIBRARY_MODULES }: { root: string; libraries?: readonly string[] }) {
  const listed = new Set(libraries);
  const found: string[] = [];
  for (const dir of SCRIPT_DIRS) {
    const abs = path.join(root, dir);
    if (!existsSync(abs)) continue;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isFile() && /\.m[jt]s$/.test(entry.name) && !entry.name.startsWith("_") && !listed.has(rel.replace(/\.mts$/, ".mjs"))) found.push(rel);
    }
  }
  return found.sort();
}

function gitStatus(root: string) {
  // Ambient git variables (set inside git hooks) would make git read another repository.
  const result = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", timeout: DEFAULT_TIMEOUT_MS, env: gitEnvNoDirOverrides() });
  if (result.status !== 0) throw new Error(`git status --porcelain failed in ${root}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

/**
 * Runs `--help` for one script and returns `{ stdout, failures }`, where `failures` holds the failed checks as `[check, detail, recovery?]` tuples.
 * `ghStub` is a directory whose `gh` records each call in the file named by GH_STUB_LOG.
 */
function checkScript({ root, rel, ghStub, ghLog, optionLog, timeoutMs }: { root: string; rel: string; ghStub: string; ghLog: string; optionLog: string; timeoutMs: number }) {
  writeFileSync(ghLog, "");
  writeFileSync(optionLog, "");
  const before = gitStatus(root);
  // `node`, as the router starts it: under Bun the preload records nothing.
  const result = spawnSync("node", [`--import=${new URL(PRELOAD, import.meta.url).href}`, path.join(root, rel), "--help"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    env: { ...process.env, PATH: `${ghStub}${path.delimiter}${process.env.PATH ?? ""}`, GH_STUB_LOG: ghLog, PARSE_ARGS_LOG: optionLog },
  });
  const failures: Failure[] = [];
  // A spawn error of node carries a `code`.
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    failures.push(["timeout", `--help did not finish within ${timeoutMs} ms`]);
  } else {
    if (result.error || result.status !== 0) failures.push(["help-exit", `--help exited ${result.error?.message ?? result.status ?? result.signal}`]);
    else if (!(result.stdout.split("\n")[0] ?? "").startsWith("Usage:")) failures.push(["usage-line", "the first stdout line does not start with `Usage:`"]);
  }
  // A failed run prints no full help text, so its flags are not comparable.
  if (!result.error && result.status === 0) {
    const named = new Set(result.stdout.match(/--[A-Za-z0-9][\w-]*/g));
    for (const name of new Set(readFileSync(optionLog, "utf8").split("\n"))) {
      if (name && name !== "help" && !named.has(`--${name}`)) failures.push(["undocumented-flag", `the parser declares --${name} and --help does not name it`, "Recovery: name the flag in the usage text, or remove it from the parser."]);
    }
  }
  if (readFileSync(ghLog, "utf8").trim()) failures.push(["gh-call", "--help called `gh`"]);
  if (gitStatus(root) !== before) failures.push(["git-status", "--help changed `git status --porcelain`"]);
  return { stdout: result.stdout ?? "", failures };
}

/** Sweeps `--help` over every CLI script. `lines` holds one failure line per stale library entry or failed check. */
export function sweepHelp({ root, libraries = LIBRARY_MODULES, timeoutMs = DEFAULT_TIMEOUT_MS }: { root: string; libraries?: readonly string[]; timeoutMs?: number }) {
  const lines: string[] = [];
  for (const entry of libraries) {
    if (!existsSync(resolveScriptPath(entry, root))) lines.push(`${entry}: stale library entry, the file does not exist. Recovery: remove the entry from LIBRARY_MODULES in scripts/docs/lint-command-usage.mjs.`);
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), "command-usage-"));
  try {
    const ghStub = path.join(tmp, "bin");
    const ghLog = path.join(tmp, "gh.log");
    const optionLog = path.join(tmp, "options.log");
    mkdirSync(ghStub);
    writeFileSync(path.join(ghStub, "gh"), '#!/bin/sh\necho "gh $*" >> "$GH_STUB_LOG"\nexit 1\n');
    chmodSync(path.join(ghStub, "gh"), 0o755);
    const results = listHelpScripts({ root, libraries }).map((rel) => ({ rel, ...checkScript({ root, rel, ghStub, ghLog, optionLog, timeoutMs }) }));
    for (const { rel, failures } of results) {
      for (const [check, detail, recovery = RECOVERY] of failures) lines.push(`${rel}: ${check}: ${detail}. ${recovery}`);
    }
    return { lines, results };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Writes the report of the sweep and returns the exit code. */
export function run({ root, out, libraries = LIBRARY_MODULES, timeoutMs = DEFAULT_TIMEOUT_MS }: { root: string; out: Sink; libraries?: readonly string[]; timeoutMs?: number }) {
  const { lines, results } = sweepHelp({ root, libraries, timeoutMs });
  if (lines.length) out.write(`Command usage lint failed:\n${lines.join("\n")}\n`);
  else out.write(`Command usage lint passed: ${results.length} scripts answer --help with a Usage: line.\n`);
  return lines.length ? 1 : 0;
}

const SHELL: CommandShell<OutputOptions, Report> = {
  ...REPORT_SHELL,
  usage: "Usage: node scripts/docs/lint-command-usage.mts\nRun every command with --help and check its help text; exit 1 on a failed check.\n",
  operate: () => collectReport((out) => run({ root: fileURLToPath(new URL("../../", import.meta.url)), out })),
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
