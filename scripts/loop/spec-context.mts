#!/usr/bin/env node
/**
 * spec-context.mjs — the CLI seam the skill runs so it never hand-derives the
 * spec/digests (ADR 0061 AC5). Two modes:
 *
 *   extract (default): resolve the canonical issue or live PR body, extract the
 *   structured spec, and compute both revision-identity digests (specDigest,
 *   contentDigest) plus the complete criterion id set — everything judge-pass
 *   --spec-file/--content-digest needs, in one deterministic call.
 *
 *   changed-paths: emit the JSON string array of repo-relative paths changed
 *   between two refs — the --changed-paths input for judge-pass's ADR 0061
 *   AC7 affected-criteria producer.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import {
  buildRevisionIdentity,
  computeContentDigest,
  computeSpecDigest,
  resolveSpecFromBody,
  specCriterionIds,
} from "@dev-loops/core/loop/spec-authority";
import { resolveTrackerAdapter } from "@dev-loops/core/tracker";
import { rateLimitedResult, withGraphqlRateLimitWait } from "@dev-loops/core/github/gh";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { GRAPHQL_RATE_LIMIT_MAX_WAIT_MS } from "@dev-loops/core/loop/policy-constants";
import { setTimeout as delay } from "node:timers/promises";

import { parseCommandArgs, parseIssueNumber, parsePrNumber } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { captureChangedFilesBetween } from "../lib/git-delta.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveTrackerLocalSpec } from "../github/resolve-tracker-local-spec.mts";
import { viewPr } from "../github/view-pr.mts";
import { SLICE_LINKAGE_SENTENCE, hasReopenLine } from "./_slice-linkage.mts";
const USAGE = `Usage:
  spec-context.mjs --repo <owner/name> (--issue <number> | --pr <number> | --body-file <path>) --content-file <path> [--head-sha <sha>] [--spec-out <path>] [--identity-out <path>]
  spec-context.mjs changed-paths --base <ref> --head <ref> [--repo-root <path>]

Default (extract) mode: resolve the selected canonical issue or live PR body, extract the
structured spec ({ acceptanceCriteria, definitionOfDone, nonGoals }; a pr_scope spec
also carries specKind "pr_scope" and a scope list), echo specSource ("issue" or
"pr_body" for --issue/--pr; "pr_body", "pr_scope" or "none" for --body-file), and
compute specDigest (from the spec) + contentDigest (from --content-file) +
the complete criterionIds set — feeds judge-pass.mjs's --spec-file/
--content-digest directly, so the skill never hand-derives them.
When the spec Non-goals hold a reopen line (a slice PR), the result also carries sliceLinkage,
the SPEC-SLICE-PR-KEEPS-CLOSING-REF sentence. It is stdout-only: the --spec-out spec is the
specDigest input and stays unchanged. The judge sees the sentence through
emit-judge-work-order.mjs, which renders the rule only when the PR body has exactly one closing reference that a reopen line names, and carries that number as sliceLinkageIssues.
Required (extract mode):
  --repo <owner/name>        Repository slug
  --issue <number>           Canonical tracker issue number; exactly one of --issue/--pr/--body-file
  --pr <number>              Live GitHub PR number when routed authority is pr_body;
                              reads its own body/head without fetching an issue
  --body-file <path>         Standalone review gate: a PR description read from a file
                              (fetch it with scripts/github/view-pr.mjs). Resolves a
                              formal spec (specSource "pr_body"), else a scope-only
                              spec (specSource "pr_scope", specKind "pr_scope", no
                              fabricated criteria), else { specSource: "none",
                              reason: "no_usable_scope" } with no spec or digests.
                              Mutually exclusive with --issue/--pr.
  --content-file <path>      Path to the reviewed implementation/prose content;
                              its bytes are hashed into contentDigest
Optional (extract mode):
  --head-sha <sha>            Echoed onto the result (not hashed into any digest);
                              REQUIRED alongside --identity-out
                              For --pr, must be the full live PR head SHA
  --spec-out <path>           Also write the structured spec JSON to this path
                              (the shape judge-pass.mjs --spec-file expects)
  --identity-out <path>       Also write the revision-identity stamp JSON
                              { specDigest, headSha, contentDigest, checkedCriteria }
                              this call's own digests + specCriterionIds() —
                              the exact shape every writer's --spec-authority
                              <path> flag reads (issue 2008 / ADR 0061 AC1).
                              Requires --head-sha (fail-closed: the identity
                              is incomplete without it).

changed-paths mode: emit the JSON string array of repo-relative paths changed
between --base and --head (two-dot delta, reusing the same git isolation seam
as resolve-angle-carry-forward.mjs) — feeds judge-pass.mjs's --changed-paths.
Required (changed-paths mode):
  --base <ref>
  --head <ref>
Optional (changed-paths mode):
  --repo-root <path>           Worktree root the delta is computed against
                                (default: process.cwd())

GraphQL rate limit (extract mode): on GraphQL exhaustion the tool waits up to
${GRAPHQL_RATE_LIMIT_MAX_WAIT_MS / 60_000} minutes for the reset and retries once. Otherwise it returns at once with
  { "ok": false, "code": "RATE_LIMITED", "error": "...", "resetAt": "<ISO 8601>"|null }
The RATE_LIMITED envelope is written to stdout when output is unfiltered, and
always to stderr.

${JQ_OUTPUT_USAGE}

Exit codes:
  0  Success
  1  Argument error, config load failure or resolution failure
  2  Invalid --jq filter
`.trim();

function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}

// ---------------------------------------------------------------------------
// extract mode
// ---------------------------------------------------------------------------

interface Options extends OutputOptions {
  mode: "extract" | "changed-paths";
  repo?: string;
  issue?: number;
  pr?: number;
  bodyFile?: string;
  contentFile?: string;
  headSha?: string;
  specOut?: string;
  identityOut?: string;
  base?: string;
  head?: string;
  repoRoot?: string;
}

const EXTRACT_OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  issue: { type: "string" },
  pr: { type: "string" },
  "body-file": { type: "string" },
  "content-file": { type: "string" },
  "head-sha": { type: "string" },
  "spec-out": { type: "string" },
  "identity-out": { type: "string" },
};

type Args = OutputOptions & Partial<Record<"repo" | "issue" | "pr" | "bodyFile" | "contentFile" | "headSha" | "specOut" | "identityOut" | "base" | "head" | "repoRoot", string>>;

const parseArgsOf = (argv: readonly string[], table: Record<string, OptionSpec>) =>
  parseCommandArgs<Args>(argv, table, parseError, { flagPattern: /^--/u, positionalLabel: null });

function parseExtractCliArgs(argv: readonly string[]): Options {
  const args = parseArgsOf(argv, EXTRACT_OPTIONS);
  const options: Options = {
    help: false,
    silent: false,
    ...args,
    mode: "extract",
    repo: args.repo?.trim(),
    issue: undefined,
    pr: undefined,
    bodyFile: args.bodyFile?.trim(),
    contentFile: args.contentFile?.trim(),
    headSha: args.headSha?.trim().toLowerCase(),
    specOut: args.specOut?.trim(),
    identityOut: args.identityOut?.trim(),
  };
  if (options.help) return options;
  if (args.issue !== undefined) options.issue = parseIssueNumber(args.issue, parseError);
  if (args.pr !== undefined) options.pr = parsePrNumber(args.pr, parseError);
  if (options.bodyFile !== undefined && options.bodyFile.length === 0) throw parseError("--body-file requires a non-empty path");
  if (options.headSha !== undefined && !/^[0-9a-f]{7,64}$/.test(options.headSha)) {
    throw parseError("--head-sha must be a 7-64 char hex SHA");
  }
  if (options.repo === undefined || options.contentFile === undefined ||
      [options.issue, options.pr, options.bodyFile].filter((value) => value !== undefined).length !== 1) {
    throw parseError("extract mode requires --repo <owner/name>, exactly one of --issue <number>, --pr <number> or --body-file <path>, and --content-file <path>");
  }
  if (options.contentFile.length === 0) {
    throw parseError("--content-file requires a non-empty path");
  }
  if (options.specOut !== undefined && options.specOut.length === 0) {
    throw parseError("--spec-out requires a non-empty path");
  }
  if (options.identityOut !== undefined) {
    if (options.identityOut.length === 0) {
      throw parseError("--identity-out requires a non-empty path");
    }
    if (options.headSha === undefined) {
      throw parseError("--identity-out requires --head-sha (the revision identity is incomplete without it)");
    }
  }
  return options;
}

interface ExtractDeps {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  repoRoot?: string;
  tracker?: ReturnType<typeof resolveTrackerAdapter>;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  runChild?: Parameters<typeof withGraphqlRateLimitWait>[1]["runChild"];
}

/** The emitted object; `code`, `error` and `resetAt` name a refusal. */
interface Result {
  ok: boolean;
  code?: string;
  error?: string;
  resetAt?: string | null;
  [key: string]: unknown;
}

