// The routed `dev-loops <category> <subcommand>` table: one `[script, help text]` row each.
// No @dev-loops/core import: the CLI loads this statically in a checkout without installed packages.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

// A command keeps its `.mjs` name; a source tree may hold the file as `.mts` only.
export function resolveScriptPath(relative: string, root = REPO_ROOT): string {
  const named = path.resolve(root, relative);
  const source = named.replace(/\.mjs$/, ".mts");
  return !existsSync(named) && existsSync(source) ? source : named;
}

const QUEUE_ROWS = {
  run: ["scripts/loop/run-queue.mjs", "No effect: prints a no-op result"],
  list: ["scripts/projects/list-queue-items.mjs", "List queue board items"],
  add: ["scripts/projects/add-queue-item.mjs", "Add issue/PR to queue board"],
  move: ["scripts/projects/move-queue-item.mjs", "Move queue item between Status columns"],
  reorder: ["scripts/projects/reorder-queue-item.mjs", "Reorder items (move-to-top/move-after/order/by-priority, --dry-run)"],
  remove: ["scripts/projects/remove-queue-item.mjs", "Remove one mistakenly added item from the board (proven by direct item lookup)"],
  "archive-done": ["scripts/projects/archive-done-items.mjs", "Archive closed Done items older than a duration"],
  "sync-status": ["scripts/projects/sync-item-status.mjs", "Sync a queued issue/PR's board Status column (best-effort)"],
  ensure: ["scripts/projects/ensure-queue-board.mjs", "Create/repair queue board bootstrap surface"],
  "resolve-active": ["scripts/projects/resolve-active-board-item.mjs", "Resolve the board's single continue target (may claim the Next Up head)"],
  "parked-unrefined": ["scripts/projects/list-parked-unrefined-items.mjs", "List parked issues awaiting auto-refine (un-refined, in the park column)"],
  reconcile: ["scripts/projects/reconcile-queue.mjs", "Reconcile board Status columns from live GitHub state (idempotent)"],
};
// `project` is an alias for `queue` minus the run driver — derived, not duplicated.
const { run: _queueRunRow, ...PROJECT_ROWS } = QUEUE_ROWS;

