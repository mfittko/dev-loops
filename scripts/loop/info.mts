#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { ghSync } from "@dev-loops/core/github/gh-call-log";
import { ghCommandFailed } from "@dev-loops/core/github/gh";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ASYNC_CONTEXT_ENV_MARKERS, readRunContext, runContextEnv } from "@dev-loops/core/loop/run-context";
import { detectIssueRefinementArtifact } from "@dev-loops/core/loop/issue-refinement-artifact";
import { detectAgentStall } from "@dev-loops/core/loop/agent-stall";
import { classifyMergeability } from "@dev-loops/core/loop/copilot-loop-state";
import { resolveWorktreePath } from "@dev-loops/core/loop/worktree-path";
import { loadSettingsForReport, resolveWorkflowConfig } from "@dev-loops/core/config";
import { loadRunnerCoordinationState } from "./_pr-runner-coordination.mts";
import { resolveMainWorktreeRoot } from "./_repo-root-resolver.mts";
import { classifyBenignGateEvidenceUnstable, normalizeStatusCheckRollupStatus, partitionEntriesByCheckName } from "@dev-loops/core/loop/copilot-ci-status";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { createPiAdapter } from "@dev-loops/core/harness";
import { runCli as runStartup } from "./resolve-dev-loop-startup.mts";

// A script of the toolchain, by its path under scripts/.
const toolScript = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url));

const USAGE = `Usage:
  dev-loops loop info --issue <number>
  dev-loops loop info --pr <number>
Read-only state inspection for issues and PRs.
Required (exactly one):
  --issue <n>    Issue number
  --pr <n>       PR number
Optional:
  --json         Machine-readable JSON output (default: human-readable summary)
  --repo <slug>  Repository slug (auto-detected from git remote when omitted)

${JQ_OUTPUT_USAGE}
(A valid filter and --silent change only the --json output. A wrong --jq or --fields exits 2 with or without --json.)

Exit codes:
  0  Success
  1  Argument error or runtime failure
  2  Invalid --jq filter`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

interface Options extends OutputOptions {
  issue?: number;
  pr?: number;
  json?: boolean;
  repo?: string;
}

interface Seams {
  gh?: typeof ghSync;
  readback?: typeof runReadback;
}

// The GitHub and child payloads these summaries read, limited to the fields they use.
interface PrData {
  number: number;
  title: string;
  state: string;
  isDraft?: boolean;
  headRefName?: string;
  baseRefName?: string;
  author?: { login?: string };
  mergeable?: unknown;
  mergeStateStatus?: unknown;
  statusCheckRollup?: unknown;
}

interface Handoff {
  snapshot?: {
    ciStatus?: string;
    ciConclusion?: string;
    unresolvedThreadCount?: number;
    completedCopilotRoundCount?: number;
    reviewRoundCount?: number;
    copilotReviewOnCurrentHead?: boolean;
  };
  error?: string;
  action?: string;
  state?: string;
  carriedConvergence?: { source: string; reason: string };
  carryUnverified?: string;
}

interface GateVerdict {
  verdict?: string;
  headSha: string | null;
  currentHead?: boolean;
}

interface Gate {
  error?: string;
  currentHeadSha?: string;
  draftGate: GateVerdict;
  preApprovalGate: GateVerdict;
  gateBoundary?: string;
  nextAction?: string;
}

interface IssueData {
  number: number;
  title: string;
  state: string;
  body?: string;
  assignees?: { login: string }[];
}

interface Startup {
  bundle?: Startup;
  loopState?: string;
  selectedStrategy?: string;
  routeKind?: string;
  nextAction?: string;
  error?: string;
  triage?: { answer?: string; message: string; recovery?: string };
}

interface LinkedPr extends PrData {
  ciStatus?: string;
  ciConclusion?: string;
  unresolvedThreadCount?: number;
  loopState?: string;
  action?: string;
}

interface BranchRules {
  resolved: boolean;
  missingRequiredChecks: string[];
  pendingRequiredChecks: string[];
  failedRequiredChecks: string[];
  operatorApprovals: string[];
}

interface RollupEntry {
  startedAt?: string;
  createdAt?: string;
  completedAt?: string;
}

interface StallConfig {
  enabled?: boolean;
  laneThresholdMinutes: number;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  json: { type: "boolean", inline: "ignore" },
  issue: { type: "string" },
  pr: { type: "string" },
  repo: { type: "string" },
};

