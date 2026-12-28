#!/usr/bin/env node
// Reconcile board Status columns from live GitHub state. The operation is in scripts/lib/reconcile-queue.mts.
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { main } from "../lib/reconcile-queue.mts";
import { classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";

const USAGE = `Usage: dev-loops queue reconcile --repo <owner/name> [--project <number|id|board-uri>]
       (dev-loops project reconcile … is a back-compat alias)

Reconcile board Status columns from live GitHub state. Derives each item's
target column from live GitHub facts (merged PR or closed issue → Done) and moves
ONLY the items whose derived column differs from their current Status. A card in
In Progress moves to Next Up when its linked open PR (the item itself for a PR
item, the linked open PR for an issue item) has no live, non-stale claim in the
runner-coordination store. Reconcile never moves a card into In Progress. Cards
with no linked open PR and cards outside In Progress stay where they are, except
a card with no Status: an open card moves to the park column (queue.nonSuccessStatus,
default Backlog) and a closed or merged card moves to Done. Reconcile re-reads that
card's Status right before the move and skips it when a Status is now set.
Idempotent: a second run over a converged board performs no moves. Best-effort:
a per-item failure or fact gap (no item state, an issue missing from the linked-PR
result, an unreadable claim record) is reported in reconciled with ok: false and
does not fail the run.

Options:
  --repo <owner/name>     Required. Repository to scope the project search.
  --project <number|id|board-uri>
                          Project number (integer), node ID, or board URI. When
                          omitted, resolved from .devloops tracker.board number /
                          title. With no board configured, returns an empty result.
  --help, -h              Show this help.

Output (stdout):
  JSON: { ok: true, moved, unchanged, reconciled: [{ number, from, to, ok, error? } | { number, ok: false, error }, ...] }

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success (reconcile is best-effort; per-item failures do not fail the run)
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter
  3 — project, field, or column not found
`.trim();

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE, code: "INVALID_ARGS" });
  const args = {};
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      project: { type: "string" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unexpected argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    switch (token.name) {
      case "help":
        if (token.value !== undefined) {
          throw parseError(`Unknown flag: ${token.rawName}=${token.value}`);
        }
        args.help = true;
        break;
      case "repo":
        args.repo = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "project":
        args.project = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw parseError(`Unknown flag: ${token.rawName}`);
      }
    }
  }
  return args;
}

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(), runChild } = {}) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    stdout.write(USAGE);
    return;
  }
  const outputError = preflightFieldsSpec(args.fields, { jq: args.jq, silent: args.silent, stderr }) ?? preflightJqFilter(args.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }

  try {
    const result = await main(args, { env, runChild, cwd });
    process.exitCode = emitResult(result, { jq: args.jq, silent: args.silent, fields: args.fields, stdout, stderr });
  } catch (err) {
    stderr.write(JSON.stringify({ ok: false, error: err.message, code: err.code ?? "UNKNOWN" }) + "\n");
    process.exitCode = classifyQueueExitCode(err);
  }
}

if (isDirectCliRun(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(JSON.stringify({ ok: false, error: error.message, code: error.code ?? "UNKNOWN" }) + "\n");
    process.exitCode = 2;
  });
}

export { parseCliArgs, runCli };
