#!/usr/bin/env node
// Scaffold a STARTABLE spike findings artifact from an inline question.
//
// `/start-spike <question>` needs a findings artifact that passes
// `validateSpikeExplorationSections` (non-empty Question/Approach/Findings) so
// `resolve-dev-loop-startup --spike <path>` accepts it. This is the only new
// piece behind /start-spike: a pure section builder + a thin file writer. The
// Recommendation is left for the spike to fill in (the exit marker), matching
// the spike-mode contract — so this scaffolds an in-progress spike, not a
// ready-for-exit one. No new spike behavior; the intake/gate/exit machinery is
// the existing shipped surface.
import { parseArgs } from "node:util";

import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, matchJqOutputToken, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { scaffoldSpikeFile, type SpikeScaffoldArgs } from "./_spike-scaffold.mts";

const USAGE = `Usage:
  scaffold-spike-file.mjs --question <text> --out <path>

Scaffold a startable spike findings artifact from an inline question. Writes a
file carrying the exploration scaffold (## Question filled from --question,
## Approach/## Findings stubbed) so \`resolve-dev-loop-startup --spike <path>\`
accepts it. The ## Recommendation is left for the spike to fill in.

Options:
  --question <text>   Required. The question the spike investigates.
  --out <path>        Required. Where to write the findings artifact.
  --json              Accepted without effect. The output is always JSON.
  --help, -h          Show this help.

Output (stdout):
  JSON: { ok: true, path: "<abs>", question: "<text>" }

${JQ_OUTPUT_USAGE}
`.trim();

type Args = OutputOptions & SpikeScaffoldArgs;

interface Token {
  value?: string;
}

function parseCliArgs(argv: string[]) {
  const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE, code: "INVALID_ARGS" });
  const requireValue = (token: Token, message: string) => {
    const v = token.value;
    if (typeof v !== "string" || v.length === 0 || v.startsWith("-")) {
      throw parseError(message);
    }
    return v;
  };
  // The question is free text embedded in the artifact body, never forwarded as
  // a CLI option — so unlike --out/--jq it may legitimately begin with `-`
  // (e.g. "- should we ...?"). Only require a non-empty value, matching the
  // core free-text parser; leave the leading-`-` guard to the path/filter flags.
  const requireQuestion = (token: Token, message: string) => {
    const v = token.value;
    if (typeof v !== "string" || v.length === 0) {
      throw parseError(message);
    }
    return v;
  };

  const args: Args = {};
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      question: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean" },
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
        args.help = true;
        break;
      case "json":
        // Output is JSON by default; accepted as a no-op for callers that pass it.
        break;
      case "question":
        args.question = requireQuestion(token, "--question requires a value");
        break;
      case "out":
        args.out = requireValue(token, "--out requires a value (path)");
        break;
      default: {
        if (matchJqOutputToken(token, args, (t) => requireValue(t, "--jq requires a filter"))) break;
        throw unknownArgumentError(token.rawName, parseError, { help: true });
      }
    }
  }
  return args;
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof scaffoldSpikeFile>>> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: (args) => scaffoldSpikeFile(args, { usage: USAGE }),
  formatError: formatCliError,
  errorExit: (error) => ((error as NodeJS.ErrnoException).code === "INVALID_ARGS" ? 1 : 2),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
