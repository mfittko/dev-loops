#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  formatCliError,
  isDirectCliRun,
  parseJsonText,
  parseReviewThreads,
  parseUnresolvedThreadBodies,
  readInput,
} from "../_core-helpers.mts";
import { parseCliTokens, parsePrNumber } from "@dev-loops/core/cli/primitives";
import { REVIEW_THREADS_QUERY } from "@dev-loops/core/github/pr-reads";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";
import { fetchGithubReviewThreadsPayload } from "./_review-threads-read.mts";
export { fetchGithubReviewThreadsPayload, REVIEW_THREADS_QUERY };
const HELP = `Usage: capture-review-threads.mjs [--input <path> | --repo <owner/name> --pr <number>] [--unresolved --bodies] [--output <path>]
Capture review threads from a GitHub PR or from a local JSON snapshot.
Modes:
  --input <path>                Read JSON snapshot from file
  (no mode flag)                Read JSON snapshot from stdin
  --repo <owner/name> --pr <n>  Fetch live review threads from GitHub PR
Options:
  --unresolved --bodies
                    Emit the fix-loop working set instead of the full capture:
                    only unresolved threads, each as
                    { threadId, path, line, isOutdated, bodies: [...] } with the
                    thread's trusted comment bodies in thread order (an untrusted
                    comment is dropped from bodies; plus the summary block).
                    Resolved threads are absent, and an unresolved thread with no
                    trusted comment appears in skippedUntrusted, not threads.
                    The two flags are only
                    valid together; the default output shape is unchanged when
                    they are omitted. Canonical loop re-entry read — no
                    post-processing needed beyond --jq '.threads[]'.
                    The output also carries skippedUntrusted (always emitted,
                    an empty array included; list-review-threads omits it when
                    empty): [ { threadId, authors, remedy } ] for unresolved
                    threads with no trusted comment (ADR 0238), with logins and
                    no text. summary adds skippedUntrustedThreads and counts
                    only trusted threads as unresolvedThreads. The default
                    capture adds per-thread untrusted/untrustedAuthors and a
                    per-comment trusted flag; an untrusted comment's body is
                    empty. It also adds pendingDraft (true, present only on a
                    thread of a PENDING review).
  --output <path>   Write JSON output to file in addition to stdout
  --help, -h        Show this help
${JQ_OUTPUT_USAGE}
Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
  3   Comment trust config refused (stderr JSON with a state field)
`;
interface CaptureOptions extends OutputOptions {
  help: boolean;
  inputPath?: string;
  outputPath?: string;
  repo?: string;
  pr?: number;
  unresolved: boolean;
  bodies: boolean;
}

interface Seams {
  stdin?: NodeJS.ReadableStream;
}

const bareFlag = (flag: string) => ({
  type: "boolean" as const,
  read: (value: string) => {
    throw new Error(`${flag} is a bare flag and takes no value (got "${value}")`);
  },
});

export function parseCaptureCliArgs(argv: string[]) {
  const { values } = parseCliTokens(argv, {
    ...COMMAND_OPTIONS,
    input: { type: "string" },
    output: { type: "string" },
    repo: { type: "string" },
    pr: { type: "string" },
    unresolved: bareFlag("--unresolved"),
    bodies: bareFlag("--bodies"),
  }, null, { help: true });
  const options: CaptureOptions = {
    help: values.get("help") === true,
    inputPath: values.get("input"),
    outputPath: values.get("output"),
    repo: values.get("repo"),
    pr: undefined,
    unresolved: values.has("unresolved"),
    bodies: values.has("bodies"),
    jq: values.get("jq"),
    silent: values.get("silent") === true,
    fields: values.get("fields"),
  };
  if (options.help) return options;
  if (values.has("pr")) options.pr = parsePrNumber(values.get("pr"));
  if (options.unresolved !== options.bodies) {
    throw new Error("--unresolved and --bodies are only valid together (the working-set view has one shape)");
  }
  const hasLiveArgs = options.repo !== undefined || options.pr !== undefined;
  const hasCompleteLiveArgs = options.repo !== undefined && options.pr !== undefined;
  if (hasLiveArgs && !hasCompleteLiveArgs) {
    throw new Error("Live GitHub capture requires both --repo <owner/name> and --pr <number>");
  }
  if (options.inputPath && hasCompleteLiveArgs) {
    throw new Error("Choose exactly one input source: --input <path>, stdin, or live --repo/--pr");
  }
  return options;
}
function createSuccessPayload(source: object, result: object, outputPath?: string) {
  return {
    ok: true,
    source,
    ...(outputPath ? { outputPath } : {}),
    ...result,
  };
}
async function writeOutputFile(outputPath: string, payload: object) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(payload)}\n`, "utf8");
}
async function operate(options: CaptureOptions, { env, ghCommand, stdin = process.stdin }: CommandContext & Seams) {
  const parse = options.unresolved ? parseUnresolvedThreadBodies : parseReviewThreads;
  let source;
  let parsed;
  if (options.repo && options.pr !== undefined) {
    source = {
      type: "github",
      repo: options.repo,
      pr: options.pr,
    };
    parsed = parse(await fetchGithubReviewThreadsPayload(
      { repo: options.repo, pr: options.pr },
      { env, ghCommand },
    ));
  } else if (options.inputPath) {
    source = {
      type: "input",
      inputPath: options.inputPath,
    };
    parsed = parse(parseJsonText(await readInput({ inputPath: options.inputPath, stdin })));
  } else {
    source = { type: "stdin" };
    parsed = parse(parseJsonText(await readInput({ stdin })));
  }
  const payload = createSuccessPayload(source, parsed, options.outputPath);
  if (options.outputPath) {
    await writeOutputFile(options.outputPath, payload);
  }
  return payload;
}
const SHELL: CommandShell<CaptureOptions, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: HELP,
  parse: parseCaptureCliArgs,
  operate,
  loadTrust: (_options, { cwd }) => loadCommentTrustConfigOrExit({ repoRoot: cwd }),
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
