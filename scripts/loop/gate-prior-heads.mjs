#!/usr/bin/env node
/**
 * Read-only: print the prior heads of one gate on one PR, so the gate coordinator derives PREV and PRIORS
 * from the closed-round ledgers instead of from dispatch arguments (GATE-EXEC-GATE-COORDINATOR).
 */
import { parseArgs } from "node:util";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";
import { OUT_OF_BAND_WRITE } from "../github/_gate-artifact-seal.mjs";
import { readClosedPriorRoundLogs } from "../github/write-gate-context.mjs";
import { resolveGateArtifactTmpRoot } from "./_repo-root-resolver.mjs";

const USAGE = `Usage: dev-loops gate prior-heads --repo <owner/name> --pr <n> --gate <gate> --head-sha <sha> [--tmp-root <path>]
Print the heads of the closed rounds (clean or findings_present ledgers) of this gate on this PR, other than --head-sha, oldest first.
A head with no closed ledger (an unreviewed fix head, a blocked round) is never listed. The gate's first round prints an empty list.
Read-only: no GitHub call.
  --tmp-root <path>  Ledger root (default: the main-anchored tmp root)
Output (stdout, JSON): { "ok": true, "priorHeads": ["<full sha>", ...] }
A sealed ledger that fails its seal refuses (stderr, JSON, exit 1) with ok: false and a recovery.
Argument error (stderr, text, exit 1): the error message and this usage, with no JSON envelope
  -h, --help         Print this usage
${JQ_OUTPUT_USAGE}`.trim();
const parseError = buildParseError(USAGE);

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd() } = {}) {
  try {
    const { values } = parseArgs({ args: argv, options: { help: { type: "boolean", short: "h" }, repo: { type: "string" }, pr: { type: "string" }, gate: { type: "string" }, "head-sha": { type: "string" }, "tmp-root": { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS }, strict: true });
    if (values.help) { stdout.write(`${USAGE}\n`); return 0; }
    for (const key of ["repo", "pr", "gate", "head-sha"]) if (!values[key]) throw parseError(`--${key} is required`);
    if (!/^[1-9]\d*$/u.test(values.pr)) throw parseError("--pr must be a positive integer");
    if (!/^[^/\\\s]+\/[^/\\\s]+$/u.test(values.repo) || values.repo.split("/").some((s) => s === "." || s === "..")) throw parseError("--repo must be <owner/name>");
    if (!["draft_gate", "pre_approval_gate", "review"].includes(values.gate)) throw parseError("--gate must be draft_gate, pre_approval_gate or review");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(values["head-sha"])) throw parseError("--head-sha must be a full 40 or 64 hex character sha");
    const tmpRoot =path.resolve(cwd, values["tmp-root"] ?? resolveGateArtifactTmpRoot(cwd));
    let logs;
    try {
      logs = await readClosedPriorRoundLogs({ repo: values.repo, pr: Number(values.pr), gate: values.gate, headSha: values["head-sha"], tmpRoot }, { repoRoot: cwd });
    } catch (error) {
      if (error?.code !== OUT_OF_BAND_WRITE) throw error;
      stderr.write(`${JSON.stringify({ ok: false, refused: true, reason: OUT_OF_BAND_WRITE, error: error.message, recovery: `stop: hand back to the operator (${OUT_OF_BAND_WRITE})` })}\n`);
      return 1;
    }
    // A head may have several rounds: keep its last, so the latest closed round is the last entry.
    const heads = new Map();
    for (const { headSha } of logs) { const key = String(headSha).trim().toLowerCase(); heads.delete(key); heads.set(key, true); }
    return emitResult({ ok: true, priorHeads: [...heads.keys()] }, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n${USAGE}\n`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
