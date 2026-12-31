#!/usr/bin/env node
/**
 * check-size-budget
 *
 * Fail-closed PR size/tier budget. This command reads the diff from git and the
 * settings from the base, and `computeSizeBudget`
 * (@dev-loops/core/loop/size-budget) computes `logicLoc` and emits an outcome
 * (`pass` | `escalate` | `block`) plus the reasons that produced it. The
 * callers (`ready-for-review.mjs` and the gate scripts) enforce a block and
 * surface an escalate; `create-pr.mjs` does not enforce the outcome.
 */
import { execFileSync } from "node:child_process";
import { anchorBaseRef, isBranchName, normalizeBaseBranch } from "../lib/anchor-base-ref.mts";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mts";

import { loadDevLoopConfig, resolveClassifyRules, type ConfigInput } from "@dev-loops/core/config";
import { computeSizeBudget, type SizeConfig } from "@dev-loops/core/loop/size-budget";

import { HOOK_BUNDLE_TARGETS } from "../claude/generate-claude-assets.mts";
import { isCommentLine } from "../lib/comment-line.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { assertPlausibleRef, parseCommandArgs } from "../_cli-primitives.mts";
import { readHeadDevloopsSource } from "../github/_devloops-source.mts";
import { DIFF_ISOLATION_FLAGS } from "../lib/git-delta.mts";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage: check-size-budget.mjs --base <ref> [--head <ref>]

Fail-closed PR size/tier budget: this script only computes the outcome; its
callers (ready-for-review.mjs and the gate scripts) enforce a block and surface
an escalate; create-pr.mjs does not enforce it. Reads gates.size and classify
config from the --base commit (not the checkout), computes
logicLoc = (addedCode - addedComments) + deletionDiscount * (removedCode -
removedComments) + testDiscount * test from the existing diff
classifier (generated/lockfile content excluded via the classifier's own
category signal; a code file's comment-only changed lines are not counted as
logic), resolves each changed file's tier from configured path patterns, and
emits pass | escalate | block.

Required:
  --base <ref>          Git ref to diff against (git diff <ref>...<head>); a bare branch uses origin/<branch> when that commit resolves. Explicit remote refs and revision expressions stay unchanged.

Optional:
  --head <ref>          Git ref for the PR head (default: HEAD)
  --help, -h             Show this help

Output (stdout, JSON):
  {
    "ok": true|false,
    "outcome": "pass"|"escalate"|"block",
    "wholeLogicLoc": 120,
    "t1SliceLoc": 0,
    "tierLogicLoc": { "default": 120, "t1": 0, "t3": 0 },
    "thresholds": { "testDiscount": 0.25, "deletionDiscount": 0.25, "absoluteHardLoc": 2000,
                     "default": { "softLoc": 400, "waiverLoc": 1500 },
                     "t1": null, "t3": null },
    "ambiguous": false,
    "fullDiffMissing": false,
    "configErrorCount": 0,
    "reasons": []
  }

${JQ_OUTPUT_USAGE}

Exit codes:
  0  outcome: pass
  1  outcome: escalate or block
  2  Argument/runtime error, or invalid --jq filter`;

// ---------------------------------------------------------------------------
// Git capture + CLI
// ---------------------------------------------------------------------------

/**
 * Capture the three diff views this check needs against `${base}...${head}`:
 * name-status + full diff (feed the shared classifier's ambiguity check) and
 * `--numstat -z` (feeds per-file LOC — see parseNumstatZ). Isolated from
 * ambient git config the same way captureDiffFromBase is (see
 * scripts/lib/git-delta.mjs) so the byte-for-byte diff/LOC counts
 * a run produces don't depend on the operator's local git config.
 */
function captureSizeBudgetDiff({ base, head = "HEAD", workingTree = false, repoRoot = process.cwd(), maxBuffer = 64 * 1024 * 1024 }: { base: string; head?: string; workingTree?: boolean; repoRoot?: string; maxBuffer?: number }) {
  base = anchorBaseRef(base, { repoRoot });
  // workingTree diffs `base` against the working tree (committed plus uncommitted).
  const range = workingTree ? base : `${base}...${head}`;
  // Shared byte-identical flag set (see captureDiffFromBase in
  // scripts/lib/git-delta.mjs); this path keeps its own runGit stdio
  // and three captured views below.
  const isolation = DIFF_ISOLATION_FLAGS;
  const runGit = (args: string[]) => execFileSync("git", [...isolation, ...args], { // spawn-timeout:allow local git diff, bounded by maxBuffer; a timeout would add a refusal
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer,
    env: gitEnvNoDirOverrides(),
    // Explicit stdio so a git WARNING on stderr (e.g. a deprecated ambient
    // GIT_CONFIG_* override) never leaks onto the calling CLI's own stderr —
    // execFileSync's stderr is only captured into the thrown error's
    // `.message` on a non-zero exit when piped like this; without an
    // explicit stdio, Node lets a clean-exit child's stderr write straight
    // through to the parent, corrupting a caller's machine-parseable JSON
    // (e.g. pre-pr-ready-gate.mjs's error-path emits the result to stderr).
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    return {
      nameStatusOutput: runGit(["diff", "--no-ext-diff", "--name-status", range]),
      diffOutput: runGit(["diff", "--no-ext-diff", range]),
      numstatOutput: runGit(["diff", "--no-ext-diff", "--numstat", "-z", range]),
    };
  } catch (err) {
    throw new Error(`git diff against --base ${JSON.stringify(base)} failed: ${(err as Error | undefined)?.message ?? err}`);
  }
}

/**
 * `.devloops` and `.pi/dev-loop/defaults` as the base commit holds them, so a
 * head, dirty or other-branch checkout cannot change the limits. A file the base
 * does not hold adds no layer; an unreadable or invalid one is an error, with no
 * disk fallback.
 */
async function loadBaseSizeConfig({ base, repoRoot }: { base: string; repoRoot: string }) {
  const ref = anchorBaseRef(base, { repoRoot });
  const errors: { message: string; layer?: string; unknownKeysOnly?: boolean }[] = [];
  const layer = (baseName: string) => {
    const source = readHeadDevloopsSource(repoRoot, ref, baseName);
    if (source.ok) return { raw: source.raw ?? null, path: source.path };
    errors.push({ message: `${baseName} could not be read` });
    return { raw: null };
  };
  const loaded = await loadDevLoopConfig({ repoRoot: resolveRepoRoot(repoRoot), devloopsOverride: layer(".devloops"), defaultsOverride: layer(".pi/dev-loop/defaults") });
  errors.push(...loaded.errors);
  const branch = normalizeBaseBranch(base);
  let followUp = "";
  // An object id (the PR's recorded base) moves only with the PR head; only a remote-tracking ref of origin is updated by a fetch.
  if (FULL_HEAD_SHA_RE.test(branch)) followUp = ", then integrate the base into the PR head";
  else if (/^(?:refs\/remotes\/)?origin\//u.test(ref) && isBranchName(branch, { allowSlash: true })) followUp = `, then run \`git fetch origin ${branch}\``;
  const describe = (e: (typeof errors)[number]) => {
    // The toolchain's own defaults: no change on the base branch clears them.
    if (e.layer === "extensionDefaults") return e.message;
    const recovery = e.unknownKeysOnly
      ? "for a new key, integrate the base into the PR head or update dev-loops; for a removed key, delete it from the file on the base branch"
      // A merged-layer error names no file.
      : e.layer === "merged" ? "fix .devloops or .pi/dev-loop/defaults on the base branch" : "fix the file on the base branch";
    return `base config at ${ref}: ${e.message}; ${recovery}${followUp}`;
  };
  return { config: loaded.config, errors: errors.map((e) => ({ message: describe(e) })) };
}

