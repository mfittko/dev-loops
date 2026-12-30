#!/usr/bin/env node
/**
 * One tool-less call of the refiner model on pi for challenge mode of the grill: the design
 * decisions and open technical questions of an issue
 * (GRILL-SECOND-REFINER, docs/decisions/4450-second-refiner-call.md, docs/decisions/4508-challenge-mode.md).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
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

const OPTIONS = { "input-file": { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS };
const RECOVERY = "Write the questions to a file and pass it as --input-file <path>.";

async function ask(input, { cwd, env, signal }) {
  const answer = (status, reason, extra = {}) => ({ ok: true, status, reason, answer: null, elapsedSeconds: null, ...extra });
  if (resolveRuntimeHarness(env) !== "claude") return answer("skipped", "unsupported_harness");
  let config;
  try {
    ({ config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(cwd) }));
  } catch {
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

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env, signal = new AbortController().signal, stdout = process.stdout, stderr = process.stderr } = {}) {
  const refuse = (error, recovery = RECOVERY) => {
    stderr.write(`${JSON.stringify({ ok: false, error, recovery })}\n`);
    return 2;
  };
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS }));
  } catch (error) {
    return refuse(error.message);
  }
  if (values.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const { jq, silent, fields } = values;
  // Refuse a bad output filter before the model call, not after it.
  let refusal;
  const sink = { write: (text) => { refusal = JSON.parse(text).error; } };
  if (preflightJqFilter(jq, { stderr: sink }) || preflightFieldsSpec(fields, { jq, silent, stderr: sink })) return refuse(refusal, "Run ask-second-refiner.mjs --help and pass each flag as it shows.");
  const file = values["input-file"];
  if (!file) return refuse("missing --input-file");
  let input;
  try {
    input = await readFile(path.resolve(cwd, file), "utf8");
  } catch {
    return refuse(`--input-file is missing or unreadable: ${file}`);
  }
  if (!input.trim()) return refuse(`--input-file is blank: ${file}`);
  const result = await ask(input, { cwd, env, signal });
  return emitResult(result, { jq, silent, fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => controller.abort());
  try {
    process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
  } catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 2;
  }
}
