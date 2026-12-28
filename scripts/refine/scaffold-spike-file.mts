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
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, matchJqOutputToken, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { SPIKE_FILE_EXPLORATION_SECTIONS } from "./validate-spike-file.mts";

// Placeholder bodies the operator fills in during the spike. Non-empty so the
// exploration scaffold validates; explicitly marked TBD so they are obviously
// stubs, not findings. (`Recommendation` is intentionally omitted — it is the
// exit marker, written when the spike concludes.)
const PLACEHOLDER = "TBD — filled in during the spike.";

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

// Pure builder: question text -> a findings-artifact markdown body carrying the
// exploration scaffold. Question gets the operator's text; Approach/Findings get
// non-empty placeholder bodies so the exploration scaffold validates. A caller
// that already holds findings (the usability judge) seeds them.
export function buildSpikeScaffold(question: unknown, findings?: string) {
  const trimmed = String(question ?? "").trim();
  if (trimmed.length === 0) {
    throw Object.assign(new Error("--question must be non-empty"), { code: "INVALID_ARGS" });
  }
  const bodies: Record<string, string> = { Question: trimmed, Approach: PLACEHOLDER, Findings: findings || PLACEHOLDER };
  const sections = SPIKE_FILE_EXPLORATION_SECTIONS.map(
    (heading) => `## ${heading}\n\n${bodies[heading]}\n`,
  );
  return `# Spike\n\n${sections.join("\n")}`;
}

interface Args extends OutputOptions {
  question?: string;
  out?: string;
  findings?: string;
}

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

export async function main(args: Args, { writeFileImpl = writeFile, mkdirImpl = mkdir } = {}) {
  if (!args.question) {
    throw Object.assign(new Error("--question is required"), { usage: USAGE, code: "INVALID_ARGS" });
  }
  if (!args.out) {
    throw Object.assign(new Error("--out is required"), { usage: USAGE, code: "INVALID_ARGS" });
  }
  const body = buildSpikeScaffold(args.question, args.findings);
  const outPath = path.resolve(args.out);
  await mkdirImpl(path.dirname(outPath), { recursive: true });
  // Fail closed on an existing file: the slash-command picks a fresh path and
  // must never clobber a spike already in progress. `wx` makes write+exclusive
  // atomic, so a concurrent create still loses (no overwrite).
  try {
    await writeFileImpl(outPath, body, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
      throw Object.assign(new Error(`--out already exists, refusing to overwrite: ${outPath}`), {
        usage: USAGE,
        code: "INVALID_ARGS",
      });
    }
    throw err;
  }
  return { ok: true, path: outPath, question: String(args.question).trim() };
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof main>>> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: (args) => main(args),
  formatError: formatCliError,
  errorExit: (error) => ((error as NodeJS.ErrnoException).code === "INVALID_ARGS" ? 1 : 2),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