const ROWS = {
  gate: {
    "upsert-verdict": ["scripts/github/upsert-checkpoint-verdict.mjs", "Post/update gate review comment"],
    "detect-evidence": ["scripts/github/detect-checkpoint-evidence.mjs", "Check merge preconditions"],
    "consolidate-fanin": ["scripts/loop/consolidate-fanin.mjs", "Consolidate per-angle findings artifacts"],
    "write-findings-log": ["scripts/github/write-gate-findings-log.mjs", "Write disposition ledger"],
    "judge-pass": ["scripts/loop/judge-pass.mjs", "Derive the fixer act list from the judge verdict (fan-in → judge → fixer)"],
    "finding-classes": ["scripts/loop/gate-finding-classes.mjs", "Report the most frequent act-judged finding angles of each PR first draft_gate round (offline)"],
    "post-findings": ["scripts/github/post-gate-findings.mjs", "Post gate fan-out findings comment"],
    "request-copilot": ["scripts/github/request-copilot-review.mjs", "Request Copilot review"],
    "probe-copilot": ["scripts/github/probe-copilot-review.mjs", "Poll for Copilot review activity"],
    "capture-threads": ["scripts/github/capture-review-threads.mjs", "Capture review threads"],
    "reply-resolve": ["scripts/github/reply-resolve-review-threads.mjs", "Reply and resolve review threads"],
    "verify-pre-approval-acts": ["scripts/github/close-gate-findings.mjs", "Plan or close prior pre-approval code-act threads using fresh draft-head review evidence"],
    "offer-human-handoff": ["scripts/github/offer-human-handoff.mjs", "Offer to assign PR to a human reviewer/assignee"],
    "size-budget": ["scripts/loop/check-size-budget.mjs", "Compute PR size/tier budget outcome (pass/escalate/block; pure computation, no enforcement)"],
    "resolve-role": ["scripts/loop/resolve-reviewer-role.mjs", "Resolve a review angle's role, Codex conductor/role native settings or a Claude or Pi role's Agent model"],
    "resolve-validation": ["scripts/loop/resolve-validation.mjs", "Resolve gate validation at an exact head (ci-only CI evidence, declared full command, or the pinned-Bun verify script)"],
    "wait-for-units": ["scripts/loop/wait-for-gate-units.mjs", "Block until a gate round's dispatched reviewer or judge units are done, or (--artifact, requires --after <reference file>) a single child's hand-back file is final: it parses with its terminal field (outcome, or headSha on a fixer handoff) or stays unchanged for 10 seconds (read-only)"],
    "prior-heads": ["scripts/loop/gate-prior-heads.mjs", "List the closed-round heads of a PR's gate, oldest first, for PREV and PRIORS (read-only)"],
    "check-operator-focus": ["scripts/loop/check-operator-focus.mjs", "Check an operator focus file against the reader's bounds and shape before the coordinator is dispatched (read-only)"],
  },
  controller: {
    run: ["scripts/controller/commands.mjs", "Run the controller of this checkout (macOS, terminal only)"],
    status: ["scripts/controller/commands.mjs", "Show who must act, what runs and the next command for each target"],
    start: ["scripts/controller/commands.mjs", "Ask the controller to manage an issue or pull request"],
    resume: ["scripts/controller/commands.mjs", "Confirm that an earlier run ended and release the waits (terminal only)"],
    stop: ["scripts/controller/commands.mjs", "Ask the controller to stop the coordinator of a target"],
    permit: ["scripts/controller/commands.mjs", "Give the permission to merge one pull request (terminal only)"],
    withdraw: ["scripts/controller/commands.mjs", "Withdraw a merge permission"],
  },
  loop: {
    startup: ["scripts/loop/resolve-dev-loop-startup.mjs", "Resolve dev-loop startup bundle"],
    "build-envelope": ["scripts/loop/build-handoff-envelope.mjs", "Build handoff envelope from startup output"],
    "coordinator-work-order": ["scripts/loop/emit-coordinator-work-order.mjs", "Emit coordinator work order from startup output (Claude, Pi, Codex)"],
    "validate-handback": ["scripts/loop/validate-coordinator-handback.mjs", "Validate a coordinator hand-back packet before SubagentHandback (exit 1 on refusal)"],
    outer: ["scripts/loop/outer-loop.mjs", "Run outer-loop detection"],
    "watch-cycle": ["scripts/loop/run-watch-cycle.mjs", "Run Copilot wait cycle"],
    "claude-launch": ["scripts/loop/claude-launch.mjs", "Start Claude Code with .devloops extraTools delivered to developer/fixer/refiner"],
    "watch-ci": ["scripts/github/probe-ci-status.mjs", "Block-wait on provider-agnostic CI (CircleCI/Actions/external)"],
    handoff: ["scripts/loop/copilot-pr-handoff.mjs", "Copilot PR handoff"],
    "loop-state": ["scripts/loop/detect-copilot-loop-state.mjs", "Detect Copilot loop state"],
    "reviewer-state": ["scripts/loop/detect-reviewer-loop-state.mjs", "Detect reviewer loop state"],
    "gate-coordination": ["scripts/loop/detect-pr-gate-coordination-state.mjs", "Detect PR gate coordination state"],
    "runner-coordination": ["scripts/loop/pr-runner-coordination.mjs", "One-runner-per-PR claim helper (status, claim, assert, release, takeover, handoff)"],
    "linked-issue-pr": ["scripts/github/detect-linked-issue-pr.mjs", "Detect linked issue ↔ PR"],
    "info": ["scripts/loop/info.mjs", "Show read-only issue/PR state summary"],
    "board": ["scripts/loop/loop-board.mjs", "Print the read-only loop board: the changes in work and pending operator actions"],
    "gh-calls": ["scripts/loop/gh-calls.mjs", "Summarize the shared gh call log (per script, PR, minute, GraphQL share, rate-limit refusals)"],
    "round-causes": ["scripts/loop/round-causes.mjs", "Report gate rounds per merged change split by roundCause, with issues filed per merge (local exports, no gh call)"],
    "issue-refinement": ["scripts/loop/detect-issue-refinement-artifact.mjs", "Detect issue refinement artifact"],
    "pre-flight-gate": ["scripts/loop/pre-flight-gate.mjs", "Gate local implementation mutations before planning or editing"],
    "ensure-worktree": ["scripts/loop/ensure-worktree.mjs", "Create/reuse and provision a loop-owned worktree"],
    "ui-review-provision": ["scripts/loop/ui-review-provision.mjs", "Provision an isolated worktree + boot the app for a UI review"],
    "ui-review-drive": ["scripts/loop/ui-review-drive.mjs", "Drive a headless browser through the PR's changed UI surfaces"],
    "ui-review-diagnose": ["scripts/loop/ui-review-diagnose.mjs", "Classify UI-review drive errors and anchor findings to the diff"],
    "ui-review-report": ["scripts/loop/ui-review-report.mjs", "Post the UI-review findings as a pending PR review"],
    "ui-review-submit": ["scripts/loop/ui-review-submit.mjs", "Submit the own pending UI review as a Comment review with an adjudicated summary (preview, then --confirmed-preview)"],
    "ui-review-teardown": ["scripts/loop/ui-review-teardown.mjs", "Tear down the UI-review worktree/app and emit the side-effect ledger"],
    "ui-review-converge": ["scripts/loop/ui-review-lenses.mjs", "Converge the vision template's flat findings into the deduped findings, outcome and coverage"],
    "usability-judge": ["scripts/loop/usability-judge.mjs", "Write the usability judge input, validate the judge output and seed a redesign spike"],
    "usability-provision": ["scripts/loop/usability-provision.mjs", "Provision an isolated worktree + app for one usability study tester"],
    "usability-report": ["scripts/loop/usability-report.mjs", "Write the usability tester briefs of a run and validate and write each tester report"],
    "visual-grill-capture": ["scripts/loop/visual-grill-capture.mjs", "Drive a headless browser to a described screen and capture it for loop-grill"],
    "audit-session": ["scripts/loop/audit-pi-session.mjs", "Audit Pi or Claude Code session transcripts to measure token efficiency and context snowballing"],
    "pre-pr-review": ["scripts/loop/record-pre-pr-review.mjs", "Write the pre-PR review record for the current head after the stale-surface sweep (required by pr create); --scan prints the sweep only"],
    "spec-lint": ["scripts/loop/spec-lint.mjs", "Lint an issue body (a local file, or one GitHub read with --issue) against required-rules.json and docs/decisions"],
    "wait-until": ["scripts/loop/wait-until.mjs", "Wait in the foreground, bounded by --timeout, until a local probe command exits 0 (no GitHub state; PR, CI and Copilot waits keep their capped probes)"],
    "path-exists": ["scripts/loop/path-exists.mjs", "Exit 0 when a local path exists, 1 when it does not (the probe for loop wait-until)"],
  },
  pr: {
    create: ["scripts/github/create-pr.mjs", "Create PR (always draft, self-assigned by default)"],
    edit: ["scripts/github/edit-pr.mjs", "Edit PR title/body/assignees/milestone/base (--body and --body-file render the Acceptance criteria and Definition of done sections from the linked issue matrix; refuses adr-tripwire:allow line changes)"],
    "ready-for-review": ["scripts/github/ready-for-review.mjs", "Mark PR ready for review"],
    "reconcile-draft": ["scripts/github/reconcile-draft-gate.mjs", "Reconcile non-draft PR"],
    "convert-to-draft": ["scripts/github/convert-to-draft.mjs", "Convert a ready PR to draft (idempotent)"],
    "restore-ready": ["scripts/github/restore-ready.mjs", "Restore a transient draft PR to ready while CI is blocking"],
  },
  decision: {
    record: ["scripts/github/record-operator-decision.mjs", "Post an operator decision comment (accept, exempt, defer) behind the permission prompt"],
  },
  issue: {
    edit: ["scripts/github/edit-issue.mjs", "Edit issue title/body/assignees/milestone/state (close/reopen)"],
    create: ["scripts/github/create-issue.mjs", "Create an issue"],
    triage: ["scripts/github/triage-issue.mjs", "Record the triage verdict of the judge or an operator start confirmation on an issue"],
  },
  queue: QUEUE_ROWS,
  project: PROJECT_ROWS,
  inspect: {
    run: ["scripts/loop/inspect-run.mjs", "Inspect run state"],
    viewer: ["scripts/loop/inspect-run-viewer.mjs", "Start inspection viewer"],
  },
  refine: {
    verify: ["scripts/refine/verify.mjs", "Verify epic tree refinement integrity"],
    "decision-page": ["scripts/refine/ux-decision-page.mjs", "Render the static UX decision page from a run directory"],
  },
};

const column = (index: number) => Object.fromEntries(Object.entries(ROWS).map(([category, rows]) =>
  [category, Object.fromEntries(Object.entries(rows).map(([subcommand, row]) => [subcommand, row[index]]))]));

export const SUBCOMMAND_ROUTES = column(0);
export const SUBCOMMAND_DESCRIPTIONS = column(1);
