#!/usr/bin/env node
/**
 * Headless read-only dev-loop info smoke.
 *
 * Exercises a read-only dev-loop info path non-interactively (no LLM, no interactive session,
 * no `@earendil-works/pi-*`), so CI / the Docker image can verify the headless info surface.
 * Parallel to the Pi Docker smoke (dual-harness). Exits 0 on success.
 *
 * Default: `dev-loops status` — a fully offline readiness snapshot that needs no GitHub auth
 * (it reports "needs setup" rather than failing), so it is safe in a hermetic CI verify job.
 *
 * `--loop-info --issue <n>` (or `--pr <n>`) additionally runs `dev-loops loop info`, which
 * queries GitHub and therefore needs read access (a token / `gh` auth). Opt-in: skipped by
 * default so the smoke stays secret-free.
 *
 * Usage: node scripts/claude/headless-info-smoke.mjs [--loop-info --issue <n> | --pr <n>]
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseCliTokens } from "../_cli-primitives.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { formatCliError } from "../lib/format-cli-error.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const OPTIONS: Record<string, OptionSpec> = {
  "loop-info": { type: "boolean", inline: "refuse" },
  issue: { type: "string" },
  pr: { type: "string" },
};

interface Args extends OutputOptions {
  loopInfo: boolean;
  issue?: string;
  pr?: string;
}

function parseCliArgs(argv: string[]): Args {
  // No `--help`: the command has none and refuses it.
  const { values } = parseCliTokens(argv, OPTIONS);
  const opts: Args = { loopInfo: values.has("loop-info"), issue: values.get("issue"), pr: values.get("pr") };
  if (opts.issue != null && opts.pr != null) {
    throw new Error("--issue and --pr are mutually exclusive");
  }
  return opts;
}

interface Smoke {
  status: number | null;
  stderr: string;
}

const smokeFailure = (message: string, { status, stderr }: Smoke) => Object.assign(new Error(message), { smoke: { status, stderr } });
const smokeOf = (error: unknown) => (error instanceof Error ? (error as Error & { smoke?: Smoke }).smoke : undefined);

function runDevLoops(cliEntry: string, repoRoot: string, args: string[]) {
  return spawnSync(process.execPath, [cliEntry, ...args], { cwd: repoRoot, encoding: "utf8" });
}

function operate(opts: Args) {
  const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const cliEntry = path.join(repoRoot, "cli", "index.mjs");

  // Offline, secret-free read-only info path — the CI/Docker smoke.
  const statusRes = runDevLoops(cliEntry, repoRoot, ["status"]);
  if (statusRes.status !== 0) throw smokeFailure("headless `dev-loops status` smoke failed", statusRes);
  let text = statusRes.stdout;

  // Opt-in GitHub-backed info path (needs read access; not run by the hermetic CI smoke).
  if (opts.loopInfo) {
    if (opts.issue == null && opts.pr == null) {
      throw new Error("--loop-info requires an explicit --issue <n> or --pr <n> target");
    }
    const target = opts.pr ? ["--pr", String(opts.pr)] : ["--issue", String(opts.issue)];
    const infoRes = runDevLoops(cliEntry, repoRoot, ["loop", "info", ...target]);
    if (infoRes.status !== 0) throw smokeFailure("headless `dev-loops loop info` smoke failed (needs GitHub read access)", infoRes);
    text += infoRes.stdout;
  }

  return { text: `${text}${JSON.stringify({ ok: true, smoke: "headless-info", loopInfo: opts.loopInfo })}\n` };
}

function argumentError(error: unknown) {
  // The parser throws only Error.
  const flag = /^Missing value for (--\S+)$/.exec((error as Error).message)?.[1];
  return flag ? JSON.stringify({ ok: false, error: `${flag} requires a value` }) : formatCliError(error);
}

const SHELL: CommandShell<Args, ReturnType<typeof operate>> = {
  usage: "",
  parse: parseCliArgs,
  operate,
  render: ({ text }) => text,
  formatArgumentError: argumentError,
  // smokeOf returns a value only for an Error, so the cast holds.
  formatError: (error) => (smokeOf(error) ? JSON.stringify({ ok: false, error: (error as Error).message, ...smokeOf(error) }) : formatCliError(error)),
  errorExit: (error) => smokeOf(error)?.status ?? 1,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
