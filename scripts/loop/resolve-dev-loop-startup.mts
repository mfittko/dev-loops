#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAuthoritativeStartupResumeBundle } from "@dev-loops/core/loop/public-dev-loop-routing";
import { GH_CALL_TIMEOUT_MS, ghJson, inspectNewerMergeSinceCheckpoint, resolvePendingRetrospectives } from "./_retrospective-checkpoint.mts";
// merge-pr and the tests read these three from here until the merge command imports the library.
export { inspectNewerMergeSinceCheckpoint, resolveHasNewerMergeSinceCheckpoint, resolvePendingRetrospectives } from "./_retrospective-checkpoint.mts";
import { ensureLaneRunContext, refreshRunContextHeartbeat, resolveNativeCodexContext, resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { resolveWorktreePath } from "@dev-loops/core/loop/handoff-envelope";
import { gitEnvNoDirOverrides, listWorktreeEntries } from "./_repo-root-resolver.mts";
import { shellWord } from "../lib/timeout-flag.mts";
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { isPlainBranchName, parseCommandArgs, parsePositiveInteger, runChild as liveRunChild } from "../_cli-primitives.mts";
import { execFileSync } from "node:child_process";
import { viewPr } from "../github/view-pr.mts";
import { editPullRequest } from "@dev-loops/core/github/pr-writes";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import {
  parseMainWorktreePath,
  parseAllWorktreePaths,
  classifyWorktreeIsolation,
} from "@dev-loops/core/loop/worktree-guard";
import {
  validateAsyncStartContext,
  buildAsyncStartRejection,
  resolveEffectiveAsyncStartMode,
  ASYNC_START_STATUS,
} from "@dev-loops/core/loop/async-start-contract";
import { detectRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { isCopilotLogin } from "@dev-loops/core/github/copilot-helpers";
import {
  OWNERSHIP_STATE,
  classifyOwnership,
  ownershipNeedsViewerLogin,
} from "@dev-loops/core/github/ownership-helpers";
import { buildIssueParentGhArgs, editIssue, keepSameRepoClosingRefs, parseIssueParent, selectPrClosingIssue, viewIssue } from "@dev-loops/core/github/issue-ops";
import { claimRunnerOwnership, RUNNER_OWNERSHIP_ERROR } from "./_pr-runner-coordination.mts";
import { resolveLinkedIssuesFromPr } from "./detect-pr-gate-coordination-state.mts";
import { closingRefs } from "./_slice-linkage.mts";
import { stripFencedCode } from "@dev-loops/core/loop/markdown-sections";
import { designSpikeFiles } from "@dev-loops/core/loop/usability-judge";
import { configLoadFailure, loadDevLoopConfig, resolveIssuelessEnabled, resolveWorkflowConfig } from "@dev-loops/core/config";
import { normalizeToBareBranch, resolveBaseBranch } from "../lib/git-delta.mts";
import { countLightModeFiles, lightModeCapState, resolveLightMode, touchesConfigSource } from "@dev-loops/core/loop/gate-dispatch-policy";
import { repoLinkedDocResolver } from "./detect-issue-refinement-artifact.mts";
import { detectScope, detectWorkingTreeChangedFiles } from "./detect-change-scope.mts";
import { evaluateWorkingTreeSizeBudget } from "./check-size-budget.mts";
import { createPiAdapter } from "@dev-loops/core/harness";
import { validatePlanFile } from "../refine/_plan-file-validator.mts";
import {
  validateSpikeExplorationSections,
  SPIKE_FILE_EXIT_MARKER_SECTION,
} from "../refine/_spike-file-validator.mts";
import { extractSection } from "../refine/_refine-helpers.mts";
import {
  evaluatePlanFileIntakeState,
  PLAN_FILE_REFINEMENT_SECTIONS,
} from "@dev-loops/core/loop/plan-file-intake-contract";
import { evaluateSpikeIntakeState } from "@dev-loops/core/loop/spike-intake-contract";
import { buildGrillFactsSnapshot } from "@dev-loops/core/loop/issue-refinement-artifact";
import {
  GRILL_STATE,
  SPEC_CHANGED_SINCE_GRILL_REASON,
  buildSpecChangeFactsGhArgs,
  interpretRefinementGrillState,
  parseSpecChangeFacts,
} from "@dev-loops/core/loop/refinement-grill-state";
import { LOGICAL_COLUMN, loadBoardConfig, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";
import { enqueueBoardItem } from "../github/create-pr.mts";
import { main as reconcileQueue } from "./_reconcile-queue.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

// detect-linked-issue-pr.mjs is a BUNDLED helper (package.json `files` ships
// scripts/), so it must resolve from this module's own installed location, not
// the target repoRoot. A non-vendored consumer's repoRoot has no scripts/ tree;
// resolving there threw "Cannot find module" and disabled linkage resolution.
// Matches the module-relative sibling pattern (ui-review-diagnose.mjs).
const SPEC_CHANGE_READ_FAILED_REASON = "spec_change_read_failed";
type Env = NodeJS.ProcessEnv;
type Config = Awaited<ReturnType<typeof loadDevLoopConfig>>["config"];
type StrategyKey = keyof typeof STRATEGY_OWNERSHIP_GATE;

/** The parsed options. */
interface Args extends OutputOptions {
  inputPath?: string;
  issue?: number;
  pr?: number;
  planFile?: string;
  spike?: string;
  lightweight?: boolean;
  base?: string;
  lightweightKey?: string;
  uiReview?: boolean;
  uxRefine?: boolean;
  review?: boolean;
  claim?: boolean;
  repo?: string;
  reconcile?: boolean;
}

/** The repository and issue of a read; the printed recoveries name them. */
interface IssueRead { repo: string; issue: number; repoRoot: string; env: Env }

/** The target of a canonical state. */
interface TargetLike { kind?: unknown; issue?: number | null; pr?: number | null; linkedPr?: unknown; branch?: unknown; phase?: unknown; parentIssue?: number }

/** The facts of a routed bundle that this command reads. */
interface BundleLike {
  canonicalState?: { target?: TargetLike | null; ownership?: unknown; nextActor?: unknown; status?: unknown; authorization?: unknown } | null;
  activeArtifact?: TargetLike | null;
  artifactState?: unknown;
  issueLinkageResolution?: unknown;
  loopState?: unknown;
  routeKind?: unknown;
  selectedGate?: unknown;
  executionMode?: unknown;
  waitSemantics?: unknown;
  selectedStrategy?: string | null;
  pendingRetrospectives?: unknown;
  nextAction?: unknown;
  configError?: unknown;
  [key: string]: unknown;
}

/** The canonical state that one of the input builders makes, or the --input file. */
interface StartupInput {
  currentState?: { target?: TargetLike | null; [key: string]: unknown };
  issueLinkageResolution?: string;
  issueBaseBranch?: string;
  canonicalSpecSource?: string;
  planFileExempt?: boolean;
  draftStart?: { nextAction: string } | null;
  readyStart?: { nextAction: string } | null;
  [key: string]: unknown;
}

/** The result that the command prints. */
interface StartupResult {
  ok: boolean;
  bundleKind?: unknown;
  selectedStrategy?: string;
  bundle?: BundleLike;
  nextAction?: unknown;
  runContext?: { runId?: unknown };
  warnings?: unknown;
  [key: string]: unknown;
}

/** The fields that a failed child or a typed refusal adds to its error. */
interface Failure {
  message?: string;
  stderr?: unknown;
  status?: number;
  code?: string;
  path?: string;
  reason?: string;
  detail?: unknown;
}

interface Seams {
  adapter?: ReturnType<typeof createPiAdapter>;
  runChild?: typeof liveRunChild;
  /** Set by the operation for the board self-heal after the output. */
  selfHeal?: { root: string; adapter: ReturnType<typeof createPiAdapter>; runChild?: typeof liveRunChild };
}

const regrillCommand = (issue: unknown) => `\`/dev-loops:loop-grill ${issue} --auto\` (or \`/loop-grill ${issue} --auto\` in the dev-loops repo itself)`;
const detectLinkedIssuePrScript = () => path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../github/detect-linked-issue-pr.mts",
);
const USAGE = `Usage:
  resolve-dev-loop-startup.mjs --issue <number>
  resolve-dev-loop-startup.mjs --pr <number>
  resolve-dev-loop-startup.mjs --input <path>
  resolve-dev-loop-startup.mjs --plan-file <path>
  resolve-dev-loop-startup.mjs --spike <path>
Resolve the authoritative public dev-loop startup/resume bundle.
Auto-resolves state from GitHub API, git remote, and settings when
--issue or --pr is used. Use --input for non-standard states.
Use --plan-file to start local planning from a phase-doc-format plan
(read-only: no tracker mutation, no issue/PR number).
Use --spike to start a time-boxed exploratory loop from a local spike
artifact (read-only: no tracker mutation, no issue/PR number).
Required (exactly one):
  --issue <n>    Target an issue by number (auto-resolves all state;
                 without an open PR it needs a clean grill: a results comment, a valid AC / DoD matrix (or linked refinement doc), Non-goals, a "## Simplest design" section and a "simplicity-review:" line, else it stops and prints the grill command)
                 A \`Design spike:\` line in the issue body refuses the start (open_design_spike), except with --ux-refine.
                 On Codex, a routed issue with committed work ahead of origin/<base> reports laneCommits and resumes at pre-PR review.
  --pr <n>       Target a PR by number (auto-resolves all state)
  --input <path>  Path to a JSON file with canonical-state payload
  --plan-file <path>  Path to a phase-doc-format plan to start locally
  --spike <path>  Path to a spike artifact to start a spike loop locally
Optional modifier:
  --repo <owner/name>  Confirm the resolved repository (case-insensitive); a mismatch exits 1 with a recovery. It never selects another repository.
  --claim        With --issue <n> or --pr <n> only: if the target is open and unassigned,
                 assign the current user (the only GitHub write of --claim itself; open targets only; it also writes the local run-context file), then start. The board claim runs separately for every started lane in a board-configured repo, with or without --claim. An issue without a clean grill stops first, before any claim write. Pass it
                 only when the user explicitly asked to start or continue that
                 exact target. With --pr, an unreadable linked issue refuses
                 the claim. Rejected with --review/--ui-review/--ux-refine/--input/
                 --plan-file/--spike and with no target. Outside native Codex, a
                 started --claim also reports runContext: it reuses the lane's
                 run id, or mints one into <linked worktree>/.pi/dev-loop-run-context.json
                 that later commands resolve without DEVLOOPS_RUN_ID. Outside a
                 linked worktree with no resolvable run id, --claim returns
                 needs_reconcile with the loop ensure-worktree command.
                 --pr --claim also takes the PR runner claim for that run id
                 (reported as runnerClaim); another run's claim returns
                 needs_reconcile with reason active_run_exists. --issue takes none.
  --review       With --pr only: route the PR to the read-only review strategy
                 instead of the default continue_on_pr path. Requires no
                 ownership. Rejected without --pr, or combined with --issue/
                 --input/--plan-file/--spike, and mutually exclusive with
                 --ui-review.
  --ui-review    With --pr only: route the PR to the ui_review strategy
                 (running-app review from an isolated worktree) instead of
                 the default continue_on_pr path.
                 Rejected without --pr, or combined with --issue/--input/
                 --plan-file/--spike, and mutually exclusive with --review.
  --ux-refine    With --issue <n> alone: route the issue to the read-only ux_refine
                 strategy (the UX persona study of the grill) on an issue whose grill is
                 not clean. It makes no claim, assignee, board, worktree, branch or PR
                 write and needs no ownership. An issue that has an open linked PR is refused
                 (the grill study belongs to the issue before its PR). Rejected with --claim, --lightweight, --review,
                 --ui-review, --base, --pr, --input, --plan-file, --spike and without
                 --issue; rerun with --issue <n> --ux-refine and no other selector.
  --lightweight  With --issue: use the PR body as the spec-of-record
                 (canonicalSpecSource: pr_body) — no phase/plan doc minted or
                 committed. Same gate sequence; only the backing artifact
                 differs. Rejected with --plan-file (its opposite). The secondary
                 heuristic (chore/fix commit type + no --plan-file + small change)
                 is a documented manual signal; --lightweight is the explicit,
                 deterministic trigger.
                 Used ALONE (no --issue/--pr/--input/--plan-file/--spike):
                 issue-less PR-first (#1210) — no tracker binding at all
                 (canonicalSpecSource: pr_body, no issue-keyed worktree
                 requirement). Gated on localImplementation.lightMode being
                 enabled AND the live change scope passing the shared
                 lightModeCapState predicate (weighted logic LOC against
                 maxLines, non-doc file count against maxFiles); fails closed
                 with a distinct reason (light mode disabled / scope
                 undetectable / over threshold / size_outcome_unavailable /
                 config_source_touch) requiring --issue above the threshold — unless
                 localImplementation.issueless is set, which sanctions
                 issue-less PR-first at ANY change scope (the whole eligibility
                 gate is skipped; gate dispatch still resolves review depth
                 from scope on its own).
  --base <branch> With --lightweight used alone: measure the change scope against
                 <branch> (the parent branch of a stacked local branch) instead
                 of the default branch. It must be an existing local or remote
                 branch other than the current branch.
  --lightweight-key <key> With --lightweight used alone: name the lane
                 phase-<key> in place of phase-lightweight-issueless. The key
                 has the form light-<16 lowercase hex>; pass
                 startup.lightweightKey from the work order.
  --no-reconcile Skip the board claim that runs before the bundle and the
                 best-effort board self-heal that normally runs after
                 the bundle is emitted. For read-only callers (e.g. the inspect
                 viewer's handoff-envelope preview): the self-heal is a write
                 path, and its in-flight gh fan-out keeps the process alive long
                 after the bundle is on stdout.
${JQ_OUTPUT_USAGE}

Exit codes:
  0  Success
  1  Argument error, runtime failure, or async-start contract rejection
  2  Invalid --jq filter`.trim();
// Upper bound on each awaited best-effort startup step (the board claim before the bundle and
// the reconcile after it) so a slow or hung gh can never delay startup completion. The claim
// also uses it as its one deadline and kills its gh children at the time left; the reconcile does not.
const STARTUP_RECONCILE_BUDGET_MS = 20000;
const STARTUP_BUDGET_EXPIRED = Object.freeze({ startupBudget: "expired" });
// Resolves with the work's value, or STARTUP_BUDGET_EXPIRED when the budget runs out first. The
// timer is unref'd so it never keeps the event loop alive on its own.
const raceStartupBudget = <T,>(work: Promise<T>) => Promise.race([
  work,
  new Promise((resolve) => { const t = setTimeout(() => resolve(STARTUP_BUDGET_EXPIRED), STARTUP_RECONCILE_BUDGET_MS); t.unref?.(); }),
]);

// The post-emit board self-heal is a WRITE path with its own `gh` fan-out. It
// runs only for a target-resolving invocation, and never for the read-only
// review and ux_refine routes or a caller that passed --no-reconcile (the inspect viewer's
// handoff-envelope preview).
export function shouldRunStartupReconcile(options: Partial<Args>) {
  return options.review !== true
    && options.uxRefine !== true
    && options.reconcile !== false
    && (options.issue !== undefined || options.pr !== undefined);
}
// Static pointer for whichever session runs `loop startup`. It names
// where the sanctioned tooling surface is documented and never copies the list, so
// a wrapper added to SANCTIONED_COMMANDS needs no edit here.
export const OPERATOR_BRIEFING =
  "Sanctioned GitHub-operation tooling is indexed in scripts/loop/sanctioned-commands.mjs (SANCTIONED_COMMANDS). Ownership rules, including the orchestrator-owned operations, are in skills/docs/main-agent-contract.md#sanctioned-tooling.";
const SHARED_PUBLIC_CONTRACT = "skills/docs/public-dev-loop-contract.md";
const SHARED_RETROSPECTIVE_CONTRACT = "skills/docs/retrospective-checkpoint-contract.md";
const STRATEGY_REQUIRED_READS = {
  local_implementation: [
    SHARED_PUBLIC_CONTRACT,
    "skills/local-implementation/SKILL.md",
  ],
  issue_intake: [
    SHARED_PUBLIC_CONTRACT,
    "skills/copilot-pr-followup/SKILL.md",
    "skills/docs/copilot-loop-operations.md",
    "skills/docs/issue-intake-procedure.md",
    "skills/docs/pre-pr-review-contract.md",
  ],
  copilot_pr_followup: [
    SHARED_PUBLIC_CONTRACT,
    "skills/copilot-pr-followup/SKILL.md",
    "skills/docs/copilot-loop-operations.md",
  ],
  external_pr_followup: [
    SHARED_PUBLIC_CONTRACT,
    "skills/copilot-pr-followup/SKILL.md",
    "skills/docs/copilot-loop-operations.md",
  ],
  reviewer_fixer: [
    SHARED_PUBLIC_CONTRACT,
    "skills/copilot-pr-followup/SKILL.md",
    "skills/docs/copilot-loop-operations.md",
  ],
  wait_watch: [
    SHARED_PUBLIC_CONTRACT,
    "skills/docs/wait-watch-procedure.md",
  ],
  final_approval: [
    SHARED_PUBLIC_CONTRACT,
    SHARED_RETROSPECTIVE_CONTRACT,
    "skills/copilot-pr-followup/SKILL.md",
    "skills/docs/copilot-loop-operations.md",
    "skills/final-approval/SKILL.md",
  ],
  ui_review: [
    SHARED_PUBLIC_CONTRACT,
    "skills/ui-review/SKILL.md",
  ],
  review: [
    SHARED_PUBLIC_CONTRACT,
    "skills/review/SKILL.md",
  ],
  ux_refine: [
    "skills/loop-grill/SKILL.md",
    "skills/docs/main-agent-contract.md",
  ],
  none: [SHARED_PUBLIC_CONTRACT],
};
const STRATEGY_ASYNC_DISPATCH = {
  local_implementation: false,
  issue_intake: true,
  copilot_pr_followup: true,
  external_pr_followup: true,
  reviewer_fixer: true,
  wait_watch: true,
  final_approval: false,
  ui_review: false,
  ux_refine: false,
  review: false,
  none: false,
};
// Single-contributor ownership gate scope (ADR 0042, refining ADR 0033's
// universal gate): only code-changing or merge-authoritative sub-loops
// require ownership. Pure read/observe strategies (plain review, running-app
// review, or waiting/watching an in-flight external run) never claim or write anything,
// so a reviewer must be able to run them against work they do not own.
// Unknown/unlisted strategies resolve to gated via the `?? true` fallback
// below — fail closed, matching every other unknown-key posture in this file.
export const STRATEGY_OWNERSHIP_GATE = {
  local_implementation: true,
  issue_intake: true,
  copilot_pr_followup: true,
  external_pr_followup: true,
  reviewer_fixer: true,
  final_approval: true,
  ui_review: false,
  ux_refine: false,
  review: false,
  wait_watch: false,
};
export function ownershipGateAppliesToStrategy(strategyKey: string) {
  return STRATEGY_OWNERSHIP_GATE[strategyKey as StrategyKey] ?? true;
}
const parseError = (message: string) => buildParseError(USAGE)(message);
const flag: OptionSpec = { type: "boolean", inline: "ignore" };
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  input: { type: "string" },
  issue: { type: "string" },
  pr: { type: "string" },
  "plan-file": { type: "string" },
  spike: { type: "string" },
  lightweight: flag,
  base: { type: "string" },
  // A missing or empty value must name the form and the recovery too.
  "lightweight-key": { type: "string", optional: true },
  "ui-review": flag,
  "ux-refine": flag,
  review: flag,
  claim: flag,
  repo: { type: "string" },
  // Read-only callers (the inspect viewer's envelope preview) must not trigger
  // the board self-heal: it is a WRITE path, and its in-flight `gh` fan-out
  // keeps the process alive long after the bundle is on stdout.
  "no-reconcile": flag,
};
export function parseResolveDevLoopStartupCliArgs(argv: string[]): Args {
  const { input, noReconcile, issue, pr, ...args } = parseCommandArgs<Omit<Args, "issue" | "pr"> & { input?: string; noReconcile?: boolean; issue?: string; pr?: string }>(argv, OPTIONS, parseError, { positionalLabel: null, flagPattern: /^--/u });
  const options: Args = {
    help: false,
    inputPath: input,
    issue: undefined,
    pr: undefined,
    planFile: undefined,
    spike: undefined,
    lightweight: false,
    uiReview: false,
    uxRefine: false,
    review: false,
    claim: false,
    reconcile: !noReconcile,
    ...args,
  };
  if (options.help) return options;
  if (issue !== undefined) options.issue = parsePositiveInteger(issue, "--issue", parseError);
  if (pr !== undefined) options.pr = parsePositiveInteger(pr, "--pr", parseError);
  if (options.base?.startsWith("-")) throw parseError("--base <branch> must not start with '-'.");
  if (options.lightweightKey !== undefined && !/^light-[0-9a-f]{16}$/.test(options.lightweightKey)) {
    throw parseError("--lightweight-key must have the form light-<16 lowercase hex>: pass startup.lightweightKey from the work order, or omit --lightweight-key.");
  }
  // --ux-refine is the read-only UX-refinement route of one issue: no other selector may combine with it (a claim or a lightweight spec would write before the design is decided).
  if (options.uxRefine && (options.issue === undefined || options.pr !== undefined || options.inputPath !== undefined || options.planFile !== undefined || options.spike !== undefined || options.claim || options.lightweight || options.review || options.uiReview || options.base !== undefined)) {
    throw parseError("--ux-refine is only valid with --issue <n> alone (rejected with --claim, --lightweight, --review, --ui-review, --base, --pr, --input, --plan-file, --spike, or with no --issue): rerun with --issue <n> --ux-refine and no other selector.");
  }
  const lightweightAlone = options.lightweight && [options.issue, options.pr, options.inputPath, options.planFile, options.spike].every((v) => v === undefined);
  if (options.base !== undefined && !lightweightAlone) {
    throw parseError("--base <branch> is only valid with --lightweight used alone (issue-less PR-first).");
  }
  if (options.lightweightKey !== undefined && !lightweightAlone) {
    throw parseError("--lightweight-key <key> is only valid with --lightweight used alone (issue-less PR-first): rerun with --lightweight --lightweight-key <key> and no other selector, or omit --lightweight-key.");
  }
  const modeCount = [options.inputPath, options.issue, options.pr, options.planFile, options.spike].filter(v => v !== undefined).length;
  if (modeCount > 1) {
    throw parseError("--issue, --pr, --input, --plan-file, and --spike are mutually exclusive; provide exactly one");
  }
  // --ui-review is a PR-only selector: valid only alongside --pr, never with
  // --issue/--input/--plan-file/--spike, and never alone. Checked ahead of the
  // "no mode selected" error below so its rejection reason names --ui-review
  // specifically rather than falling through to the generic message.
  if (options.uiReview && options.pr === undefined) {
    throw parseError("--ui-review is only valid with --pr <n> (rejected with --issue, --input, --plan-file, --spike, or with no --pr).");
  }
  // --review is the plain read-only counterpart to --ui-review and is likewise
  // valid only for an explicitly selected PR target.
  if (options.review && options.pr === undefined) {
    throw parseError("--review is only valid with --pr <n> (rejected with --issue, --input, --plan-file, --spike, or with no --pr).");
  }
  // --claim is the one assignee write; valid only for an explicit --issue/--pr
  // target and never with the read-only review routes.
  if (options.claim && (options.issue === undefined && options.pr === undefined || options.review || options.uiReview)) {
    throw parseError("--claim is only valid with --issue <n> or --pr <n> (rejected with --review, --ui-review, --input, --plan-file, --spike, or with no target).");
  }
  if (options.review && options.uiReview) {
    throw parseError("--review and --ui-review are mutually exclusive selectors; provide only one.");
  }
  // --lightweight is normally a MODIFIER (not a 6th mode): it makes the PR body
  // the spec-of-record for the --issue local path. Used ALONE (modeCount === 0)
  // it is instead the issue-less PR-first trigger — no tracker
  // binding at all — so the "no mode selected" error is skipped in that case.
  if (modeCount === 0 && !options.lightweight) {
    throw parseError("--input <path>, --issue <n>, --pr <n>, --plan-file <path>, --spike <path>, or --lightweight (issue-less PR-first) is required");
  }
  // --lightweight is the opposite of --plan-file (which commits a durable plan
  // doc as the spec) regardless of mode.
  if (options.lightweight && options.planFile !== undefined) {
    throw parseError("--lightweight and --plan-file are opposites: --plan-file commits a durable plan doc as the spec-of-record, --lightweight makes the PR body the spec. Provide only one.");
  }
  // When another mode IS selected, --lightweight only composes with --issue
  // (not --pr/--input/--spike). Used with no mode selected at all, it is the
  // issue-less PR-first trigger handled above.
  if (options.lightweight && modeCount > 0 && options.issue === undefined) {
    throw parseError("--lightweight is a modifier for the --issue path (the PR body becomes the spec-of-record). Combine it with --issue <n>, or use --lightweight alone (no other mode flag) for the issue-less PR-first path.");
  }
  return options;
}
// A typed startup refusal: the message starts with the reason token.
function startupRefusal(reason: string, message: string, detail: object | undefined, recovery: string) {
  return Object.assign(new Error(`${reason}: ${message}`), { reason, detail, recovery });
}
// The branch the issue body names on a `Base branch:` line, or null without one. The value reaches a printed shell command.
function issueBodyBaseBranch(body: string, { repo, issue, repoRoot, env }: IssueRead) {
  const lines = stripFencedCode(body).match(/^Base branch:.*$/gm) ?? [];
  if (lines.length === 0) return null;
  const values = lines.map((line) => /^Base branch:[ \t]*`([^`]*)`/.exec(line)?.[1] ?? line);
  // Callers prepend origin/, so a value that already carries it is reduced first.
  const branch = values.length === 1 ? normalizeToBareBranch(values[0]) : "";
  if (isPlainBranchName(branch)) return branch;
  const recovery = `Leave one \`Base branch:\` line that names a plain branch in backticks, then run \`${cliLauncher(shellWord(repoRoot), env)} issue edit --repo ${repo} --issue ${issue} --body-file <file>\` and rerun startup.`;
  throw startupRefusal("base_branch_line_invalid",
    `issue #${issue} needs at most one \`Base branch:\` line with a plain branch name ([A-Za-z0-9._/-], no leading - or /, no ..); found ${JSON.stringify(values)}. ${recovery}`,
    { values }, recovery);
}
// A usability study writes `Design spike: <path>` into an issue body. The line holds implementation until it is removed.
function refuseOpenDesignSpike(body: string | undefined, { repo, issue, repoRoot, env }: IssueRead) {
  const [file] = designSpikeFiles(body);
  if (file === undefined) return;
  // exit-spike has no CLI route, so the recovery names the script itself.
  // The launcher runs in --repo-root, and the spike path is relative to the study checkout, which startup does not know.
  const exitSpike = resolveRuntimeHarness(env) === "claude"
    ? "dev-loops-run --repo-root <checkout that ran the study> scripts/refine/exit-spike.mjs"
    : `node ${shellWord(fileURLToPath(new URL("../refine/exit-spike.mts", import.meta.url)))}`;
  const recovery = `Complete the Recommendation of the spike file, run \`${exitSpike} --spike-file ${shellWord(file)} --disposition discard\` (or \`--disposition graduate --plan-file <path>\`) in the checkout that ran the study, remove the \`Design spike:\` line with \`${cliLauncher(shellWord(repoRoot), env)} issue edit --repo ${repo} --issue ${issue} --body-file <file>\`, and run startup again. When the spike file is not reachable from the checkout that ran the study or from this one, remove the line and record the reason in an issue comment.`;
  throw startupRefusal("open_design_spike",
    `issue #${issue} has an open design spike (${JSON.stringify(file)}), so implementation does not start. ${recovery}`,
    { spike: file }, recovery);
}
// The issue body for the design spike check. A failed read throws; only the offline phase-docs start catches it, warns and starts.
async function readIssueBody({ repo, issue, env }: IssueRead) {
  return (await readIssue(repo, issue!, "body", env)).body;
}
// Each signal also covers the pacing wait and the backoff, and a claim sends several requests.
const GH_READ_TIMEOUT_MS = 60_000;
const GH_CLAIM_TIMEOUT_MS = 120_000;
const ghRuntime = (env: Env, timeoutMs = GH_READ_TIMEOUT_MS) => ({ env, signal: AbortSignal.timeout(timeoutMs) });
async function readIssue(repo: string, issue: number | string, fields: string, env: Env) {
  return (await viewIssue({ repo, issue, fields }, ghRuntime(env))).issue;
}
// Printed recoveries name dev-loops-run only under Claude; other harnesses get the registered dev-loops bin.
function cliLauncher(root: string, env: Env) {
  return resolveRuntimeHarness(env) === "claude" ? `dev-loops-run --repo-root ${root} cli/index.mjs` : "dev-loops";
}
// Adds the same-repository sub-issue parent to a target that binds an issue. Informational only: no authority.
function attachParentIssue(target: TargetLike, repo: string, repoRoot: string, env: Env) {
  const parentIssue = parseIssueParent(ghJson(buildIssueParentGhArgs({ repo, number: target.issue! }), repoRoot, env), repo);
  if (parentIssue !== null) target.parentIssue = parentIssue;
}
function mapGhState(ghState: unknown) {
  const s = String(ghState).toUpperCase();
  if (s === "OPEN") return "open";
  if (s === "CLOSED") return "closed";
  if (s === "MERGED") return "merged";
  throw new Error(`Unknown GitHub state: "${ghState}"`);
}
function buildNeedsReconcileStartupResult(bundle: BundleLike, nextAction: string, pendingRetrospectives?: unknown) {
  const reconciliationBundle = {
    ...bundle,
    bundleKind: "needs_reconcile",
    routeKind: "needs_reconcile",
    selectedGate: "fail_closed_reconcile",
    selectedStrategy: null,
    nextAction,
    pendingRetrospectives,
  };
  return {
    ok: true,
    bundleKind: "needs_reconcile",
    selectedStrategy: "none",
    requiredReads: STRATEGY_REQUIRED_READS.none,
    operatorBriefing: OPERATOR_BRIEFING,
    nextAction,
    canonicalStateSummary: summarizeCanonicalState(reconciliationBundle),
    bundle: reconciliationBundle,
  };
}
// Single-contributor ownership gate: resolved once per CLI run and memoized,
// since both the --issue and --pr paths (and, within the --pr path, the
// linked-issue check) may need it. `gh api user` failing means we cannot
// verify OR claim ownership at all, so it fails closed with its own distinct
// reason rather than falling back to a default.
type ViewerLoginMemo = { login: string | null };
function resolveViewerLogin(memo: ViewerLoginMemo, cwd: string, env: Env): string {
  if (memo.login !== null) return memo.login;
  let login;
  try {
    login = ghJson(["api", "user"], cwd, env)?.login;
  } catch (err) {
    throw new Error(
      `Unable to resolve the current GitHub viewer login (gh api user failed: ${err instanceof Error ? err.message : String(err)}); cannot verify or claim single-contributor ownership — fail closed, do not start. Check \`gh auth status\` and retry.`,
    );
  }
  if (typeof login !== "string" || login.length === 0) {
    throw new Error(
      "gh api user returned no login; cannot verify or claim single-contributor ownership — fail closed, do not start.",
    );
  }
  memo.login = login;
  return login;
}
// Classify assignees against the viewer, resolving the viewer login only when
// a non-copilot assignee is present (keeps the copilot flow and the genuinely
// empty-assignees case immune to viewer-login resolution failures).
type Assignees = Parameters<typeof classifyOwnership>[0];
function resolveOwnershipState(assignees: Assignees, memo: ViewerLoginMemo, cwd: string, env: Env) {
  const viewerLogin = ownershipNeedsViewerLogin(assignees) ? resolveViewerLogin(memo, cwd, env) : null;
  return classifyOwnership(assignees, viewerLogin);
}
// Unassigned work is impossible by construction: the startup resolver
// requires assigned_to_me and fails closed on anything else. assigned_to_other
// names the foreign assignee(s); unassigned names the exact claim command so
// the caller can self-heal (claim, then re-run) instead of guessing, or, with
// the in-process --claim (open targets only), claims once and proceeds.
async function enforceOwnershipGate(ownership: ReturnType<typeof classifyOwnership>, { describeArtifact, claimCommand, addViewerAsAssignee, claim, claimRequested = false, env, reviewRouteHint = "" }: { describeArtifact: string; claimCommand: string; addViewerAsAssignee: () => Promise<unknown>; claim: boolean; claimRequested?: boolean; env: Env; reviewRouteHint?: string }) {
  if (ownership.state === OWNERSHIP_STATE.ASSIGNED_TO_OTHER) {
    throw new Error(
      `${describeArtifact} is assigned to ${ownership.foreignLogins.join(", ")}, not the current viewer; fail closed — do not start. Have the owner unassign it, or pick a different item.${reviewRouteHint}`,
    );
  }
  if (ownership.state === OWNERSHIP_STATE.UNASSIGNED) {
    if (claim) {
      // The only write: add the viewer as assignee, then continue as owner.
      // Outside the try so the guard's error is not rewrapped as "could not be claimed".
      assertGithubWriteStubbedInTestMode(null, "startup claim", { env });
      try {
        await addViewerAsAssignee();
      } catch (err) {
        throw new Error(`${describeArtifact} could not be claimed (${err instanceof Error ? err.message : String(err)}); fail closed — do not start.`);
      }
      return;
    }
    if (claimRequested) {
      throw new Error(
        `${describeArtifact} is not claimed by any contributor and --claim was not applied (the target is not open, or its assignees or state could not be read); fail closed — do not start.${reviewRouteHint}`,
      );
    }
    throw new Error(
      `${describeArtifact} is not claimed by any contributor; fail closed — do not start. If the user explicitly asked to start or continue this target, re-run the same command with --claim, or claim it first: ${claimCommand}${reviewRouteHint}`,
    );
  }
}
// Read-only inspection tools (e.g. `info.mjs`, which previews routing without
// starting or claiming anything) opt out of the ownership gate with this var —
// it must NEVER be set on a sanctioned start/continue path.
const OWNERSHIP_GATE_BYPASS_VAR = "DEVLOOPS_OWNERSHIP_BYPASS";
function ownershipGateBypassed(env: Env) {
  return (env?.[OWNERSHIP_GATE_BYPASS_VAR] ?? "").trim() === "1";
}
function resolveTargetPreference(cwd: string) {
  const devloopsCandidates = [
    path.join(cwd, ".devloops"),
    path.join(cwd, ".devloops.yaml"),
    path.join(cwd, ".devloops.yml"),
    path.join(cwd, ".devloops.json"),
  ];
  // Check .devloops first (bare or with extension).
  // Bare files try YAML first, then JSON fallback (consistent with
  // config.mts findConfigFile behavior).
  for (const devloopsPath of devloopsCandidates) {
    try {
      const raw = readFileSync(devloopsPath, "utf8");
      let val;
      if (devloopsPath.endsWith(".json")) {
        val = JSON.parse(raw)?.strategy;
      } else if (devloopsPath.endsWith(".yaml") || devloopsPath.endsWith(".yml")) {
        const m = raw.match(/^strategy:\s*["']?([^"'\s]+)["']?/m);
        val = m ? m[1] : undefined;
      } else {
        // Bare file (no recognized extension) — YAML first, JSON fallback
        const m = raw.match(/^strategy:\s*["']?([^"'\s]+)["']?/m);
        if (m) {
          val = m[1];
        } else {
          try {
            val = JSON.parse(raw)?.strategy;
          } catch {
            // Not valid JSON either — fall through
          }
        }
      }
      if (val === "local-first") return "prefer_local";
      // "tracker-first" is the canonical value (the tracker-agnostic seam);
      // "github-first" is still accepted here as the deprecated alias (this
      // scraper reads the raw file directly, bypassing config.mts's own
      // alias normalization, so it must recognize both literals itself).
      if (val === "tracker-first" || val === "github-first") return "prefer_github_first";
    } catch {
    }
  }
  return "prefer_local";
}
function normalizeConfigInputSource(value: unknown) {
  if (value === "phase-docs") return "phase-docs";
  if (value === "tracker") return "tracker";
  return "tracker";
}
/**
 * Draft-start route marker for an existing draft PR. The route enters
 * `draft_gate` while the PR stays draft. The gate-coordination pre-flight owns
 * the per-head decision: `run_draft_gate` when the current head has no clean
 * verdict, `report_blocked` with the spec-precondition reason when no spec
 * exists. Ready-for-review and the Copilot request stay forbidden until a clean
 * current-head `draft_gate` verdict exists.
 */
