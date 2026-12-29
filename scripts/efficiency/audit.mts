#!/usr/bin/env node
import { parseArgs } from "node:util";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { ArgError, auditEfficiency } from "../lib/efficiency-audit.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mts";

const USAGE = "Usage: audit.mjs --root <dir> --from <iso> --to <iso>\n"
  + "Offline token, tool-call, denial and cost totals per role and per PR over the subagent transcripts whose first record is in [from, to).\n"
  + "Claude Code layout: <root>/<session>/subagents/agent-*.jsonl. Pi layout: <root>/subagent-artifacts/<runId>_<agent>_transcript.jsonl.\n"
  + "Symlinked directories and files are not followed.\n"
  + "cost is the sum of the reported turn costs, or null when no turn reported one.\n"
  + "Output (stdout, JSON): { ok, roles: [{ role, agents, tokens, toolCalls, denials, cost }], prs: [{ pr: \"<n>\" | \"unattributed\", agents, tokens, toolCalls, denials, cost }] }\n\n"
  + JQ_OUTPUT_USAGE;

async function main() {
  try {
    let values;
    try {
      ({ values } = parseArgs({
        options: { root: { type: "string" }, from: { type: "string" }, to: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS },
      }));
    } catch (error) {
      if (error instanceof TypeError) throw new ArgError(error.message);
      throw error;
    }
    if (values.help) {
      process.stdout.write(`${USAGE}\n`);
      return;
    }
    process.exitCode = emitResult(await auditEfficiency(values), { jq: values.jq, silent: values.silent, fields: values.fields });
  } catch (error) {
    if (!(error instanceof ArgError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) await main();