function parseCliArgs(argv: string[]): Options {
  const args = parseCommandArgs<OutputOptions & { issue?: string; pr?: string; json?: boolean; repo?: string }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const opts: Options = { help: false, json: false, ...args, issue: undefined, pr: undefined };
  if (opts.help) return opts;
  if (args.issue !== undefined) opts.issue = parsePositiveInteger(args.issue, "--issue", parseError);
  if (args.pr !== undefined) opts.pr = parsePositiveInteger(args.pr, "--pr", parseError);
  const modes = [opts.issue, opts.pr].filter(v => v !== undefined).length;
  if (modes > 1) throw parseError("--issue and --pr are mutually exclusive");
  if (modes === 0) throw parseError("--issue <n> or --pr <n> is required");
  return opts;
}

function validateRepo(repo: string | null | undefined) {
  if (!repo) {
    throw parseError("Repo auto-detection failed. Set origin remote or use --repo.");
  }
  try {
    // Normalize (trim) the slug and validate structure
    return normalizeRepoSlug(repo, { errorMessage: "--repo must match <owner/name>" });
  } catch (err) {
    throw parseError(`Invalid repo slug: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function ghJson(args: string[], cwd: string, exec = ghSync) {
  try {
    const stdout = exec(args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    // cast: the utf8 encoding gives a string.
    return JSON.parse(stdout as string);
  } catch (err) {
    throw ghCommandFailed(err);
  }
}

function runNode(scriptPath: string, args: string[], cwd: string) {
  const stdout = execFileSync(process.execPath, [scriptPath, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(stdout);
}

// A readback must leave the runner claim alone: with a run id the handoff would claim or take over
// the claim and refresh activeRun.updatedAt (which the lane check reads as activity), and the gate
// detector would release it on a terminal next action. Strip the run-id markers and run from the
// main checkout so no lane run-context file resolves one.
export function runReadback(scriptPath: string, args: string[], cwd: string, exec = execFileSync) {
  const env = { ...process.env };
  for (const marker of ASYNC_CONTEXT_ENV_MARKERS) delete env[marker];
  const stdout = exec(process.execPath, [scriptPath, ...args], { cwd: resolveMainWorktreeRoot(cwd), env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
  return JSON.parse(stdout);
}

function formatGateVerdict({ verdict, headSha, currentHead }: GateVerdict) {
  if (headSha === null) return "none";
  return `${verdict} at ${currentHead ? "" : "earlier head "}${headSha}`;
}

function formatGateLines(gate: Gate | null) {
  if (!gate) return [];
  // The child's stderr is multi-line; the summary keeps one line.
  if (gate.error) return [`  Gate: unavailable (${gate.error.trim().replace(/\s*\n\s*/g, " ")})`];
  return [
    `  Head: ${gate.currentHeadSha}`,
    `  draft_gate: ${formatGateVerdict(gate.draftGate)}`,
    `  pre_approval_gate: ${formatGateVerdict(gate.preApprovalGate)}`,
    `  Gate boundary: ${gate.gateBoundary}`,
    `  Next: ${gate.nextAction}`,
  ];
}

function formatBranchDisplay(headRefName: string | undefined, baseRefName: string | undefined) {
  return `${headRefName} ← ${baseRefName}`;
}

function formatCiDisplay(ciStatus: string | undefined, ciConclusion: string | undefined) {
  if (!ciStatus || ciStatus === "none") return "no CI";
  if (ciStatus === "pending") return "CI pending";
  if (ciStatus === "failure") return `CI ❌ (${ciConclusion || "failed"})`;
  if (ciStatus === "crediblyGreen") return "CI ✅ (local)";
  return `CI ${ciStatus}`;
}

function entryTime(entry: RollupEntry) {
  // Order by start time: an older run that finishes later must not mask a
  // newer failed or pending run. GitHub reports an unset timestamp as
  // 0001-01-01; treat it as missing.
  for (const field of ["startedAt", "createdAt", "completedAt"] as const) {
    const ms = Date.parse(entry[field] ?? "");
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

/**
 * Keep the latest-started of same-named rollup entries (startedAt, else
 * createdAt, else completedAt). When any entry lacks a
 * timestamp, keep all entries so the normalizer still fails closed.
 */
function latestEntries(entries: RollupEntry[]) {
  const times = entries.map(entryTime);
  if (entries.length < 2 || times.includes(null)) return entries;
  // cast: the check above excludes null.
  const max = Math.max(...(times as number[]));
  return entries.filter((_, i) => times[i] === max);
}

/**
 * Project the branch rules that apply to the PR base (GET
 * repos/{repo}/rules/branches/{branch}) onto the observed check rollup.
 * Only repository rulesets are covered; classic branch protection required
 * checks are not read.
 * `rules` that are not an array mean the lookup failed: resolved is false.
 * A required check is missing when no rollup entry carries its name (CheckRun
 * `name` or StatusContext `context`); a reported one is pending by its entry
 * state, and any other non-success state (including CANCELLED or STALE) is
 * failed.
 * The rollup keeps superseded runs, so only the latest entry per required
 * check counts (see latestEntries).
 * Review-based approval requirements (approving review count, code owner
 * review, last push approval) are omitted when `reviewDecision` is APPROVED,
 * so a satisfied requirement never reads as an outstanding blocker.
 */
export function summarizeBranchRules(rules: unknown, statusCheckRollup: unknown, reviewDecision: string | null = null): BranchRules {
  if (!Array.isArray(rules)) {
    return { resolved: false, missingRequiredChecks: [], pendingRequiredChecks: [], failedRequiredChecks: [], operatorApprovals: [] };
  }
  const rollup = (Array.isArray(statusCheckRollup) ? statusCheckRollup : []).filter((entry) => entry && typeof entry === "object");
  const required = rules
    .filter((rule) => rule?.type === "required_status_checks")
    .flatMap((rule) => Array.isArray(rule.parameters?.required_status_checks) ? rule.parameters.required_status_checks : [])
    .map((check) => check?.context)
    .filter((context) => typeof context === "string");
  const operatorApprovals = [];
  for (const rule of rules.filter((r) => r?.type === "pull_request")) {
    const count = rule.parameters?.required_approving_review_count ?? 0;
    if (reviewDecision !== "APPROVED") {
      if (count > 0) operatorApprovals.push(`ruleset requires ${count} approving review(s)`);
      if (rule.parameters?.require_code_owner_review === true) operatorApprovals.push("ruleset requires a code owner review");
      if (rule.parameters?.require_last_push_approval === true) operatorApprovals.push("ruleset requires approval of the most recent push");
    }
    if (rule.parameters?.require_extra_approval_for_unattributed_changes === true) {
      operatorApprovals.push("ruleset requires an extra approval for unattributed changes");
    }
  }
  const missingRequiredChecks = [];
  const pendingRequiredChecks = [];
  const failedRequiredChecks = [];
  for (const context of new Set(required)) {
    const entries = latestEntries(partitionEntriesByCheckName(rollup, context).matched);
    if (entries.length === 0) {
      missingRequiredChecks.push(context);
      continue;
    }
    const status = normalizeStatusCheckRollupStatus(entries);
    if (status === "pending") pendingRequiredChecks.push(context);
    // Fail closed: a reported check that is not success (e.g. CANCELLED, STALE) has not satisfied the requirement.
    else if (status !== "success") failedRequiredChecks.push(context);
  }
  return { resolved: true, missingRequiredChecks, pendingRequiredChecks, failedRequiredChecks, operatorApprovals };
}

function formatMergeableDisplay(mergeable: unknown, mergeStateStatus: unknown, statusCheckRollup: unknown = null, branchRules: BranchRules | null = null, baseRefName: string | null = null) {
  const m = typeof mergeable === "string" ? mergeable.toUpperCase() : null;
  const s = typeof mergeStateStatus === "string" ? mergeStateStatus.toUpperCase() : null;
  const mergeability = classifyMergeability({ mergeable: m, mergeStateStatus: s });
  if (mergeability === "conflict" || s === "CONFLICTING") {
    return `❌ CONFLICTING${s ? ` (${s})` : ""} — resolve before any gate`;
  }
  if (mergeability === "behind") {
    return "⚠️ BEHIND — update branch from base before any gate";
  }
  if (m === "UNKNOWN") {
    return "⏳ UNKNOWN — GitHub still computing; recheck before proceeding";
  }
  // Fail closed: without the base ruleset, a required check may be absent.
  if (branchRules && !branchRules.resolved) {
    return `⚠️ INCOMPLETE — ruleset for ${baseRefName ?? "base"} unresolved; mergeability unknown`;
  }
  // BLOCKED is never mergeable: name what the ruleset projection knows.
  if (mergeability === "blocked") {
    const reasons = [];
    if (branchRules && branchRules.missingRequiredChecks.length > 0) reasons.push(`ruleset-required check(s) not reported: ${branchRules.missingRequiredChecks.join(", ")}`);
    if (branchRules && branchRules.pendingRequiredChecks.length > 0) reasons.push(`required check(s) pending: ${branchRules.pendingRequiredChecks.join(", ")}`);
    if (branchRules && branchRules.failedRequiredChecks.length > 0) reasons.push(`required check(s) failed: ${branchRules.failedRequiredChecks.join(", ")}`);
    reasons.push(...(branchRules?.operatorApprovals ?? []));
    return `⏳ BLOCKED — ${reasons.length > 0 ? reasons.join("; ") : "reason not projected"}`;
  }
  if (branchRules && branchRules.missingRequiredChecks.length > 0) {
    const missing = `⏳ BLOCKED${s ? ` (${s})` : ""} — ruleset-required check(s) not reported: ${branchRules.missingRequiredChecks.join(", ")}`;
    if (s !== "UNSTABLE") return missing;
    // A real failure beside the missing check must stay visible.
    const { benign, reason } = classifyBenignGateEvidenceUnstable(statusCheckRollup, mergeStateStatus);
    return benign ? missing : `${missing}; ${reason}; investigate before merge`;
  }
  // A benign UNSTABLE is the cosmetic rollup noise from superseded Gate-evidence
  // job cancellations (runner or reporter) while the required gate-evidence
  // status is itself green; do not mistake it for a real blocker. Render the
  // classifier's own reason so an unavailable rollup or an in-flight run reads
  // honestly instead of claiming a failing check is present.
  if (s === "UNSTABLE") {
    const { benign, reason } = classifyBenignGateEvidenceUnstable(statusCheckRollup, mergeStateStatus);
    if (benign) return `✅ MERGEABLE (UNSTABLE — benign: ${reason})`;
    return `⚠️ UNSTABLE — ${reason}; investigate before merge`;
  }
  if (m === "MERGEABLE") {
    return `✅ MERGEABLE${s ? ` (${s})` : ""}`;
  }
  return s || m || "unknown";
}

export function formatPrSummary(prData: PrData, handoffResult: Handoff | null | undefined, branchRules: BranchRules | null = null, gate: Gate | null = null) {
  const lines = [];
  lines.push(`PR #${prData.number}: ${prData.title}`);
  lines.push(`  Branch: ${formatBranchDisplay(prData.headRefName, prData.baseRefName)}`);
  lines.push(`  State: ${prData.state}${prData.isDraft ? " (draft)" : ""}`);
  lines.push(`  Author: ${prData.author?.login || "unknown"}`);
  lines.push(`  Mergeable: ${formatMergeableDisplay(prData.mergeable, prData.mergeStateStatus, prData.statusCheckRollup, branchRules, prData.baseRefName)}`);
  if (String(prData.mergeStateStatus).toUpperCase() === "BLOCKED") {
    for (const approval of branchRules?.operatorApprovals ?? []) {
      lines.push(`  Operator blocker: ${approval}`);
    }
  }
  const missingChecks = branchRules?.missingRequiredChecks ?? [];
  if (missingChecks.length > 0) {
    lines.push(`  Required checks: not reported at head: ${missingChecks.join(", ")}`);
  }

  if (handoffResult?.snapshot) {
    const s = handoffResult.snapshot;
    if (s.ciStatus !== undefined) {
      // Green observed checks never read as success while a required check is absent.
      const green = s.ciStatus === "success" || s.ciStatus === "crediblyGreen";
      lines.push(missingChecks.length > 0 && green
        ? `  CI: observed checks green; ruleset-required check(s) not reported: ${missingChecks.join(", ")}`
        : `  CI: ${formatCiDisplay(s.ciStatus, s.ciConclusion)}`);
    }
    if (s.unresolvedThreadCount !== undefined) {
      lines.push(`  Unresolved threads: ${s.unresolvedThreadCount}`);
    }
    if (s.completedCopilotRoundCount !== undefined && s.completedCopilotRoundCount > 0) {
      lines.push(`  Copilot rounds: ${s.completedCopilotRoundCount}`);
    }
    if (s.reviewRoundCount !== undefined && s.reviewRoundCount > 0) {
      lines.push(`  Review rounds: ${s.reviewRoundCount}`);
    }
    if (s.copilotReviewOnCurrentHead) {
      lines.push(`  Copilot review: requested on current head`);
    }
  } else if (handoffResult?.error) {
    lines.push(`  Handoff: unavailable (${handoffResult.error})`);
  }
  
  if (handoffResult?.action) {
    lines.push(`  Action: ${handoffResult.action}`);
  }
  lines.push(...formatGateLines(gate));
  if (handoffResult?.state) {
    lines.push(`  Loop state: ${handoffResult.state}`);
  }
  const carried = handoffResult?.carriedConvergence;
  if (carried) {
    lines.push(`  Copilot: re-request suppressed by the requester (${carried.source}: ${carried.reason})`);
  } else if (handoffResult?.carryUnverified) {
    lines.push(`  Copilot: re-request advice unverified against the requester (${handoffResult.carryUnverified})`);
  }

  return lines.join("\n");
}

export function formatIssueSummary(issueData: IssueData, startupBundle: Startup | null | undefined, linkedPrData: LinkedPr | null | undefined) {
  const lines = [];
  lines.push(`Issue #${issueData.number}: ${issueData.title}`);
  lines.push(`  State: ${issueData.state}`);
  
  if (issueData.assignees && issueData.assignees.length > 0) {
    const names = issueData.assignees.map(a => a.login).join(", ");
    lines.push(`  Assignees: ${names}`);
  }
  
  const bundle: Startup | null | undefined = startupBundle?.bundle || startupBundle;
  if (startupBundle?.error) {
    lines.push(`  Startup: unavailable (${startupBundle.error})`);
  } else if (bundle) {
    if (bundle.loopState) lines.push(`  Loop state: ${bundle.loopState}`);
    if (bundle.selectedStrategy) lines.push(`  Strategy: ${bundle.selectedStrategy}`);
    if (bundle.routeKind) lines.push(`  Route: ${bundle.routeKind}`);
    if (bundle.nextAction) lines.push(`  Next: ${bundle.nextAction}`);
  }
  if (startupBundle?.triage) {
    lines.push(`  Triage: ${startupBundle.triage.message.replace(/\s+/g, " ")}`);
  }

  if (issueData.body) {
    const artifact = detectIssueRefinementArtifact({ body: issueData.body });
    lines.push(`  Acceptance criteria: ${artifact.acItems.length > 0 || artifact.matrix.found ? "present" : "missing"}`);
  }
  
  if (linkedPrData) {
    lines.push(`  Linked PR: #${linkedPrData.number} (${linkedPrData.state}${linkedPrData.isDraft ? ", draft" : ""})`);
    if (linkedPrData.headRefName) {
      lines.push(`    Branch: ${formatBranchDisplay(linkedPrData.headRefName, linkedPrData.baseRefName)}`);
    }
    if (linkedPrData.ciStatus !== undefined) {
      lines.push(`    CI: ${formatCiDisplay(linkedPrData.ciStatus, linkedPrData.ciConclusion)}`);
    }
    if (linkedPrData.unresolvedThreadCount !== undefined) {
      lines.push(`    Unresolved threads: ${linkedPrData.unresolvedThreadCount}`);
    }
    if (linkedPrData.loopState) {
      lines.push(`    Loop state: ${linkedPrData.loopState}`);
    }
    if (linkedPrData.action) {
      lines.push(`    Action: ${linkedPrData.action}`);
    }
  }
  
  return lines.join("\n");
}

function buildPrInfo(prNumber: number, repo: string, cwd: string, { gh, readback }: Required<Seams>) {
  const prData = ghJson(["pr", "view", String(prNumber), "--repo", repo, "--json", "number,title,body,state,isDraft,headRefName,headRefOid,baseRefName,author,mergedAt,mergeable,mergeStateStatus,statusCheckRollup,url,reviewRequests,reviewDecision"], cwd, gh);
  const read = (scriptPath: string, args: string[]) => {
    try {
      return readback(scriptPath, args, cwd);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };

  const handoffResult = read(toolScript("loop/copilot-pr-handoff.mts"), ["--pr", String(prNumber), "--repo", repo, "--watch-status", "idle"]);
  const gate = read(toolScript("loop/detect-pr-gate-coordination-state.mts"), ["--repo", repo, "--pr", String(prNumber), "--read-only"]);

  // ponytail: one page of 100 rules; paginate if a base ever carries more.
  // A closed or merged PR has no mergeability to project.
  let branchRules: BranchRules | null = null;
  if (prData.state === "OPEN") {
    let rules: unknown = null;
    try {
      if (prData.baseRefName) {
        const branch: string = prData.baseRefName.split("/").map(encodeURIComponent).join("/");
        rules = ghJson(["api", `repos/${repo}/rules/branches/${branch}?per_page=100`], cwd, gh);
      }
    } catch {
      rules = null;
    }
    branchRules = summarizeBranchRules(rules, prData.statusCheckRollup, prData.reviewDecision);
  }

  return { prData, handoffResult, branchRules, gate };
}

function detectLinkage(issueNumber: number, repo: string, cwd: string) {
  try {
    return runNode(toolScript("github/detect-linked-issue-pr.mts"), ["--repo", repo, "--issue", String(issueNumber)], cwd);
  } catch {
    return null; // Linked PR detection unavailable
  }
}

// Resolves the startup state in process, so a triage refusal is reported beside the state instead of replacing it.
// It never starts or claims anything, so it opts out of the ownership gate: the preview would otherwise fail
// closed for any issue the viewer has not claimed. The run id is a neutral placeholder for the async-start contract.
async function previewStartup(issueNumber: number, cwd: string): Promise<Startup> {
  const env = { ...process.env, ...runContextEnv("info-readonly-placeholder"), DEVLOOPS_OWNERSHIP_BYPASS: "1" };
  let out = "";
  let err = "";
  let triage: Startup["triage"];
  const exitCode = process.exitCode;
  try {
    await runStartup(["--issue", String(issueNumber), "--no-reconcile"], {
      env,
      adapter: createPiAdapter({ cwd, env }),
      stdout: { write: (text: string) => { out += text; return true; } },
      stderr: { write: (text: string) => { err += text; return true; } },
      onTriageRefusal: (error) => { triage = { answer: error.reason, message: error.message, recovery: error.recovery }; },
    });
    const result = out ? JSON.parse(out) : { error: err.trim() };
    return triage ? { ...result, triage } : result;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ...(triage ? { triage } : {}) };
  } finally {
    process.exitCode = exitCode ?? 0;
  }
}

async function buildIssueInfo(issueNumber: number, repo: string, cwd: string, linkage: ReturnType<typeof detectLinkage>) {
  const issueData = ghJson(["issue", "view", String(issueNumber), "--repo", repo, "--json", "number,title,body,state,labels,assignees,milestone,url"], cwd);

  const startupBundle = await previewStartup(issueNumber, cwd);

  let linkedPrInfo: LinkedPr | null = null;
  try {
    if (linkage?.hasOpenLinkedPr && linkage.prNumber) {
      const prData = ghJson(["pr", "view", String(linkage.prNumber), "--repo", repo, "--json", "number,title,state,isDraft,headRefName,baseRefName,author,url"], cwd);
      
      let handoffResult = null;
      try {
        handoffResult = runReadback(toolScript("loop/copilot-pr-handoff.mts"), ["--pr", String(linkage.prNumber), "--repo", repo, "--watch-status", "idle"], cwd);
      } catch {
        handoffResult = null;
      }
      
      linkedPrInfo = {
        ...prData,
        ciStatus: handoffResult?.snapshot?.ciStatus,
        ciConclusion: handoffResult?.snapshot?.ciConclusion,
        unresolvedThreadCount: handoffResult?.snapshot?.unresolvedThreadCount,
        loopState: handoffResult?.state,
        action: handoffResult?.action,
      };
    }
  } catch {
    // Linked PR detection unavailable
  }
  
  return { issueData, startupBundle, linkedPrInfo: linkedPrInfo };
}

/**
 * Stale-lane report (issue 1963). Read-only: it never refreshes the heartbeat or resumes a lane.
 * Last activity is the newer of the lane worktree's run-context heartbeat (else `mintedAt`) and
 * the PR runner claim heartbeat; `detectAgentStall` decides staleness (age equal to the
 * threshold is fresh, no timestamp is never stale). Returns null when stall detection is disabled.
 */
export async function buildLaneInfo({ kind, number, repo, prNumber = null, cwd = process.cwd(), now = Date.now() }: { kind: "issue" | "pr"; number: number; repo: string; prNumber?: number | null; cwd?: string; now?: number }) {
  // casts: the stallDetection key resolves to an object.
  let stall = resolveWorkflowConfig({}, "stallDetection") as StallConfig;
  const mainRoot = resolveMainWorktreeRoot(cwd);
  try {
    // Report read: a read-only state summary.
    stall = resolveWorkflowConfig((await loadSettingsForReport({ repoRoot: mainRoot })).config, "stallDetection") as StallConfig;
  } catch { /* config problems keep the defaults */ }
  if (stall.enabled === false) return null;
  const context = readRunContext({ root: resolveWorktreePath({ repoRoot: mainRoot, kind, number }) });
  let claimAt = null;
  if (prNumber !== null) {
    const loaded = await loadRunnerCoordinationState({ repo, pr: prNumber, cwd }).catch(() => null);
    claimAt = loaded?.state?.activeRun?.updatedAt ?? null;
  }
  // One parse pass: only string timestamps that parse and are not in the future count. A bad
  // heartbeat falls back to mintedAt, so a hostile or corrupt file cannot hide a stale lane.
  const parse = (t: unknown) => {
    const ms = typeof t === "string" ? Date.parse(t) : NaN;
    return Number.isFinite(ms) && ms <= now ? ms : null;
  };
  const fileAt = parse(context?.lastHeartbeatAt) ?? parse(context?.mintedAt);
  const times = [fileAt, parse(claimAt)].filter((t) => t !== null);
  const latest = times.length > 0 ? Math.max(...times) : null;
  const thresholdMs = stall.laneThresholdMinutes * 60000;
  const verdict = detectAgentStall({ lastActivityAt: latest, now, thresholdMs });
  return {
    lastActivityAt: latest === null ? null : new Date(latest).toISOString(),
    ageMinutes: latest === null ? null : Math.ceil((now - latest) / 60000),
    thresholdMinutes: stall.laneThresholdMinutes,
    stale: verdict.stalled,
    resume: `loop startup --${kind} ${number}`,
  };
}

function formatLaneLines(lane: Awaited<ReturnType<typeof buildLaneInfo>>) {
  if (!lane) return "";
  if (lane.lastActivityAt === null) return "\n  Last activity: unknown";
  const lines = [`  Last activity: ${lane.lastActivityAt} (${lane.ageMinutes} min ago)`];
  if (lane.stale) lines.push(`  Stale lane: no activity for ${lane.ageMinutes} min (threshold ${lane.thresholdMinutes} min). Resume: ${lane.resume}`);
  return `\n${lines.join("\n")}`;
}

async function operate(opts: Options, { gh = ghSync, readback = runReadback }: CommandContext & Seams) {
  const cwd = process.cwd();
  const rawRepo = opts.repo || detectRepoSlug(cwd);
  // validateRepo normalizes (trims) the slug
  const repo = validateRepo(rawRepo);

  if (opts.issue !== undefined) {
    // The lane is read before any handoff readback: that readback can refresh the claim it reports.
    const linkage = detectLinkage(opts.issue, repo, cwd);
    const lane = await buildLaneInfo({ kind: "issue", number: opts.issue, repo, prNumber: linkage?.hasOpenLinkedPr ? linkage.prNumber ?? null : null, cwd });
    const { issueData, startupBundle, linkedPrInfo } = await buildIssueInfo(opts.issue, repo, cwd, linkage);
    return { ok: true, kind: "issue" as const, issue: issueData, startup: startupBundle, linkedPr: linkedPrInfo, lane };
  }
  // cast: the parser requires one of --issue and --pr.
  const pr = opts.pr as number;
  const lane = await buildLaneInfo({ kind: "pr", number: pr, repo, prNumber: pr, cwd });
  const { prData, handoffResult, branchRules, gate } = buildPrInfo(pr, repo, cwd, { gh, readback });
  return { ok: true, kind: "pr" as const, pr: prData, handoff: handoffResult, branchRules, gate, lane };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate,
  formatError: (error) => formatCliError(error),
  strictPaths: false,
  render: (result, { json }) => {
    if (json) return undefined;
    const summary = result.kind === "issue"
      ? formatIssueSummary(result.issue, result.startup, result.linkedPr)
      : formatPrSummary(result.pr, result.handoff, result.branchRules, result.gate);
    return `${summary}${formatLaneLines(result.lane)}\n`;
  },
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