interface Source {
  repo: string;
  body: string;
  pr?: number;
  issue?: number;
}

/**
 * Pure-ish extract: resolves the selected issue or PR body, extracts the
 * structured spec, and computes both revision-identity
 * digests + the complete criterion id set.
 */
export async function specContextExtract(
  options: Omit<Options, "mode">,
  { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), tracker, sleep = delay, now = Date.now, runChild }: ExtractDeps = {},
): Promise<Result> {
  if ([options.issue, options.pr, options.bodyFile].filter((value) => value !== undefined).length !== 1) {
    throw new Error("extract mode requires exactly one of --issue, --pr or --body-file");
  }
  // cast: parseRepoSlug refuses a missing slug.
  const { owner, name } = parseRepoSlug(options.repo as string);
  const repo = `${owner}/${name}`;
  // Loaded for every source before the --spec-out and --identity-out writes; an injected tracker needs no settings.
  const config = tracker ? undefined : (await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) })).config;
  let resolved: Source;
  try {
    let readSource: () => Promise<Source>;
    const { bodyFile } = options;
    if (bodyFile !== undefined) {
      readSource = async () => {
        try {
          return { repo, body: await readFile(path.resolve(repoRoot, bodyFile), "utf8") };
        } catch (error) {
          throw new Error(`Cannot read --body-file "${bodyFile}": ${error instanceof Error ? error.message : String(error)}`);
        }
      };
    } else if (options.pr !== undefined) {
      readSource = async () => {
        const { pr } = await viewPr(
          // cast: this branch runs only with a PR number.
          { repo, pr: options.pr as number, fields: "number,body,headRefOid" },
          { env },
        );
        if (pr.number !== options.pr || typeof pr.body !== "string" ||
            typeof pr.headRefOid !== "string" || !/^[0-9a-f]{40}$/i.test(pr.headRefOid)) {
          throw new Error("Cannot resolve usable live PR data (number, body and full head SHA required)");
        }
        if (options.headSha !== undefined && options.headSha.toLowerCase() !== pr.headRefOid.toLowerCase()) {
          throw new Error("--head-sha must match the full live PR head SHA");
        }
        return { repo, pr: pr.number, body: pr.body };
      };
    } else {
      // cast: the config is loaded whenever no tracker was injected.
      const resolvedTracker = tracker ?? resolveTrackerAdapter(config!, { env });
      readSource = () => resolveTrackerLocalSpec(
        // cast: exactly one source is set, so this branch has the issue.
        { repo, issue: options.issue as number }, { env, tracker: resolvedTracker },
      );
    }
    resolved = await withGraphqlRateLimitWait(
      readSource,
      { maxWaitMs: GRAPHQL_RATE_LIMIT_MAX_WAIT_MS, sleep, now, env, ghCommand, ...(runChild ? { runChild } : {}) },
    );
  } catch (error) {
    const limited = error as Error & { code?: string; resetAt?: string | null };
    if (limited?.code !== "RATE_LIMITED") throw error;
    return rateLimitedResult(limited);
  }
  const resolvedSpec = resolveSpecFromBody(resolved.body, { prDescription: options.bodyFile !== undefined, specSource: options.issue !== undefined ? "issue" : "pr_body" });
  if (resolvedSpec.specSource === "none") return { ok: true, repo: resolved.repo, ...resolvedSpec };
  const { specSource } = resolvedSpec;
  // cast: every source but "none" holds a spec.
  const spec = resolvedSpec.spec as NonNullable<typeof resolvedSpec.spec>;
  let contentBytes;
  try {
    // cast: the parser requires --content-file.
    contentBytes = await readFile(path.resolve(repoRoot, options.contentFile as string), "utf8");
  } catch (error) {
    throw new Error(`Cannot read --content-file "${options.contentFile}": ${error instanceof Error ? error.message : String(error)}`);
  }
  const specDigest = computeSpecDigest(spec);
  const contentDigest = computeContentDigest(contentBytes);
  const criterionIds = specCriterionIds(spec);
  const result: Result = {
    ok: true,
    repo: resolved.repo,
    ...(options.pr !== undefined ? { pr: resolved.pr } : options.issue !== undefined ? { issue: resolved.issue } : {}),
    specSource,
    spec,
    specDigest,
    contentDigest,
    criterionIds,
    ...(options.headSha !== undefined ? { headSha: options.headSha } : {}),
    ...(hasReopenLine(spec.nonGoals) ? { sliceLinkage: SLICE_LINKAGE_SENTENCE } : {}),
  };
  if (options.specOut !== undefined) {
    const specPath = path.resolve(repoRoot, options.specOut);
    await mkdir(path.dirname(specPath), { recursive: true });
    await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    result.specOut = options.specOut;
  }
  if (options.identityOut !== undefined) {
    if (options.headSha === undefined) {
      throw new Error("--identity-out requires --head-sha (the revision identity is incomplete without it)");
    }
    // AC1 (issue 2008 / ADR 0061): reuse buildRevisionIdentity for its
    // fail-closed distinctness/embedding checks — never hand-build the
    // digest trio a second time — and specCriterionIds for the checked-set,
    // producing the exact shape every writer's --spec-authority <path> reads.
    const identity = buildRevisionIdentity({ specDigest, headSha: options.headSha, contentDigest });
    const identityPath = path.resolve(repoRoot, options.identityOut);
    await mkdir(path.dirname(identityPath), { recursive: true });
    await writeFile(
      identityPath,
      `${JSON.stringify({ ...identity, checkedCriteria: criterionIds }, null, 2)}\n`,
      "utf8",
    );
    result.identityOut = options.identityOut;
  }
  return result;
}

