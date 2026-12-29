#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { applyDevloopsBoard, parseItemRef, resolveProjectSelector } from "./_resolve-project.mts";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { main as moveItem, type MoveQueueItemOptions } from "@dev-loops/core/projects/move-queue-item";
import { classifyQueueExitCode, validateProjectsRepo } from "@dev-loops/core/projects/projects-access";

/** The command layer of the move: parse the words into the typed request of core. */
async function main(args: { repo?: string; project?: string; projectTitle?: string; item?: string; toColumn?: string }, options?: MoveQueueItemOptions) {
  return moveItem(
    { repo: validateProjectsRepo(args.repo), project: resolveProjectSelector(args), item: parseItemRef(args.item), toColumn: args.toColumn ?? "" },
    options,
  );
}

const USAGE = `Usage: dev-loops queue move --repo <owner/name> --project <number|id|board-uri> --item <number|node-id> --to-column <name>
       (dev-loops project move … is a back-compat alias)

Move a GitHub Projects V2 item between Status columns.

Options:
  --repo <owner/name>                 Required. Repository to scope the project search.
  --project <number|id|board-uri>     Project number, node ID, or board URI
                                      (e.g. https://github.com/users/me/projects/3).
                                      When omitted, resolved from .devloops
                                      tracker.board number / title.
  --item <number|node-id>             Required. Item to move: issue/PR number, or project item node ID.
  --to-column <name>                  Required. Target Status column (e.g. "Next Up", "In Progress").
                                      Takes the configured, default or old name of a column; each
                                      name of Next Up has the same checks.
  --help, -h                          Show this help.

Output (stdout):
  JSON: { ok: true, item: { itemId, issueNumber, prNumber, previousColumn, newColumn }, placement? }
  placement (present only when the item moved into the pickup column): { ok: true, afterId } once
  placed by priority label (level P0 first, then P1 to P3, then none; labels from the .devloops
  priorities key; arrival order inside a priority), or { ok: false, reason, recovery } when the board read or position write failed. The Status write
  stands on failure; run "queue reorder".

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project, field, column, or item not found
  4 — issue targets the pickup column without a refinement artifact, or whose
      spec changed after its latest grill (spec_changed_since_grill), or is
      assigned to another human (ASSIGNED_TO_OTHER)
`.trim();

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });
  const args = {};
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      project: { type: "string" },
      item: { type: "string" },
      "to-column": { type: "string" },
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
      case "item":
        args.item = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "to-column":
        args.toColumn = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw parseError(`Unknown flag: ${token.rawName}`);
      }
    }
  }
  return args;
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd() } = {}) {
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

  // Resolve the board from .devloops when --project is absent.
  applyDevloopsBoard(args, cwd);

  try {
    const result = await main(args, { env, cwd });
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

export { main };