export function buildDraftStart({ repo, pr }: { repo: string; pr: number }) {
  const preflight = `dev-loops loop gate-coordination --repo ${repo} --pr ${pr}`;
  return {
    reviewGate: "draft_gate",
    preflight,
    nextAction: `PR #${pr} is an existing draft: a valid start target. Run the draft-start pre-flight \`${preflight}\` and follow its nextAction (\`run_draft_gate\` enters draft_gate while the PR stays draft; \`report_blocked\` reports the spec precondition and stops). The Copilot handoff's \`pr_draft\` stop belongs to the Copilot-only follow-up path and is not an abort here. Do not mark ready or request Copilot review until a clean current-head draft_gate verdict exists.`,
  };
}
/** Ready-start route marker for an open, ready PR the viewer owns: the gate-coordination pre-flight selects the next gate step. */
export function buildReadyStart({ repo, pr }: { repo: string; pr: number }) {
  const preflight = `dev-loops loop gate-coordination --repo ${repo} --pr ${pr}`;
  return {
    reviewGate: "pre_approval_gate",
    preflight,
    nextAction: `PR #${pr} is an open, ready PR owned by this loop: a valid start target. Run the ready-start pre-flight \`${preflight}\` and follow its nextAction.`,
  };
}
/** The call selects an issue or a PR. */
interface AutoInput {
  issue?: number;
  pr?: number;
  cwd: string;
  targetPreference?: string;
  inputSource?: unknown;
  uiReview?: boolean;
  uxRefine?: boolean;
  review?: boolean;
  claim?: boolean;
  expectedIssue?: number;
  env?: Env;
}
export async function buildAutoResolvedInput({ issue, pr: selectedPr, cwd, targetPreference, inputSource, uiReview = false, uxRefine = false, review = false, claim = false, expectedIssue, env = process.env }: AutoInput): Promise<StartupInput> {
  // `!`: the PR path runs only without an issue, and then the call selects a PR.
  const pr = selectedPr!;
  // The viewer-login memo dedupes gh calls WITHIN one resolution (PR +
  // linked-issue checks); it is local so overlapping resolutions never share a login.
  const viewerLoginMemo: ViewerLoginMemo = { login: null };
  let repoRoot = cwd;
  try {
    repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env: gitEnvNoDirOverrides(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
  }
  const repo = detectRepoSlug(repoRoot);
  if (!repo) {
    throw new Error("Repo auto-detection failed. Set origin remote or use --input.");
  }
  if (issue !== undefined) {
    const resolvedTargetPreference = targetPreference ?? resolveTargetPreference(repoRoot);
    const resolvedInputSource = normalizeConfigInputSource(inputSource);
    if (!uxRefine && resolvedTargetPreference === "prefer_local" && resolvedInputSource === "phase-docs") {
      // A phase-docs start works offline, so an unreadable body warns here and holds nothing.
      let body;
      const spikeWarnings = [];
      try {
        body = await readIssueBody({ repo, issue, repoRoot, env });
      } catch (error) {
        spikeWarnings.push(`designSpike: issue #${issue} could not be read, so no open design spike was checked: ${(error as Failure | null)?.message ?? error}`);
      }
      refuseOpenDesignSpike(body, { repo, issue, repoRoot, env });
      return {
        ...(spikeWarnings.length ? { warnings: spikeWarnings } : {}),
        intent: "start_issue_locally",
        mode: "bounded_handoff",
        targetPreference: resolvedTargetPreference,
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
        issueReadiness: "not_applicable",
        issueAssignmentState: "not_applicable",
        loopState: "implementation_pending",
        currentState: {
          target: { kind: "local_phase", issue, pr: null, linkedPr: null, branch: null, phase: `issue-${issue}` },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
      };
    }
    const warnings = [];
    let linkagePayload = null;
    try {
      const linkageJson = execFileSync(process.execPath, [
        detectLinkedIssuePrScript(),
        "--repo", repo, "--issue", String(issue),
      ], { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      linkagePayload = JSON.parse(linkageJson);
    } catch (err) {
      // Fail closed: a transient gh failure must NOT fabricate
      // `resolved_no_open_pr` — that self-consistent default would route an
      // issue that HAS an open linked PR to `issue_intake`, which the router
      // cannot catch. Refuse rather than guess.
      throw new Error(
        `issueLinkageResolution: linked-PR detection failed for issue #${issue} (${err instanceof Error ? err.message : String(err)}) — refusing to fabricate "resolved_no_open_pr" because a transient failure would misroute an issue that has an open linked PR. Re-run once GitHub/detect-linked-issue-pr is reachable.`,
      );
    }
    if (uxRefine && linkagePayload?.hasOpenLinkedPr) {
      throw new Error(`--ux-refine refused: issue #${issue} already has open linked PR #${linkagePayload.prNumber}, and UX refinement runs before implementation. Continue the PR with \`loop startup --pr ${linkagePayload.prNumber}\`.`);
    }
    if (linkagePayload?.hasOpenLinkedPr) {
      // Checked before the PR route, which never reads the line.
      refuseOpenDesignSpike(await readIssueBody({ repo, issue, repoRoot, env }), { repo, issue, repoRoot, env });
      // The linked PR is found via timeline events; the PR route checks its
      // own closing issue against `expectedIssue` before any claim write.
      return buildAutoResolvedInput({ pr: linkagePayload.prNumber, cwd: repoRoot,
        targetPreference: resolvedTargetPreference, inputSource, claim, expectedIssue: issue, env });
    }
    let issueReadinessReason;
    let grillState;
    let issueBody = "";
    // GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL: the issue is ready exactly when its grill is clean.
    let issueReadiness = "ready";
    // The UX refinement is part of the grill, so it runs on an issue whose grill is not clean and reads no grill state.
    if (!uxRefine) {
      try {
        const facts = parseSpecChangeFacts(ghJson(buildSpecChangeFactsGhArgs({ repo, number: issue }), repoRoot, env));
        issueBody = facts.body;
        const snapshot = buildGrillFactsSnapshot({
          body: facts.body,
          comments: facts.comments,
          bodyLastEditedAt: facts.lastEditedAt,
          commentsTruncated: facts.commentsTruncated,
          // Same repo-anchored resolver as runPickupRefinementGate, so both agree on a linked-doc-only issue.
          resolveLinkedDoc: repoLinkedDocResolver(repoRoot),
        });
        // ADR 4135 (r26): a spec change after the grill warns here and stops nothing; every later check still runs.
        if (snapshot.specChangedSinceGrill) {
          warnings.push(`grill: GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL (${SPEC_CHANGED_SINCE_GRILL_REASON}): a comment or body edit came after what the latest grill results comment covers. Run the delta re-grill with ${regrillCommand(issue)}.`);
        }
        const grill = interpretRefinementGrillState({ ...snapshot, specChangedSinceGrill: false });
        grillState = { state: grill.state, reason: grill.reason ?? null };
        if (grill.state !== GRILL_STATE.GRILL_CLEAN) {
          issueReadiness = "needs_clarification";
          issueReadinessReason = grill.reason ?? grill.state;
        }
      } catch (error) {
        issueReadiness = "needs_clarification";
        issueReadinessReason = SPEC_CHANGE_READ_FAILED_REASON;
        warnings.push(`issueReadiness: using default "${issueReadiness}" — spec-change read failed: ${(error as Failure | null)?.message ?? error}`);
      }
    }
    // Refuses before any claim write. A failed spec-change read leaves the body empty and stops the start above.
    refuseOpenDesignSpike(issueBody, { repo, issue, repoRoot, env });
    const issueBaseBranch = issueBodyBaseBranch(issueBody, { repo, issue, repoRoot, env });
    // Single-contributor ownership gate: a failed read defaults to an empty
    // assignee list (today's warn+default posture for the READ).
    // Classification here uses `classifyOwnership(assignees, null)` — never
    // the viewer login — because the copilot check short-circuits before any
    // viewer comparison, so this is always safe regardless of gate/bypass
    // state and is enough to derive issueAssignmentState (which only
    // distinguishes copilot vs not-copilot; see the comment below). The real
    // ownership-gate enforcement (which does need the viewer login to tell
    // assigned_to_me from assigned_to_other) is deferred below, after peeking
    // the strategy the pure routing evaluator would select for this
    // canonical state.
    let assignees = [];
    let assigneesRead = false;
    try {
      const assigneesJson = await readIssue(repo, issue, "assignees", env);
      assignees = assigneesJson.assignees || [];
      assigneesRead = true;
    } catch {
      warnings.push('issueAssignmentState: using default "unassigned" — gh issue view failed');
    }
    const routingOwnership = classifyOwnership(assignees, null);
    // Only assigned_to_me and assigned_to_copilot pass the gate below. The pure
    // routing evaluator's issueAssignmentState authoritative issue-state input
    // (not a variation parameter — see public-dev-loop-contract.md) only
    // distinguishes copilot vs not-copilot (DEV_LOOP_ISSUE_ASSIGNMENT_STATE has
    // no assigned_to_me value) — assigned_to_me is passed through as
    // "unassigned" for that purpose; the gate below already proves the viewer
    // is the sole human owner whenever it applies.
    const issueAssignmentState = routingOwnership.state === OWNERSHIP_STATE.ASSIGNED_TO_COPILOT
      ? "assigned_to_copilot"
      : "unassigned";
    const loopState = uxRefine ? "issue_ux_refine_start" : "issue_intake_start";
    const result = {
      intent: uxRefine ? "refine_issue_ux" : "start_issue_locally",
      mode: "bounded_handoff",
      targetPreference: resolvedTargetPreference,
      artifactState: "not_applicable",
      issueLinkageResolution: "resolved_no_open_pr",
      issueReadiness,
      ...(issueReadinessReason ? { issueReadinessReason } : {}),
      ...(grillState ? { grillState } : {}),
      ...(issueBaseBranch ? { issueBaseBranch } : {}),
      issueAssignmentState,
      loopState,
      warnings: warnings.length > 0 ? warnings : undefined,
      currentState: {
        target: { kind: "issue", issue, pr: null, linkedPr: null, branch: null, phase: null },
        ownership: "local",
        nextActor: "local",
        status: "active",
        authorization: "authorized",
      },
    };
    // Scoped single-contributor ownership gate (ADR 0042): peek the strategy
    // the pure routing evaluator would select for this exact canonical
    // state, then enforce ownership only when that strategy is gated
    // (STRATEGY_OWNERSHIP_GATE). The peek skips the ownership check for the
    // exempt ux_refine strategy on the --issue path, so a --ux-refine start
    // runs on an issue assigned to another user or to no one. It is the one
    // mechanism, shared with the --pr path below. Bypassed
    // (read-only inspection, e.g. info.mjs) skips enforcement entirely,
    // regardless of strategy — resolveAuthoritativeStartupResumeBundle itself
    // never shells out, so this peek costs no extra gh calls.
    // The parent read runs before any claim write, so a failed read leaves no assignment. A grill stop starts no unit and reads no parent.
    if (!issueReadinessReason) attachParentIssue(result.currentState.target, repo, repoRoot, env);
    if (!ownershipGateBypassed(env)) {
      const peekedStrategy = resolveAuthoritativeStartupResumeBundle(result).selectedStrategy ?? "none";
      if (ownershipGateAppliesToStrategy(peekedStrategy)) {
        const ownership = resolveOwnershipState(assignees, viewerLoginMemo, repoRoot, env);
        // A grill stop keeps the foreign-owner refusal and skips the claim write and the unassigned refusal.
        if (issueReadinessReason && ownership.state !== OWNERSHIP_STATE.ASSIGNED_TO_OTHER) return result;
        // --claim only claims an OPEN issue; the extra state read runs only
        // when a claim write is actually possible.
        let claimNow = false;
        // Claim only after a successful assignees read that showed no assignee.
        if (claim && assigneesRead && routingOwnership.state === OWNERSHIP_STATE.UNASSIGNED) {
          try {
            claimNow = (await readIssue(repo, issue, "state", env)).state === "OPEN";
          } catch {
            // Unreadable state: fall through to the existing refusal.
          }
        }
        // Plain review is PR-only, so issue ownership errors intentionally do
        // not suggest the review selector.
        await enforceOwnershipGate(ownership, {
          describeArtifact: `Issue #${issue}`,
          claimCommand: `dev-loops-run scripts/github/edit-issue.mjs --repo ${repo} --issue ${issue} --add-assignee @me`,
          addViewerAsAssignee: () => editIssue({ repo, issue, addAssignees: ["@me"] }, ghRuntime(env, GH_CLAIM_TIMEOUT_MS)),
          claim: claimNow,
          claimRequested: claim,
          env,
        });
      }
    }
    return result;
  }
  let artifactState;
  let prAssignees: Assignees = [];
  let linkedIssueNumbers = [];
  let prDraft = false;
  let prRead = false;
  // `!`: an unread PR refuses below; only --ui-review reads on without it, as before.
  let prJson!: {
    author?: { login?: string };
    state?: unknown;
    mergedAt?: unknown;
    assignees?: Assignees;
    closingIssuesReferences?: { number?: number }[];
    body?: string;
    isDraft?: boolean;
  };
  try {
    // Closing references to another repository never bind a target or feed the ownership guard.
    prJson = keepSameRepoClosingRefs((await viewPr({ repo, pr, fields: "author,state,mergedAt,assignees,closingIssuesReferences,body,isDraft" }, ghRuntime(env))).pr, repo);
    artifactState = prJson.mergedAt ? "merged" : mapGhState(prJson.state);
    prAssignees = prJson.assignees || [];
    prDraft = prJson.isDraft === true;
    prRead = true;
  } catch {
    // A plain review is ownership-exempt, so unlike the gated strategies the
    // ownership gate cannot backstop an unreadable PR: fail closed rather than
    // fabricate artifactState for a PR we could not read
    // (FACADE-STATUS-AUTHORITATIVE-FAIL-CLOSED). --ui-review deliberately keeps
    // its existing posture; harmonizing the two is a separate change.
    if (review) {
      throw new Error(`PR #${pr} could not be read; fail closed — do not start a review against an unresolvable PR.`);
    }
    artifactState = "open";
  }
  if (!review && !uiReview && !prRead) {
    throw new Error(`PR #${pr} could not be read; fail closed — do not guess routing ownership.${claim ? " --claim was not applied." : ""}`);
  }
  if (artifactState !== "open") {
    const what = review || uiReview ? "there is nothing to review" : "a coordinator starts only on an open PR";
    throw startupRefusal("pr_not_open", `PR #${pr} is ${artifactState}; ${what}. Reopen the PR or start a new target.${claim ? " --claim was not applied." : ""}`,
      { state: artifactState }, "operator");
  }
  // A GitHub App prints as `app/<slug>`; a deleted author prints as the bare `app/`.
  const authorLogin = prJson?.author?.login?.replace?.(/^app\//i, "");
  if (!review && !uiReview && !authorLogin) {
    throw new Error(`PR #${pr} author could not be read; fail closed — do not guess routing ownership.`);
  }
  const closingIssue = review || uiReview ? null : selectPrClosingIssue(prJson, expectedIssue);
  // The --issue route names the unit; refuse a different one before any claim write.
  if (expectedIssue !== undefined && closingIssue !== expectedIssue) {
    throw new Error(
      `issue #${expectedIssue} is linked to PR #${pr}, but that PR closes ${closingIssue === null ? "no issue" : `issue #${closingIssue}`}; fail closed — refusing to bind the coordinator to a unit the operator did not name.`,
    );
  }
  // A body `Closes #N` stays a foreign-ownership guard only; a lone `Refs #N [slice: <id>]` line also bound the target above.
  linkedIssueNumbers = resolveLinkedIssuesFromPr(prJson);
  const ownership = isCopilotLogin(authorLogin) ? "copilot" : "external_human";
  const resolvedTargetPreference = targetPreference ?? resolveTargetPreference(repoRoot);
  // `--review` and `--ui-review` route the PR to their read-only strategies
  // instead of the author-derived PR follow-up path.
  const result = {
    intent: review ? "review_pr" : uiReview ? "review_pr_ui" : "continue_on_pr",
    mode: "bounded_handoff",
    targetPreference: resolvedTargetPreference,
    artifactState,
    issueLinkageResolution: "not_applicable",
    loopState: review ? "pr_review_start" : uiReview ? "pr_ui_review_start" : "pr_followup_start",
    currentState: {
      target: { kind: "pr", issue: closingIssue, pr, linkedPr: null, branch: null, phase: null },
      ownership,
      nextActor: ownership,
      status: "active",
      authorization: "authorized",
    },
  };
  // The parent read runs before any claim write, so a failed read leaves no assignment.
  if (closingIssue !== null) attachParentIssue(result.currentState.target, repo, repoRoot, env);
  // Scoped single-contributor ownership gate (ADR 0042): peek the strategy
  // the pure routing evaluator would select for this canonical state
  // (review/ui_review for their explicit selectors, one of the
  // copilot/external/reviewer-fixer follow-up strategies otherwise), then
  // enforce ownership — including the linked-issue foreign check — only when
  // that strategy is gated. Review peeks are exempt, so a reviewer can inspect
  // a PR (and its linked issue) they do not own. Bypassed (read-only
  // inspection): skip enforcement entirely, mirroring the --issue path above.
  let ownershipGatePassed = false;
  if (!ownershipGateBypassed(env)) {
    const peekedStrategy = resolveAuthoritativeStartupResumeBundle(result).selectedStrategy ?? "none";
    if (ownershipGateAppliesToStrategy(peekedStrategy)) {
      const prOwnership = resolveOwnershipState(prAssignees, viewerLoginMemo, repoRoot, env);
      const reviewRouteHint = ` For a read-only review that needs no ownership, use: dev-loops loop startup --pr ${pr} --review`;
      // A PR whose linked issue is foreign-owned is foreign too — the issue
      // owner owns the whole loop. This only checks for a FOREIGN linked
      // issue (not unassigned): the PR's own ownership gate covers the
      // unclaimed case, and an unassigned linked issue is not evidence
      // anyone else owns it. Copilot-assigned PRs short-circuit: the
      // Copilot-first flow governs them, and their path stays immune to
      // viewer-login resolution entirely. Read-only; with --claim it runs
      // BEFORE the claim write so a refusal leaves no assignment behind.
      const claimNow = claim && prRead && prOwnership.state === OWNERSHIP_STATE.UNASSIGNED;
      const checkLinkedIssues = async ({ strict = false } = {}) => {
        for (const linkedIssueNumber of prOwnership.state === OWNERSHIP_STATE.ASSIGNED_TO_COPILOT ? [] : linkedIssueNumbers) {
          let linkedIssueAssignees;
          try {
            const linkedIssueJson = await readIssue(repo, linkedIssueNumber, "assignees", env);
            linkedIssueAssignees = linkedIssueJson.assignees || [];
          } catch {
            // Warn-on-failure posture, same as other reads: an unreadable linked
            // issue cannot block continuation on its own, but it blocks a claim write.
            if (strict) {
              throw new Error(`PR #${pr}'s linked issue #${linkedIssueNumber} could not be read; fail closed — do not claim.${reviewRouteHint}`);
            }
            continue;
          }
          const linkedIssueOwnership = resolveOwnershipState(linkedIssueAssignees, viewerLoginMemo, repoRoot, env);
          if (linkedIssueOwnership.state === OWNERSHIP_STATE.ASSIGNED_TO_OTHER) {
            throw new Error(
              `PR #${pr}'s linked issue #${linkedIssueNumber} is assigned to ${linkedIssueOwnership.foreignLogins.join(", ")}, not the current viewer; the issue owner owns the whole loop — fail closed, do not continue. Have the owner unassign it, or pick a different item.${reviewRouteHint}`,
            );
          }
        }
      };
      // A body closing reference GitHub does not link refuses; a GitHub link the body omits is accepted.
      const checkClosingRefAgreement = () => {
        const github = (prJson.closingIssuesReferences ?? []).map((ref) => ref?.number);
        const body = closingRefs(prJson.body, repo).filter((ref) => ref.repo === "").map((ref) => ref.number);
        if (body.some((number) => !github.includes(number))) {
          throw startupRefusal("closing_reference_disagreement",
            `PR #${pr}'s body closes ${body.map((n) => `#${n}`).join(", ")} but GitHub links ${github.length ? github.map((n) => `#${n}`).join(", ") : "no issue"}; fail closed. Correct the body's closing reference (or link the issue on GitHub), then re-run startup.`,
            { body, github }, `dev-loops pr edit --repo ${repo} --pr ${pr} --body-file <corrected-body.md>`);
        }
      };
      if (claimNow) {
        await checkLinkedIssues({ strict: true });
        checkClosingRefAgreement();
      }
      await enforceOwnershipGate(prOwnership, {
        describeArtifact: `PR #${pr}`,
        claimCommand: `dev-loops-run scripts/github/edit-pr.mjs --repo ${repo} --pr ${pr} --add-assignee @me`,
        addViewerAsAssignee: () => editPullRequest({ repo, pr, addAssignees: ["@me"] }, ghRuntime(env, GH_CLAIM_TIMEOUT_MS)),
        claim: claimNow,
        claimRequested: claim,
        env,
        reviewRouteHint,
      });
      if (!claimNow) {
        await checkLinkedIssues();
        checkClosingRefAgreement();
      }
      ownershipGatePassed = true;
    }
  }
  // Draft-start route: an existing draft PR is a valid start target. The
  // Copilot handoff pre-flight stops on `pr_draft` by design (Copilot-only
  // path), so the plain --pr route points the entrypoint at the gate-coordination
  // pre-flight, which selects `draft_gate` or reports the spec precondition.
  // Review selectors keep their read-only routes untouched. A Copilot-assigned
  // draft is the in-progress Copilot coding-agent path, where the `pr_draft`
  // stop is intentional, so it carries no draft-start marker. The copilot check
  // needs no viewer login, so it reuses the assignees already fetched above.
  const copilotAssigned = classifyOwnership(prAssignees, null).state === OWNERSHIP_STATE.ASSIGNED_TO_COPILOT;
  if (prDraft && !review && !uiReview && !copilotAssigned) {
    return { ...result, draftStart: buildDraftStart({ repo, pr }) };
  }
  // Ready-start route (issue 3105 AC49): a ready PR past the ownership gate is loop-owned by claim, whatever its author.
  if (prRead && !prDraft && !review && !uiReview && !copilotAssigned && ownershipGatePassed) {
    return { ...result, readyStart: buildReadyStart({ repo, pr }) };
  }
  return result;
}
/**
 * Read + validate a `--plan-file` path and build a local_phase startup input.
 *
 * Read-only: no tracker mutation, no GitHub calls, no issue/PR number. A
 * missing/unreadable file, or one failing the base-section validator, throws so
 * the CLI fails closed (exit 1, no readiness bundle). The plan-file path is
 * carried as the target `phase` and is exempt from the worktree-isolation guard
 * because there is no issue to key a worktree on before promotion.
 *
 * @returns {object} startup input with a `planFileIntakeState` field threaded onto output
 */
export function buildPlanFileInput({ planFilePath }: { planFilePath: string }) {
  const resolvedPath = path.resolve(planFilePath);
  let markdownText;
  try {
    markdownText = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new Error(`Plan file is missing or unreadable: ${resolvedPath} (${err instanceof Error ? err.message : String(err)})`);
  }
  const validation = validatePlanFile(markdownText);
  if (!validation.ok) {
    const codes = validation.errors.map(e => e.code).join(", ");
    throw new Error(`Plan file failed validation (${resolvedPath}): ${codes}`);
  }
  // Refined-vs-needs-refinement: refinement adds Acceptance criteria + Definition
  // of done on top of the base authoring sections. Detect each via extractSection
  // (non-null trimmed body == present and non-empty), then classify with the pure
  // intake evaluator.
  const [acHeading, dodHeading] = PLAN_FILE_REFINEMENT_SECTIONS;
  const hasAcceptanceCriteria = extractSection(markdownText, acHeading) ? true : false;
  const hasDefinitionOfDone = extractSection(markdownText, dodHeading) ? true : false;
  const { state: planFileIntakeState } = evaluatePlanFileIntakeState({
    baseSectionsValid: true,
    hasAcceptanceCriteria,
    hasDefinitionOfDone,
  });
  return {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    planFileIntakeState,
    planFileExempt: true,
    currentState: {
      target: { kind: "local_phase", issue: null, pr: null, linkedPr: null, branch: null, phase: resolvedPath },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
}
/**
 * Read + validate a `--spike` path and build a local_phase startup input for a
 * time-boxed exploratory loop.
 *
 * Read-only: no tracker mutation, no GitHub calls, no issue/PR number — a spike
 * is startable from a local question with no GitHub issue and no production-gate
 * ceremony at entry. A missing/unreadable file, or one missing the exploration
 * scaffold (Question/Approach/Findings), throws so the CLI fails closed (exit 1,
 * no readiness bundle). The Recommendation section is filled in during the spike;
 * its presence flips the intake state to spike_ready_for_exit (the seam phase 2's
 * discard/graduate exits consume). The spike path is carried as the target
 * `phase` and is exempt from the worktree-isolation guard because there is no
 * issue to key a worktree on.
 *
 * @returns {object} startup input with a `spikeIntakeState` field threaded onto output
 */
export function buildSpikeInput({ spikeFilePath }: { spikeFilePath: string }) {
  const resolvedPath = path.resolve(spikeFilePath);
  let markdownText;
  try {
    markdownText = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new Error(`Spike file is missing or unreadable: ${resolvedPath} (${err instanceof Error ? err.message : String(err)})`);
  }
  // Entry gate: the exploration scaffold must be present and non-empty. A
  // malformed spike artifact fails closed before any intake classification.
  const validation = validateSpikeExplorationSections(markdownText);
  if (!validation.ok) {
    const codes = validation.errors.map(e => e.code).join(", ");
    throw new Error(`Spike file failed validation (${resolvedPath}): ${codes}`);
  }
  const hasRecommendation = extractSection(markdownText, SPIKE_FILE_EXIT_MARKER_SECTION) ? true : false;
  const { state: spikeIntakeState } = evaluateSpikeIntakeState({
    baseSectionsValid: true,
    hasRecommendation,
  });
  return {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    spikeIntakeState,
    planFileExempt: true,
    currentState: {
      target: { kind: "local_phase", issue: null, pr: null, linkedPr: null, branch: null, phase: resolvedPath },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
}
// Candidate default-branch refs for issue-less scope measurement, in preference
// order. origin/HEAD tracks the remote default branch when set; the rest cover
// the common names.
const ISSUELESS_BASE_REF_CANDIDATES = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];

const OVER_THRESHOLD_RECOVERY = "On a branch stacked on another local branch, rerun with `--base <parent-branch>` to measure against the parent. Otherwise provide `--issue <n>`, or set `localImplementation.issueless` in .devloops for any-scope issue-less PR-first.";

/**
 * Check that `--base` names an existing branch ref other than the current branch.
 * Matches the exact ref name (for-each-ref), never a revision expression such as `feature~1` or `main^{tree}`.
 * Returns `{ ref }` or `{ refusal }` (invalid_base, also when git itself fails, so the error names `--base`).
 */
interface Refusal { eligible: boolean; reason?: string; detail?: string; scope?: ReturnType<typeof detectScope>; threshold?: ReturnType<typeof resolveLightMode>; wholeLogicLoc?: number; fileCount?: number }
function resolveBaseBranchRef(cwd: string, base: string): { ref?: string; refusal?: Refusal } {
  const git = (args: string[]) => execFileSync("git", args, { cwd, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GH_CALL_TIMEOUT_MS }).trim();
  const invalid = { refusal: { eligible: false, reason: "invalid_base", detail: `--base ${base} is not an existing branch other than the current branch` } };
  try {
    const refs = git(["for-each-ref", "--format=%(refname)", `refs/heads/${base}`, `refs/remotes/${base}`]).split("\n");
    const ref = [`refs/heads/${base}`, `refs/remotes/${base}`].find((candidate) => refs.includes(candidate));
    if (!ref) return invalid;
    let currentRef = "";
    try { currentRef = git(["symbolic-ref", "-q", "HEAD"]); } catch (error) { if ((error as Failure).status !== 1) throw error; /* detached HEAD */ }
    if (ref === currentRef) return invalid;
    return { ref };
  } catch (error) {
    const failure = error as Failure;
    if (failure.status === 1) return invalid;
    return { refusal: { eligible: false, reason: "invalid_base", detail: `--base ${base} could not be checked (${String(failure.stderr || failure.message).trim()})` } };
  }
}

function resolveIssuelessMergeBase(cwd: string, candidates: readonly string[]) {
  for (const ref of candidates) {
    try {
      return execFileSync("git", ["merge-base", ref, "HEAD"], {
        cwd,
        env: gitEnvNoDirOverrides(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/** Non-empty trimmed `workflow.baseBranch`, or `null` when unset/malformed —
 * mirrors resolveBaseBranch's own "config wins" validity check. */
function configuredBaseBranch(config: Config | undefined) {
  const raw = config?.workflow?.baseBranch;
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  // Reduce to a bare branch name (same as resolveBaseBranch) so the later
  // `origin/${configuredBase}` candidate can't become `origin/origin/main`. A
  // prefix-only value (e.g. "origin/") normalizes to empty — treat as unset.
  const bare = normalizeToBareBranch(raw.trim());
  return bare.length > 0 ? bare : null;
}

/**
 * Decide whether the live change scope is eligible for issue-less lightweight
 * PR-first: reuses the shared lightModeCapState predicate (weighted logic LOC
 * against maxLines, non-doc file count against maxFiles) that gates inline vs
 * full-fanout gate dispatch, so "genuinely small" means the same thing
 * everywhere in the repo. Refusal reasons: light_mode_disabled,
 * scope_detection_failed, over_threshold, config_source_touch and
 * size_outcome_unavailable and invalid_base.
 *
 * Scope is measured from the merge-base with the default branch or `--base` parent to the
 * working tree (`git diff --stat <merge-base>`), so multi-commit branches and
 * uncommitted changes are both counted — a HEAD~1-only measure would fail
 * open on a branch whose earlier commits already exceed the threshold. Fails
 * closed on every negative path (disabled / no resolvable base / undetectable
 * diff / over threshold) with a distinct reason.
 *
 * Every git invocation is bound to `cwd` (the adapter-resolved repoRoot) —
 * process.cwd() is never relied on implicitly.
 * The optional `detectChangedFiles` and `evaluateSize` seams default to the real readers; tests inject failures.
 */
export function resolveIssuelessLightweightEligibility(config: Config, cwd: string, { detectChangedFiles = detectWorkingTreeChangedFiles, evaluateSize = evaluateWorkingTreeSizeBudget, base }: { detectChangedFiles?: typeof detectWorkingTreeChangedFiles; evaluateSize?: typeof evaluateWorkingTreeSizeBudget; base?: string } = {}): Refusal {
  const threshold = resolveLightMode(config);
  if (!threshold) {
    return { eligible: false, reason: "light_mode_disabled" };
  }
  // An explicit --base names the parent of a stacked branch and replaces the default-branch candidates; an unusable value fails closed.
  const baseCheck = base === undefined ? {} : resolveBaseBranchRef(cwd, base);
  if (baseCheck.refusal) return baseCheck.refusal;
  const baseRef = baseCheck.ref ?? null;
  // A configured workflow.baseBranch takes priority over the generic
  // candidate list — the whole point of the config knob is that the default
  // branch is NOT the right merge-base (e.g. a spike branch that must never
  // measure scope against main). Unset stays the plain candidate list.
  const configuredBase = configuredBaseBranch(config);
  const defaultCandidates = configuredBase
    ? [`origin/${configuredBase}`, configuredBase]
    : ISSUELESS_BASE_REF_CANDIDATES;
  const candidates = baseRef ? [baseRef] : defaultCandidates;
  const mergeBase = resolveIssuelessMergeBase(cwd, candidates);
  if (mergeBase === null) {
    return {
      eligible: false,
      reason: "scope_detection_failed",
      detail: baseRef ? `no merge-base with the --base ref (${baseRef})` : `no merge-base with any default-branch candidate (${candidates.join(", ")})`,
    };
  }
  // detectScope with only `base` diffs base..working-tree in one measure
  // (committed branch delta + uncommitted changes).
  const scope = detectScope({ base: mergeBase, cwd });
  if (scope.ok === false) {
    return { eligible: false, reason: "scope_detection_failed", detail: scope.error };
  }
  // The same cap predicate as gate dispatch: weighted logic LOC plus the non-doc
  // file count. Missing evidence fails closed.
  const changed = detectChangedFiles({ base: mergeBase, cwd });
  let sizeOutcome = null;
  try {
    sizeOutcome = evaluateSize({ config, base: mergeBase, repoRoot: cwd });
  } catch {
    sizeOutcome = null;
  }
  const changedFiles = changed.ok === true ? changed.files : undefined;
  const cap = lightModeCapState(config, threshold, { changedFiles, sizeOutcome });
  if (cap.over) {
    return {
      eligible: false,
      reason: "over_threshold",
      scope,
      threshold,
      wholeLogicLoc: cap.locValid ? sizeOutcome!.wholeLogicLoc : undefined,
      fileCount: Array.isArray(changedFiles) ? countLightModeFiles(config, changedFiles) : undefined,
    };
  }
  // Same floor as gate dispatch: a config-source edit can reclassify its own code as docs.
  if (Array.isArray(changedFiles) && touchesConfigSource(changedFiles)) {
    return { eligible: false, reason: "config_source_touch", threshold };
  }
  // Any non-"pass" outcome is ineligible: "block" and a size-unavailable "escalate" (e.g. substantial unclassified source reads 0 LOC) mean the size cannot be measured safely (ADR 0212): fail closed.
  if (!cap.locValid || sizeOutcome!.outcome !== "pass" || !Array.isArray(changedFiles)) {
    return { eligible: false, reason: "size_outcome_unavailable", threshold };
  }
  return { eligible: true, scope, threshold };
}

/**
 * Build a `--lightweight` startup input with NO tracker binding at all
 * (issue-less PR-first): `--lightweight` used alone, no --issue.
 *
 * Read-only: no tracker mutation, no GitHub calls, no issue/PR number. Gated
 * by {@link resolveIssuelessLightweightEligibility} — unless
 * `localImplementation.issueless` sanctions any-scope issue-less PR-first, in
 * which case the eligibility gate is skipped entirely. Otherwise an
 * ineligible change throws so the CLI fails closed (exit 1, no readiness
 * bundle) with a message naming the distinct reason. Exempt from the
 * worktree-isolation guard like the plan-file/spike paths: there is no issue
 * number to key a worktree on.
 */
export function buildLightweightIssuelessInput({ config, cwd, base, key }: { config: Config; cwd: string; base?: string; key?: string }) {
  // localImplementation.issueless sanctions issue-less PR-first at ANY
  // change scope — for consumers whose spec of record lives in an external
  // tracker and who cannot mint a GitHub issue for big work. Review depth is
  // unaffected: gate dispatch re-measures scope itself and fails safe to
  // full_fanout over threshold.
  // An explicit --base is validated even when issueless sanctions any scope.
  const issueless = resolveIssuelessEnabled(config);
  if (!issueless || base !== undefined) {
    // `!`: an issueless call gets here only with --base.
    const eligibility: Refusal = issueless ? (resolveBaseBranchRef(cwd, base!).refusal ?? { eligible: true }) : resolveIssuelessLightweightEligibility(config, cwd, { base });
    if (!eligibility.eligible) {
      if (eligibility.reason === "light_mode_disabled") {
        throw new Error("--lightweight without --issue (issue-less PR-first) requires localImplementation.lightMode.enabled in .devloops; enable light mode, set localImplementation.issueless for any-scope issue-less PR-first, or provide --issue <n>.");
      }
      if (eligibility.reason === "scope_detection_failed") {
        throw new Error(`--lightweight without --issue (issue-less PR-first) requires a measurable change scope; git diff failed (${eligibility.detail}). Set localImplementation.issueless for any-scope issue-less PR-first, or provide --issue <n>.`);
      }
      if (eligibility.reason === "size_outcome_unavailable") {
        throw new Error("--lightweight without --issue (issue-less PR-first) requires a measurable weighted change size; the size outcome or changed-file list is unavailable. Set localImplementation.issueless for any-scope issue-less PR-first, or provide --issue <n>.");
      }
      if (eligibility.reason === "config_source_touch") {
        throw new Error("--lightweight without --issue (issue-less PR-first) requires no dev-loop config-source edit, which could reclassify its own code as docs. Set localImplementation.issueless for any-scope issue-less PR-first, or provide --issue <n>.");
      }
      if (eligibility.reason === "invalid_base") {
        throw new Error(`--lightweight without --issue (issue-less PR-first) refused: ${eligibility.detail}. Pass the parent branch name to --base.`);
      }
      throw startupRefusal(
        "over_threshold",
        `--lightweight without --issue (issue-less PR-first) requires the change to stay within the light-mode threshold (maxFiles=${eligibility.threshold!.maxFiles} non-doc files, maxLines=${eligibility.threshold!.maxLines} weighted logic lines); this change is ${eligibility.fileCount ?? "unknown"} non-doc files and ${eligibility.wholeLogicLoc ?? "unknown"} weighted logic lines. Set localImplementation.issueless for any-scope issue-less PR-first, or provide --issue <n>.`,
        undefined,
        OVER_THRESHOLD_RECOVERY,
      );
    }
  }
  return {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    canonicalSpecSource: "pr_body",
    planFileExempt: true,
    currentState: {
      target: { kind: "local_phase", issue: null, pr: null, linkedPr: null, branch: null, phase: key ?? "lightweight-issueless" },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
}
// Routing keeps only the target's identity fields; re-attach the informational parent for the envelope.
function withParentIssue<B extends BundleLike>(bundle: B, parentIssue: number | undefined): B {
  if (parentIssue === undefined || !Number.isInteger(parentIssue) || parentIssue < 1) return bundle;
  const add = (target: TargetLike | null | undefined) => (target ? { ...target, parentIssue } : target);
  return {
    ...bundle,
    ...(bundle.activeArtifact ? { activeArtifact: add(bundle.activeArtifact) } : {}),
    ...(bundle.canonicalState ? { canonicalState: { ...bundle.canonicalState, target: add(bundle.canonicalState.target) } } : {}),
  };
}
export function summarizeCanonicalState(bundle: BundleLike) {
  return {
    target: bundle.canonicalState?.target ?? null,
    ownership: bundle.canonicalState?.ownership ?? null,
    nextActor: bundle.canonicalState?.nextActor ?? null,
    status: bundle.canonicalState?.status ?? null,
    authorization: bundle.canonicalState?.authorization ?? null,
    artifactState: bundle.artifactState ?? null,
    issueLinkageResolution: bundle.issueLinkageResolution ?? null,
    loopState: bundle.loopState ?? null,
    routeKind: bundle.routeKind ?? null,
    selectedGate: bundle.selectedGate ?? null,
    executionMode: bundle.executionMode ?? null,
    waitSemantics: bundle.waitSemantics ?? null,
    requiresAsyncDispatch: bundle.selectedStrategy !== null
      ? (STRATEGY_ASYNC_DISPATCH[bundle.selectedStrategy as StrategyKey] ?? false)
      : false,
  };
}
const worktreeBypassed = (env: Env) => (env.DEVLOOPS_WORKTREE_BYPASS ?? "").trim() === "1";
// Returns the worktree-isolation refusal text, or null when the checkout is admitted.
function worktreeIsolationRefusal({ cwd, env, issue: rawIssue, baseFlag }: { cwd: string; env: Env; issue: unknown; baseFlag: string }) {
  // --input is untrusted: only a positive integer names a worktree path.
  const issue = Number.isInteger(rawIssue) && (rawIssue as number) > 0 ? (rawIssue as number) : null;
  let worktreeOutput;
  try {
    worktreeOutput = execFileSync("git", ["worktree", "list"], { // spawn-timeout:allow moved call, same behavior as before; a timeout would add a refusal path
      cwd,
      env: gitEnvNoDirOverrides(env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return "Local implementation requires worktree isolation but git worktree list failed. Verify the repository and re-run from a worktree under tmp/worktrees/.";
  }
  const mainPath = parseMainWorktreePath(worktreeOutput);
  const allPaths = parseAllWorktreePaths(worktreeOutput);
  // Shared admit/reject decision (classifyWorktreeIsolation) so this site
  // and pre-flight-gate.mjs cannot diverge. tmp/worktrees stays the default;
  // an outside checkout is admitted only when its core-isolation invariant
  // holds (its node_modules/@dev-loops/core resolves to its own packages/core).
  const decision = classifyWorktreeIsolation({ cwd, mainWorktreePath: mainPath, allWorktreePaths: allPaths });
  if (decision.ok) return null;
  // A null mainPath (for example a bare repository) keeps placeholders: resolveWorktreePath throws without a root.
  const root = mainPath ? shellWord(mainPath) : "<main>";
  const launcher = cliLauncher(root, env);
  const ensure = `${launcher} loop ensure-worktree --repo-root ${root} --issue ${issue ?? "<n>"}${baseFlag}`;
  const worktreePath = issue && mainPath ? resolveWorktreePath({ repoRoot: mainPath, kind: "issue", number: issue }) : "tmp/worktrees/dev-loops/<kind>-<n>";
  const texts: Record<string, string> = {
    main_checkout: `Local implementation requires worktree isolation. Current directory is the main git checkout (${mainPath}). Run \`${ensure}\` to create+provision the worktree at ${worktreePath}, then re-run from there.`,
    outside_not_isolated: `Local implementation requires worktree isolation. Current directory is outside tmp/worktrees/ and its node_modules/@dev-loops/core does not resolve to its own packages/core. Run \`${ensure}\` to create+provision a worktree at ${worktreePath}, then re-run from there.`,
    fake_worktree: `Local implementation requires worktree isolation. Current directory is under tmp/worktrees/ but is not listed as a git worktree by \`git worktree list\`. Create a proper worktree with \`${ensure}\` and re-run.`,
    core_escapes: `Local implementation requires worktree isolation. node_modules/@dev-loops/core in this worktree resolves OUTSIDE its own packages/core (WORKTREE-DEPS-ISOLATED / WORKTREE-CREATE-PROVISION), so it would test the main checkout's core instead of this branch's. Re-provision the worktree with \`${ensure}\` and re-run from there.`,
  };
  return texts[decision.detail] ?? `Local implementation requires worktree isolation (${decision.detail}). Run \`${ensure}\` and re-run from there.`;
}
interface BuildOptions {
  adapter?: ReturnType<typeof createPiAdapter>;
  env?: Env;
  cwd?: string;
  asyncStartMode?: string;
  config?: Config;
  claim?: boolean;
  resolveHasNewerMerge?: typeof inspectNewerMergeSinceCheckpoint;
}
export function buildResolveDevLoopStartupResult(input: StartupInput | null | undefined, {
  adapter = createPiAdapter(),
  env,
  cwd,
  asyncStartMode = "required",
  config,
  claim = false,
  resolveHasNewerMerge = inspectNewerMergeSinceCheckpoint,
}: BuildOptions = {}): StartupResult {
  const effectiveEnv = env ?? adapter.getEnv();
  const effectiveCwd = cwd ?? adapter.getCwd();
  // A configured workflow.baseBranch is surfaced in the worktree nextAction
  // hint below as an explicit `--base origin/<baseBranch>` — unset is
  // omitted entirely since ensure-worktree.mjs already auto-detects the same
  // default itself (see resolveBaseBranch).
  // A `Base branch:` line of the issue wins over the configured value.
  const configuredBase = configuredBaseBranch(config);
  const hintBase = input?.issueBaseBranch ?? (configuredBase ? resolveBaseBranch(config, { cwd: effectiveCwd }) : null);
  const worktreeHintBaseFlag = hintBase ? ` --base origin/${hintBase}` : "";
  // Normalize a non-object input (e.g. `--input null`, which parses to a legal
  // JSON null) to {} so the destructure below cannot throw before routing can
  // fail closed with a structured reconcile bundle.
  if (input === null || typeof input !== "object") input = {};
  // Plan-file intake carries resolver-only fields the pure routing evaluator
  // does not model (`planFileIntakeState`/`spikeIntakeState`/
  // `canonicalSpecSource`). Strip them before evaluation and re-attach to the
  // result; `planFileExempt` waives the worktree-isolation guard because a
  // pre-promotion plan has no issue to key a worktree on.
  const { planFileExempt = false, planFileIntakeState = null, spikeIntakeState = null, canonicalSpecSource = null, draftStart = null, readyStart = null, issueReadinessReason = null, grillState = null, issueBaseBranch: _issueBaseBranch, ...routingInput } = input;
  const withGrillState = (result: StartupResult) => (grillState ? { ...result, grillState } : result);
  input = routingInput as StartupInput;
  // Retrospective checkpoint gate (RETRO-ENFORCEMENT-CONFIG-GATED). The
  // durable checkpoint file, when present, is always honored. Cycle scoping
  // (a stale `complete`/`skipped` must not satisfy every later cycle
  // forever) is derived entirely at read time, via local git ancestry plus
  // authoritative GitHub commit-to-PR association — no write-time "arming"
  // seam to miss. Gated on workflow.requireRetrospective: the read and the
  // inject share the same flag, so a repo that never opts in never pays for
  // the extra git/GitHub calls and is never blocked by a
  // stale/missing/pending checkpoint. `durableCheckpoint` stays `undefined`
  // when the file is genuinely absent (ENOENT) so
  // resolveCheckpointStateFromArtifact can tell that apart from a file
  // present but containing the JSON literal `null`.
  //
  // The path is resolved from the repo root (the main checkout), not
  // cwd-relative: the checkpoint is gitignored and lives once per repo, not
  // once per worktree. `checkpoint-contract.mjs`'s write path resolves the
  // exact same root via `resolveCheckpointRepoRoot`, so a worktree, a
  // subdirectory, and the main checkout all address one file.
  // A missing checkpoint no longer blocks routing: it is reported as a typed
  // obligation the orchestrator dispatches in parallel, and merge-pr enforces
  // it fail-closed at merge time (ADR 0125).
  const { checkpointState, pendingRetrospectives } = resolvePendingRetrospectives({
    config,
    cwd: effectiveCwd,
    env: effectiveEnv,
    resolveHasNewerMerge,
  });
  if (checkpointState !== undefined) {
    input = { ...input, retrospectiveCheckpointState: checkpointState } as StartupInput;
  }
  const bundle = withParentIssue(resolveAuthoritativeStartupResumeBundle(input), input.currentState?.target?.parentIssue);
  // GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL: a failed spec-change read stops every
  // target preference and routes to a startup retry (prefer_local never reads issueReadiness).
  if (issueReadinessReason === SPEC_CHANGE_READ_FAILED_REASON) {
    const issue = input.currentState?.target?.issue;
    return {
      ...buildNeedsReconcileStartupResult(
        bundle,
        `Stop and reconcile the failed spec-change read for issue #${issue} (it failed: ${SPEC_CHANGE_READ_FAILED_REASON}). Retry with \`loop startup --issue ${issue}${claim ? " --claim" : ""}${canonicalSpecSource === "pr_body" ? " --lightweight" : ""}\`; check the warnings for the read error (rule GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL).`,
        pendingRetrospectives,
      ),
      issueReadiness: input.issueReadiness,
      issueReadinessReason,
      ...(input.warnings ? { warnings: input.warnings } : {}),
    };
  }
  if (issueReadinessReason) {
    const issue = input.currentState?.target?.issue;
    // Report the worktree refusal the clean-grill route would hit, so the lane fixes both in one round.
    const wouldBeLocal = resolveAuthoritativeStartupResumeBundle({ ...input, issueReadiness: "ready" }).selectedStrategy === "local_implementation";
    const worktreeRefusal = wouldBeLocal && !planFileExempt && !worktreeBypassed(effectiveEnv)
      ? worktreeIsolationRefusal({ cwd: effectiveCwd, env: effectiveEnv, issue, baseFlag: worktreeHintBaseFlag })
      : null;
    return withGrillState({
      ...buildNeedsReconcileStartupResult(
        bundle,
        `Stop and reconcile issue #${issue}, refusing the claim: no clean grill (${issueReadinessReason}). It needs a "🔬 Grill / refinement results" comment, a valid AC / DoD matrix (or linked refinement doc), a Non-goals section, a "## Simplest design" section and a "simplicity-review:" line. Run the grill with ${regrillCommand(issue)}, then re-run startup (rule GRILL-SUBLOOP-SIMPLICITY-REVIEW).${worktreeRefusal ? ` Also: ${worktreeRefusal}` : ""}`,
        pendingRetrospectives,
      ),
      issueReadiness: input.issueReadiness,
      issueReadinessReason,
      ...(input.warnings ? { warnings: input.warnings } : {}),
    });
  }
  const strategyKey = bundle.selectedStrategy ?? "none";
  if (!(strategyKey in STRATEGY_REQUIRED_READS)) {
    throw new Error(
      `Unknown strategy key "${strategyKey}" is not in the allowed strategy required-reads map. ` +
      `Update STRATEGY_REQUIRED_READS to include this strategy or check for a core routing contract drift.`,
    );
  }
  const requiresAsyncDispatch = bundle.selectedStrategy !== null
    ? (STRATEGY_ASYNC_DISPATCH[bundle.selectedStrategy as StrategyKey] ?? false)
    : false;
  if (requiresAsyncDispatch) {
    // The configured async-start mode is relaxed to "allowed" under the Claude
    // harness, where the Pi async-subagent start contract does not apply.
    const effectiveAsyncStartMode = resolveEffectiveAsyncStartMode(asyncStartMode, effectiveEnv);
    const nativeCodexContext = resolveRuntimeHarness(effectiveEnv) === "codex"
      ? resolveNativeCodexContext({ env: effectiveEnv }) : null;
    const validation = validateAsyncStartContext({ env: effectiveEnv, asyncStartMode: effectiveAsyncStartMode, nativeCodexContext });
    if (validation.status === ASYNC_START_STATUS.REJECTED) {
      return withGrillState({ ...buildAsyncStartRejection(validation), pendingRetrospectives });
    }
  }
  if (strategyKey === "local_implementation" && !planFileExempt && !worktreeBypassed(effectiveEnv)) {
    const refusal = worktreeIsolationRefusal({ cwd: effectiveCwd, env: effectiveEnv, issue: input.currentState?.target?.issue, baseFlag: worktreeHintBaseFlag });
    if (refusal) return withGrillState(buildNeedsReconcileStartupResult(bundle, refusal, pendingRetrospectives));
  }
  // Draft-start and ready-start routes: only the plain PR follow-up route carries them.
  const prFollowup = ["copilot_pr_followup", "external_pr_followup"].includes(strategyKey);
  const draftStartApplies = draftStart !== null && prFollowup;
  const readyStartApplies = readyStart !== null && prFollowup;
  const startMarker = draftStartApplies ? draftStart : readyStartApplies ? readyStart : null;
  const routedBundle = { ...bundle, ...(startMarker ? { nextAction: startMarker.nextAction } : {}), pendingRetrospectives };
  return withGrillState({
    ok: true,
    bundleKind: bundle.bundleKind,
    selectedStrategy: strategyKey,
    requiredReads: STRATEGY_REQUIRED_READS[strategyKey as StrategyKey],
    operatorBriefing: OPERATOR_BRIEFING,
    nextAction: routedBundle.nextAction,
    canonicalStateSummary: summarizeCanonicalState(routedBundle),
    ...(planFileIntakeState !== null ? { planFileIntakeState } : {}),
    ...(spikeIntakeState !== null ? { spikeIntakeState } : {}),
    ...(canonicalSpecSource !== null ? { canonicalSpecSource } : {}),
    ...(draftStartApplies ? { draftStart } : {}),
    ...(readyStartApplies ? { readyStart } : {}),
    ...(input.warnings ? { warnings: input.warnings } : {}),
    bundle: routedBundle,
  });
}
/**
 * `--claim` gives the lane a run id that later commands resolve without `DEVLOOPS_RUN_ID`
 * (a Claude Code Bash call drops exported env vars): reuse a resolvable run id, else mint
 * one into `<worktree>/.pi/dev-loop-run-context.json`. Native Codex is left untouched. Outside a
 * linked worktree no file can be written, so the claim refuses with the command that creates the
 * lane worktree, instead of leaving later writers on `skipped_no_async_run_id`.
 */
export function withClaimRunContext(result: StartupResult, { claim, env, cwd, repoRoot = cwd, issue, pr, baseBranch }: { claim?: boolean; env: Env; cwd: string; repoRoot?: string; issue?: number; pr?: number; baseBranch?: string }): StartupResult {
  // A needs_reconcile stop or a no-strategy route is not a started lane: keep its own nextAction and write no file.
  if (!claim || result?.ok !== true || result.bundleKind === "needs_reconcile" || result.selectedStrategy === "none") return result;
  let runContext;
  try {
    runContext = ensureLaneRunContext({ env, cwd });
  } catch (error) {
    const failure = error as Failure;
    if (failure?.code !== "RUN_CONTEXT_SYMLINK") throw error;
    return buildNeedsReconcileStartupResult(result.bundle ?? {}, `\`loop startup --claim\` refused: ${failure.message}. Remove the symlink at ${failure.path} (\`rm ${shellWord(failure.path!)}\`), then re-run \`loop startup --claim\`.`, result.bundle?.pendingRetrospectives);
  }
  if (runContext !== null) return { ...result, runContext };
  if (resolveRuntimeHarness(env) === "codex") return result;
  const [flag, kind, n] = issue !== undefined ? ["--issue", "issue", issue] : ["--pr", "pr", pr];
  const worktree = resolveWorktreePath({ repoRoot, kind: kind as string, number: n as number });
  const root = shellWord(repoRoot);
  const nextAction = `\`loop startup --claim\` must run from the lane's linked worktree: ${cwd} is not one, so no run-context file can be written and later gate writers would return skipped_no_async_run_id. If \`git worktree list\` already shows the lane's branch (for a PR, its head branch) in a worktree under tmp/worktrees/dev-loops/, re-run \`loop startup ${flag} ${n} --claim\` from that worktree. Otherwise run \`dev-loops-run --repo-root ${root} cli/index.mjs loop ensure-worktree --repo-root ${root} ${flag} ${n}${baseBranch ? ` --base origin/${baseBranch}` : ""}\` to create or reuse the worktree at ${worktree}, then re-run \`loop startup ${flag} ${n} --claim\` from there.`;
  return buildNeedsReconcileStartupResult(result.bundle ?? {}, nextAction, result.bundle?.pendingRetrospectives);
}
/**
 * `--pr --claim` also takes the PR runner claim for the lane run id (a handoff may have released
 * it). A foreign owner stops startup with `active_run_exists`; startup never takes over.
 */
async function withPrRunnerClaim(result: StartupResult, { pr, repo, cwd }: { pr?: number; repo: string | null; cwd: string }): Promise<StartupResult> {
  const runId = result?.runContext?.runId;
  if (pr === undefined || typeof runId !== "string") return result;
  // cast: the claim refuses a null repo itself.
  const request = { repo, pr, runId, cwd } as { repo: string; pr: number; runId: string; cwd: string };
  const claim = await claimRunnerOwnership(request);
  if (claim.ok) return { ...result, runnerClaim: { status: claim.status, runId } };
  if (claim.error !== RUNNER_OWNERSHIP_ERROR.ACTIVE_RUN_EXISTS) throw new Error(claim.message);
  // cast: each refusal of the claim sets a message.
  return { ...buildNeedsReconcileStartupResult(result.bundle ?? {}, claim.message as string, result.bundle?.pendingRetrospectives), reason: claim.error };
}
function resolveBoardRoot(cwd: string) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return cwd;
  }
}
// Best-effort board claim of a started lane: add the item when it is missing and move it to
// In Progress. Both helpers never throw. It returns the failure text, or null on success; the
// caller races it against the startup budget and writes the one stderr line. A failure never
// changes the bundle or the exit code. The claim has one deadline: each board gh child is killed
// at the time left, and no call starts after the deadline and every backoff retry is refused. Accepted residual:
// a gh call that waits for a gh-throttle slot can start after the deadline; it then runs for at
// most the time that was left when it was called. The cut-off write is idempotent and the next
// `loop startup` of the lane repeats the claim, so no record of a missed write is kept.
async function claimLaneOnBoard({ item, repo, root, env, runChild }: { item: number; repo: string; root: string; env: Env; runChild?: typeof liveRunChild }) {
  let failure = null;
  try {
    const column = loadStateColumnMap(root).columnNames[LOGICAL_COLUMN.IN_PROGRESS];
    assertGithubWriteStubbedInTestMode(runChild, "startup board claim", { env });
    const deadline = Date.now() + STARTUP_RECONCILE_BUDGET_MS;
    const boundedRunChild: typeof liveRunChild = (command, args, childEnv, stdinText, opts) => {
      if (Date.now() >= deadline) throw new Error(`board claim deadline of ${STARTUP_RECONCILE_BUDGET_MS} ms passed`);
      // The gh backoff sleeps 30 s before a retry, which is the whole startup budget: refuse every retry so none starts after the deadline.
      const sleep = () => Promise.reject(new Error(`gh rate limit or transport failure: the backoff retry would end after the board claim deadline of ${STARTUP_RECONCILE_BUDGET_MS} ms`));
      return (runChild ?? liveRunChild)(command, args, childEnv, stdinText, { ...opts, sleep, timeoutMs: Math.max(1, deadline - Date.now()) });
    };
    // The same deadline for the board requests, which run without a child.
    const signal = AbortSignal.timeout(STARTUP_RECONCILE_BUDGET_MS);
    const board = await enqueueBoardItem({ repo, itemNumber: item, column, cwd: root, env, runChild: boundedRunChild, signal });
    if (!board.enqueued) {
      failure = board.reason;
    } else if ("alreadyPresent" in board && board.alreadyPresent && board.status !== column) {
      const moved = await syncBoardStatus(repo, root, item, column, env, { runChild: boundedRunChild, log: () => {}, cwd: root, signal });
      if (moved.skipped) failure = moved.reason;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  return failure;
}
function withIssueLaneCommits(result: StartupResult, { issue, cwd, config, env, baseBranch }: { issue: number; cwd: string; config: Config; env: Env; baseBranch?: string }): StartupResult {
  if (resolveRuntimeHarness(env) !== "codex") return result;
  const gitEnv = gitEnvNoDirOverrides(env);
  const timeout = 10_000;
  try {
    const listOptions = { env: gitEnv, timeout };
    const [main, ...linked] = listWorktreeEntries(cwd, listOptions);
    // `!`: each listed worktree has a path.
    const lanePath = resolveWorktreePath({ repoRoot: main.path!, kind: "issue", number: issue });
    const lane = linked.find((entry) => entry.path === lanePath);
    // Git can still list a removed worktree until pruning. Verify its live linked checkout.
    if (!lane?.branch || !lstatSync(path.join(lane.path!, ".git"), { throwIfNoEntry: false })?.isFile()) return result;
    const gitOpts = { cwd: lane.path, env: gitEnv, encoding: "utf8" as const, stdio: ["ignore", "pipe", "pipe"] as ("ignore" | "pipe")[] };
    // The branch can advance after discovery. Compare and report the live checkout's HEAD.
    const [root, common, head, branchRef] = execFileSync("git", ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "HEAD", "--symbolic-full-name", "HEAD"], { ...gitOpts, timeout }).trim().split("\n");
    if (root !== lane.path || branchRef !== lane.branch) return result;
    const mainCommon = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { ...gitOpts, cwd: main.path, timeout }).trim();
    if (realpathSync(common) !== realpathSync(mainCommon)) return result;
    const branch = lane.branch.replace(/^refs\/heads\//u, "");
    const base = baseBranch ?? resolveBaseBranch(config, { cwd: main.path, env: gitEnv, timeout });
    const ahead = execFileSync("git", ["rev-list", "--count", `refs/remotes/origin/${base}..${head}`], { ...gitOpts, timeout }).trim();
    if (ahead === "0") return result;
    const nextAction = `Continue at the pre-PR review of head ${head} on ${branch} (PRE-PR-BEFORE-FIRST-PUSH).`;
    return { ...result, laneCommits: { branch, head }, nextAction, bundle: { ...result.bundle, nextAction } };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...result, warnings: [...((result.warnings as string[] | undefined) ?? []), `laneCommits: Git read failed: ${detail.trim()}`] };
  }
}

async function operate(options: Args, context: CommandContext & Seams): Promise<StartupResult> {
  const { adapter = createPiAdapter(), runChild } = context;
  const sessionCwd = adapter.getCwd();
  // Resolve repo root via the adapter so the CLI stays harness-agnostic.
  const repoRoot = adapter.getRepoRoot();
  if (options.repo !== undefined) {
    const detected = detectRepoSlug(repoRoot);
    if (detected === null) {
      throw Object.assign(new Error("cannot resolve the repository slug from origin"), {
        recovery: "Re-run `loop startup` without --repo.",
      });
    }
    if (!repoSlugEquals(options.repo, detected)) {
      throw Object.assign(new Error(`--repo ${options.repo} does not match the resolved repository ${detected}`), {
        recovery: `Re-run \`loop startup\` with \`--repo ${detected}\` or without --repo.`,
      });
    }
  }
  const loadResult = await loadDevLoopConfig({ repoRoot });
  const { config: devLoopConfig } = loadResult;
  // A config load error never resolves a workflow key from defaults: the
  // retro gate, async start mode and input source would silently relax.
  const configError = configLoadFailure(loadResult);
  if (configError) {
    const unknown = configError.unknownKeys.length ? ` Unknown key(s): ${configError.unknownKeys.join(", ")}.` : "";
    const nextAction = `Stop. dev-loops ${configError.runningVersion ?? "(unknown version)"} could not load .devloops (config_load_failed).${unknown} ${configError.errors.join("; ")} Fix .devloops or run a dev-loops that supports it, then rerun startup.`;
    return buildNeedsReconcileStartupResult({ configError, loopState: "unknown", executionMode: "bounded_handoff" }, nextAction);
  }
  const asyncStartMode = resolveWorkflowConfig(devLoopConfig, "asyncStartMode");
  const targetPreference = devLoopConfig?.strategy === "local-first"
    ? "prefer_local"
    : "prefer_github_first";
  const inputSource = normalizeConfigInputSource(devLoopConfig?.inputSource);
  let input;
  if (options.spike !== undefined) {
    input = buildSpikeInput({ spikeFilePath: options.spike });
  } else if (options.planFile !== undefined) {
    input = buildPlanFileInput({ planFilePath: options.planFile });
  } else if (options.inputPath !== undefined) {
    const text = await readFile(path.resolve(sessionCwd, options.inputPath), "utf8");
    const parsed = parseJsonText(text);
    // `--input` is untrusted external JSON. Strip the resolver-only intake fields
    // so it cannot inject them — `planFileExempt` would otherwise waive the
    // worktree-isolation guard for a normal local_implementation, and the intake
    // state is owned by the internal plan-file path (buildPlanFileInput), not the
    // caller.
    if (parsed && typeof parsed === "object") {
      delete parsed.planFileExempt;
      delete parsed.planFileIntakeState;
      delete parsed.spikeIntakeState;
      delete parsed.canonicalSpecSource;
      delete parsed.draftStart;
      delete parsed.readyStart;
      delete parsed.issueReadinessReason;
      delete parsed.grillState;
      delete parsed.issueBaseBranch;
    }
    input = parsed;
  } else if (options.issue !== undefined) {
    input = await buildAutoResolvedInput({
      issue: options.issue,
      cwd: sessionCwd,
      targetPreference,
      inputSource,
      uxRefine: options.uxRefine,
      claim: options.claim,
      env: adapter.getEnv(),
    });
    // --lightweight modifier: the PR body becomes the spec-of-record for
    // this local session — no phase/plan doc minted.
    if (options.lightweight) {
      input = { ...input, canonicalSpecSource: "pr_body" };
    }
  } else if (options.lightweight) {
    // --lightweight used ALONE (no other mode flag): issue-less PR-first.
    input = buildLightweightIssuelessInput({ config: devLoopConfig, cwd: repoRoot, base: options.base, key: options.lightweightKey });
  } else {
    input = await buildAutoResolvedInput({
      pr: options.pr,
      cwd: sessionCwd,
      targetPreference,
      uiReview: options.uiReview,
      review: options.review,
      claim: options.claim,
      env: adapter.getEnv(),
    });
  }
  try { refreshRunContextHeartbeat({ env: adapter.getEnv(), cwd: sessionCwd }); } catch { /* best-effort lane heartbeat (#1963) */ }
  let result = withClaimRunContext(buildResolveDevLoopStartupResult(input, {
    asyncStartMode: asyncStartMode as string,
    adapter,
    config: devLoopConfig,
    claim: options.claim,
  }), { claim: options.claim, env: adapter.getEnv(), cwd: sessionCwd, repoRoot, issue: options.issue, pr: options.pr, baseBranch: input?.issueBaseBranch });
  if (options.claim && result.ok === true) {
    result = await withPrRunnerClaim(result, { pr: options.pr, repo: detectRepoSlug(repoRoot), cwd: sessionCwd });
  }
  if (options.issue !== undefined && !options.uxRefine && input.issueLinkageResolution === "resolved_no_open_pr" && result.bundle?.routeKind === "route") {
    result = withIssueLaneCommits(result, { issue: options.issue, cwd: sessionCwd, config: devLoopConfig, env: adapter.getEnv(), baseBranch: input.issueBaseBranch });
  }
  if (result.ok === false) return result;
  // Board claim of a started lane (ADR 0042 scope: a review route, a grill or worktree stop, a
  // no-strategy route, an ownership-exempt strategy and the read-only bypass start no lane).
  const boardRoot = shouldRunStartupReconcile(options) ? resolveBoardRoot(sessionCwd) : null;
  const startedStrategy = result.bundleKind !== "needs_reconcile" && result.selectedStrategy !== "none" && ownershipGateAppliesToStrategy(result.selectedStrategy!);
  const boardEnabled = boardRoot !== null && loadBoardConfig(boardRoot).enabled === true;
  if (boardEnabled && startedStrategy && !ownershipGateBypassed(adapter.getEnv())) {
    const target = input?.currentState?.target;
    const item = target?.issue ?? target?.pr;
    let failure = await raceStartupBudget(claimLaneOnBoard({ item: item!, repo: detectRepoSlug(repoRoot)!, root: boardRoot, env: adapter.getEnv(), runChild }));
    if (failure === STARTUP_BUDGET_EXPIRED) failure = `no answer within ${STARTUP_RECONCILE_BUDGET_MS} ms`;
    // One line: collapse the whitespace of a multi-line gh error.
    if (failure !== null) context.stderr.write(`loop startup: board claim for item ${item} failed: ${String(failure ?? "").replace(/\s+/g, " ").trim() || "unknown error"}\n`);
  }
  if (boardEnabled) context.selfHeal = { root: boardRoot, adapter, runChild };
  return result;
}
// Best-effort startup self-heal — converge the board from live GitHub
// state: it moves merged or closed items to Done and moves nothing to In
// Progress or Next Up. Gated on a configured board so it never shells out to
// gh in the no-.devloops unit tests; never writes stdout, never changes exit
// code, never throws. Skips --input/--plan-file/--spike modes.
async function selfHealBoard({ selfHeal }: CommandContext & Seams) {
  if (!selfHeal) return;
  const { root, adapter, runChild } = selfHeal;
  try {
    // The budget bounds startup latency; reconcile is best-effort and the
    // board self-heals on the next entry if it doesn't finish.
    await raceStartupBudget(reconcileQueue({ repo: detectRepoSlug(root) }, { env: adapter.getEnv(), cwd: root, skipTerminalColumn: true, runChild }));
  } catch { /* best-effort */ }
}
const SHELL: CommandShell<Args, StartupResult, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseResolveDevLoopStartupCliArgs,
  strictPaths: false,
  operate,
  outputToStderr: (result) => result.ok === false,
  // The runner emits the bundle after the bounded board claim and before this self-heal,
  // so a slow or hung gh reconcile can never delay the startup result.
  afterOutput: selfHealBoard,
  // A typed startup refusal also carries its reason and detail.
  formatError(error) {
    const text = formatCliError(error);
    const failure = error as Failure | null | undefined;
    return failure?.reason ? JSON.stringify({ ...JSON.parse(text), reason: failure.reason, detail: failure.detail }) : text;
  },
};
// The process ends on its own: the board claim kills its gh children at the claim deadline,
// so none outlives the claim. The reconcile after the bundle leaves its gh children unbounded.
export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