// ---------------------------------------------------------------------------
// changed-paths mode
// ---------------------------------------------------------------------------

const CHANGED_PATHS_OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, base: { type: "string" }, head: { type: "string" }, "repo-root": { type: "string" } };

function parseChangedPathsCliArgs(argv: readonly string[]): Options {
  const args = parseArgsOf(argv, CHANGED_PATHS_OPTIONS);
  const options: Options = { help: false, silent: false, ...args, mode: "changed-paths", issue: undefined, pr: undefined, base: args.base?.trim(), head: args.head?.trim(), repoRoot: args.repoRoot?.trim() };
  if (options.help) return options;
  if (!options.base || !options.head) {
    throw parseError("changed-paths mode requires --base <ref> and --head <ref>");
  }
  return options;
}

export async function specContextChangedPaths(options: Pick<Options, "base" | "head" | "repoRoot">, { repoRoot = process.cwd() } = {}) {
  const resolvedRoot = options.repoRoot ? path.resolve(repoRoot, options.repoRoot) : repoRoot;
  // cast: the parser requires both refs, and the capture refuses a bad one.
  const { changedFiles } = await captureChangedFilesBetween({ base: options.base as string, head: options.head as string, repoRoot: resolvedRoot });
  return { ok: true, base: options.base, head: options.head, changedFiles };
}

// ---------------------------------------------------------------------------
// CLI dispatch
// ---------------------------------------------------------------------------

export function parseSpecContextCliArgs(argv: readonly string[]) {
  if (argv[0] === "changed-paths") {
    return parseChangedPathsCliArgs(argv.slice(1));
  }
  return parseExtractCliArgs(argv);
}

interface Seams {
  extractDeps?: Parameters<typeof specContextExtract>[1];
}

// `extractDeps` feeds specContextExtract (test seam).
async function operate(options: Options, { extractDeps, stderr }: CommandContext & Seams) {
  const result: Result = options.mode === "changed-paths"
    ? await specContextChangedPaths(options)
    : await specContextExtract(options, extractDeps);
  // --jq/--silent would filter the RATE_LIMITED envelope away (a `.contentDigest`
  // read prints null); always keep code/resetAt on the stderr error surface.
  if (result?.ok === false) {
    stderr.write(`${JSON.stringify({ ok: false, code: result.code, error: result.error, resetAt: result.resetAt ?? null })}\n`);
  }
  return result;
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseSpecContextCliArgs,
  operate,
  formatArgumentError: (error) => formatCliError(error, { usage: USAGE }),
  formatError: formatCliError,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
