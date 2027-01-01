#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import {
  fetchSpecChangeFacts,
  interpretRefinementGrillState,
  normalizeGrillSnapshot,
  buildGrillFactsSnapshot,
  commentsThroughNotice,
} from "@dev-loops/core/loop/refinement-grill-state";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { repoLinkedDocResolver } from "./detect-issue-refinement-artifact.mts";

const HELP = `Usage: detect-refinement-grill-state.mjs [--input <path> | --body-file <path> [--surface issue|pr|plan] [--comments-file <path>] [--repo <owner/name> --number <n>]]
Detect refinement/grill sub-loop state.
Modes (choose exactly one):
  --input <path>                  Interpret a JSON grill snapshot from file
  --body-file <path>              Seed the deterministic already-refined / zero-iteration
                                  snapshot from a markdown body on disk
Options (body-file mode only):
  --surface issue|pr|plan         Surface the body belongs to (default: issue)
  --comments-file <path>          JSON array of comments (or { "comments": [...] }), each a
                                  string or an object with a string "body"; detects recorded
                                  grill provenance (a posted "🔬 Grill / refinement results"
                                  comment, optionally carrying a recorded bypass line); a
                                  comment's "createdAt" feeds the spec-changed check; when no
                                  results comment carries a parseable "createdAt", the check
                                  fails closed (detect_gaps / spec_changed_since_grill)
  --repo <owner/name> --number <n>
                                  Read the target's comments (with the truncation flag) and GraphQL
                                  body "lastEditedAt" (issue or PR). The fetched comments replace
                                  --comments-file, so the grill and startup read the same window.
                                  A counted comment or a body edit after the latest results comment,
                                  or any comment but a results comment in the comments-through window
                                  of the latest results comment, returns detect_gaps / spec_changed_since_grill. On an issue, a body
                                  without a "## Simplest design" section returns detect_gaps /
                                  simplest_design_missing, and a latest results comment without a
                                  balanced "simplicity-review: <n> finding(s), <n> corrected, <n> rejected"
                                  line returns detect_gaps / simplicity_review_missing (no line),
                                  simplicity_review_counts_mismatch (unbalanced line) or
                                  simplicity_review_malformed (line that does not match), the last
                                  two with the line text in "detail"

Output "notice": names the missing "comments-through:" line of the latest results comment, else null.
It changes no state, reason or exit code.

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;

const VALID_SURFACES = new Set(["issue", "pr", "plan"]);

type Surface = "issue" | "pr" | "plan";

interface Options extends OutputOptions {
  inputPath?: string;
  bodyFilePath?: string;
  surface?: string;
  commentsFilePath?: string;
  repo?: string;
  number?: number | string;
}

interface Seams {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  input: { type: "string" },
  "body-file": { type: "string" },
  surface: { type: "string" },
  "comments-file": { type: "string" },
  repo: { type: "string" },
  number: { type: "string" },
};

export function parseDetectGrillCliArgs(argv: string[]): Options {
  const { input, bodyFile, commentsFile, ...rest } = parseCommandArgs<Options & { input?: string; bodyFile?: string; commentsFile?: string }>(argv, OPTIONS, null, { positionalLabel: null });
  const options: Options = rest;
  if (options.help) return options;
  options.inputPath = input;
  options.bodyFilePath = bodyFile;
  options.commentsFilePath = commentsFile;
  if (options.surface !== undefined) {
    options.surface = options.surface.trim();
    if (!VALID_SURFACES.has(options.surface)) throw new Error("--surface must be one of: issue, pr, plan");
  }
  if (options.repo !== undefined) options.repo = options.repo.trim();
  if (options.number !== undefined) options.number = parsePositiveInteger(String(options.number), "--number");
  const hasInput = options.inputPath !== undefined;
  const hasBodyFile = options.bodyFilePath !== undefined;
  if (hasInput === hasBodyFile) {
    throw new Error("Provide exactly one input source: --input <path> or --body-file <path>");
  }
  if (hasInput && options.surface !== undefined) {
    throw new Error("--surface applies only to --body-file mode");
  }
  if (hasInput && options.commentsFilePath !== undefined) {
    throw new Error("--comments-file applies only to --body-file mode");
  }
  if ((options.repo === undefined) !== (options.number === undefined)) {
    throw new Error("--repo and --number must be given together");
  }
  if (options.repo !== undefined && (hasInput || options.surface === "plan")) {
    throw new Error("--repo/--number apply only to --body-file mode on an issue or pr surface");
  }
  return options;
}

async function operate(options: Options, { env, cwd = process.cwd() }: Seams) {
  let snapshot;
  let notice: string | null = null;
  if (options.inputPath) {
    const text = await readFile(options.inputPath, "utf8");
    snapshot = normalizeGrillSnapshot(parseJsonText(text));
  } else {
    // cast: the parser refuses a call without exactly one of --input and --body-file.
    const body = await readFile(options.bodyFilePath as string, "utf8");
    const surface = (options.surface ?? "issue") as Surface;
    let comments: unknown[] | undefined = [];
    if (options.commentsFilePath) {
      const commentsText = await readFile(options.commentsFilePath, "utf8");
      const parsedComments = parseJsonText(commentsText);
      comments = Array.isArray(parsedComments)
        ? parsedComments
        : (parsedComments && typeof parsedComments === "object" && Array.isArray(parsedComments.comments)
          ? parsedComments.comments
          : undefined);
      if (comments === undefined) {
        throw new Error('--comments-file must be a JSON array or { "comments": [...] }');
      }
    }
    // --repo/--number read through the same facts reader as startup, so both see the same comment window.
    const facts = options.repo !== undefined
      ? await fetchSpecChangeFacts({ repo: options.repo, number: options.number as number, env })
      : null;
    if (facts) comments = facts.comments;
    notice = commentsThroughNotice(comments);
    const bodyLastEditedAt = facts?.lastEditedAt ?? null;
    // Deterministic seed for the already-refined / zero-iteration path only: the full
    // semantic gap detection (scope/actor/decision) is the agent-layer bounded input consumed
    // at await_answers. This body-file mode computes ONLY the deterministic AC-presence signal
    // via the single is-it-refined source of truth, detectIssueRefinementArtifact, plus the
    // recorded-provenance signal from the comments (ADR 0084); startup reads the same facts through the same function.
    // Same repo-anchored resolver as startup, so both agree on a linked-doc-only issue.
    snapshot = buildGrillFactsSnapshot({
      body,
      comments,
      bodyLastEditedAt,
      commentsTruncated: facts?.commentsTruncated,
      surface,
      resolveLinkedDoc: repoLinkedDocResolver(cwd),
    });
  }

  const interpretation = interpretRefinementGrillState(snapshot);
  return {
    ok: true,
    snapshot,
    state: interpretation.state,
    allowedTransitions: interpretation.allowedTransitions,
    nextAction: interpretation.nextAction,
    reason: interpretation.reason,
    detail: interpretation.detail,
    bypass: interpretation.bypass,
    notice,
  };
}

const SHELL: CommandShell<Options, unknown, Seams> = {
  usage: HELP,
  parse: parseDetectGrillCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