/**
 * The ONE shared code path readyForReview() and pre-pr-ready-gate.mjs both
 * call to enforce the size budget (phase 2) — captures the base...head diff,
 * loads `gates.size` and `classify` from the base, and runs computeSizeBudget.
 * `base` must already be a locally-resolvable ref (e.g. "origin/main"); like the
 * CLI above, this never runs `git fetch` itself — the caller's checkout/worktree
 * flow is responsible for the base ref being present locally.
 */
export async function evaluatePrSizeBudget({
  base,
  head = "HEAD",
  repoRoot = process.cwd(),
}: { base: string; head?: string; repoRoot?: string }) {
  // The diff runs first: an unresolvable base throws here, before any config read.
  const { nameStatusOutput, diffOutput, numstatOutput } = captureSizeBudgetDiff({ base, head, repoRoot });
  const { config, errors: configErrors } = await loadBaseSizeConfig({ base, repoRoot });
  const sizeConfig: SizeConfig = config?.gates?.size ?? {};
  return computeSizeBudget({ nameStatusOutput, diffOutput, numstatOutput, sizeConfig, configErrors, rules: resolveClassifyRules(config), excludedPaths: HOOK_BUNDLE_TARGETS, isCommentLine });
}

/**
 * Synchronous size outcome for `base` against the working tree (committed plus
 * uncommitted), from an already-loaded config. Used by lightweight startup
 * eligibility; evaluatePrSizeBudget stays the three-dot PR reader.
 */
export function evaluateWorkingTreeSizeBudget({ config, base, repoRoot = process.cwd() }: { config?: ConfigInput; base: string; repoRoot?: string }) {
  const { nameStatusOutput, diffOutput, numstatOutput } = captureSizeBudgetDiff({ base, workingTree: true, repoRoot });
  return computeSizeBudget({ nameStatusOutput, diffOutput, numstatOutput, sizeConfig: config?.gates?.size ?? {}, rules: resolveClassifyRules(config), excludedPaths: HOOK_BUNDLE_TARGETS, isCommentLine });
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, base: { type: "string" }, head: { type: "string" } };

interface Options extends OutputOptions {
  base?: string | null;
  head?: string | null;
}

interface Seams {
  repoRoot?: string;
}

type Payload = ReturnType<typeof computeSizeBudget>;

export function parseCheckSizeBudgetCliArgs(argv: readonly string[]) {
  const parseError = buildParseError(USAGE);
  const options: Options = { base: null, head: null, help: false, ...parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (options.help) return options;
  options.base = options.base?.trim();
  options.head = options.head?.trim();
  if (!options.base) throw parseError("check-size-budget requires --base <ref>");
  // Same denylist rationale as normalizeBaseRef in scripts/lib/git-delta.mjs: the
  // git call runs via execFileSync's argv array (no shell), so this only
  // needs to reject shapes that are unsafe/malformed for OUR "<base>...<head>"
  // construction, not enumerate every valid git revision grammar. --head feeds
  // the identical range construction, so it gets the same denylist.
  assertPlausibleRef(options.base, "--base", parseError);
  if (options.head) assertPlausibleRef(options.head, "--head", parseError);
  return options;
}

const SHELL: CommandShell<Options, Payload, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCheckSizeBudgetCliArgs,
  operate: ({ base, head }, { repoRoot = process.cwd() }) => evaluatePrSizeBudget({ base: base ?? "", head: head ?? "HEAD", repoRoot }),
  argumentExit: 2,
  errorExit: () => 2,
  formatError: (error) => formatCliError(error, { usage: USAGE }),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
