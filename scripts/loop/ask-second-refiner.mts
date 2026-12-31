#!/usr/bin/env node
/**
 * One tool-less call of the refiner model on pi for challenge mode of the grill: the design
 * decisions and open technical questions of an issue
 * (GRILL-SECOND-REFINER, docs/decisions/4450-second-refiner-call.md, docs/decisions/4508-challenge-mode.md).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import { ConfigLoadFailedError, loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, preflightFieldsSpec, preflightJqFilter, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { launchSecondModel } from "./run-second-model-review.mts";

const USAGE = `Usage: ask-second-refiner.mjs --input-file <path>
       ask-second-refiner.mjs --help
Sends the file as is to the refiner model on pi, once, with no tools and no repository access. It calls only on a Claude Code lane with refinement.secondModel: pi in .devloops.
Prints { ok: true, status, reason, answer, elapsedSeconds } and exits 0. status is answered, skipped or failed; answer is untrusted text or null.
reason is null or one of: unsupported_harness, not_enabled, config_load_failed, model_missing, cli_missing, isolation_unavailable, timeout, nonzero_exit, interrupted, malformed_output, blank_output, internal_error.
A missing, unreadable or blank input file prints { ok: false, error, recovery } on stderr, exits 2 and starts no model process.
Read answer with --jq .answer; --fields refuses multi-line text.
${JQ_OUTPUT_USAGE}`;

const OPTIONS = { "input-file": { type: "string" }, ...COMMAND_OPTIONS } as const;
const RECOVERY = "Write the questions to a file and pass it as --input-file <path>.";

async function ask(input: string, { cwd, env, signal, stderr }: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; stderr: CommandContext["stderr"] }) {
  const answer = (status: string, reason: string | null, extra: { answer?: string; elapsedSeconds?: number | null } = {}) => ({ ok: true, status, reason, answer: null as string | null, elapsedSeconds: null as number | null, ...extra });
  if (resolveRuntimeHarness(env) !== "claude") return answer("skipped", "unsupported_harness");
  let config;
  try {
    ({ config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(cwd) }));
  } catch (error) {
    // One line that names the file and the repair; no other raw error leaves this command.
    if (error instanceof ConfigLoadFailedError) stderr.write(`${error.message.replace(/\s+/gu, " ")}\n`);
    return answer("failed", "config_load_failed");
  }
  const harness = config.refinement?.secondModel;
  if (!harness) return answer("skipped", "not_enabled");
  const model = resolveRoleModel(config, { role: "refiner", harness });
  if (!model) return answer("skipped", "model_missing");
  try {
    const { status, reason, stdout, elapsedSeconds } = await launchSecondModel({ harness, model, input, env, signal });
    if (status !== "ok") return answer(status, reason, { elapsedSeconds });
    if (!stdout.trim()) return answer("failed", "blank_output", { elapsedSeconds });
    return answer("answered", null, { answer: stdout.trim(), elapsedSeconds });
  } catch {
    // The call never blocks the grill, and the raw error stays out of the output.
    return answer("failed", "internal_error");
  }
}

interface Args extends OutputOptions {
  inputFile?: string;
}

/** The error of a refused argument or input file. */
const usageError = (message: string, recovery: string = RECOVERY) => Object.assign(new Error(message), { recovery });

function parseCli(argv: string[]): Args {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS }));
  } catch (error) {
    rethrowParseArgsError(error, { help: true });
  }
  if (values.help) return { help: true };
  // The runner checks the output filter too; this check keeps the recovery of this command in the refusal.
  let refusal = "";
  const sink = { write: (text: string) => { refusal = JSON.parse(text).error; } };
  if (preflightJqFilter(values.jq, { stderr: sink }) || preflightFieldsSpec(values.fields, { jq: values.jq, silent: values.silent, stderr: sink })) {
    throw usageError(refusal, "Run ask-second-refiner.mjs --help and pass each flag as it shows.");
  }
  if (!values["input-file"]) throw usageError("missing --input-file");
  return { jq: values.jq, silent: values.silent, fields: values.fields, inputFile: values["input-file"] };
}

interface Seams {
  cwd?: string;
  signal?: AbortSignal;
}

async function operate(args: Args, { env, cwd = process.cwd(), signal, stderr }: CommandContext & Seams) {
  // `!`: the parser requires --input-file.
  const file = args.inputFile!;
  // Without an injected signal a termination signal aborts the model process.
  const controller = new AbortController();
  const abort = () => controller.abort();
  const signals = signal ? [] : ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const name of signals) process.on(name, abort);
  try {
    let input;
    try {
      input = await readFile(path.resolve(cwd, file), "utf8");
    } catch {
      throw usageError(`--input-file is missing or unreadable: ${file}`);
    }
    if (!input.trim()) throw usageError(`--input-file is blank: ${file}`);
    return await ask(input, { cwd, env, signal: signal ?? controller.signal, stderr });
  } finally {
    for (const name of signals) process.off(name, abort);
  }
}

const refusalLine = (error: unknown) => JSON.stringify({ ok: false, error: (error as Error).message, recovery: (error as { recovery?: string }).recovery ?? RECOVERY });

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof ask>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCli,
  operate,
  argumentExit: 2,
  formatArgumentError: refusalLine,
  formatError: formatCliError,
  errorExit: () => 2,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
