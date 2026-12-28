#!/usr/bin/env node
/**
 * run-queue.mjs — `queue run`: a public command without an effect.
 *
 * Usage:
 *   dev-loops queue run --repo <owner/name> [--merge-authorized] [--parallel [--max-parallel <n>]] [--redispatch-max-retries <n>]
 *
 * No orchestrator is wired in, so the command checks its options and prints a
 * constant no-op result. It reads no board and writes no file.
 */

import { parseArgs } from "node:util";
import { parsePositiveInteger } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage:
  dev-loops queue run --repo <owner/name> [--merge-authorized] [--parallel [--max-parallel <n>]] [--redispatch-max-retries <n>]

Has no effect: no orchestrator is wired in. It reads no board, writes no file and prints a no-op result.
The options besides --repo are checked and ignored.
Exit codes: 0 success, 1 wrong option`.trim();

const RESULT = {
  ok: true,
  noop: true,
  reason: "no-orchestrator",
  message: "queue run has no effect: no orchestrator is wired in. It reads no board and writes no file.",
  results: [],
};

function parseCliArgs(argv) {
  const args = { repo: null, help: false };

  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      "merge-authorized": { type: "boolean" },
      parallel: { type: "boolean" },
      "redispatch-max-retries": { type: "string" },
      "max-parallel": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (token.kind === "positional") {
      throw new Error(`unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    switch (token.name) {
      case "repo":
        args.repo = token.value;
        break;
      case "merge-authorized":
      case "parallel":
        if (token.value !== undefined) {
          throw new Error(`unknown argument: ${token.rawName}=${token.value}`);
        }
        break;
      case "redispatch-max-retries":
        parsePositiveInteger(token.value as string, "--redispatch-max-retries");
        break;
      case "max-parallel":
        parsePositiveInteger(token.value as string, "--max-parallel");
        break;
      case "help":
        if (token.value !== undefined) {
          throw new Error(`unknown argument: ${token.rawName}=${token.value}`);
        }
        args.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${token.rawName}`);
    }
  }

  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (!args.repo) {
    console.error("Error: --repo <owner/name> is required");
    process.exit(1);
  }

  console.log(JSON.stringify(RESULT, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
