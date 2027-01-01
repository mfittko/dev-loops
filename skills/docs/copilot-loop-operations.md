# Copilot loop operations

Canonical owner for operating the deterministic Copilot PR follow-up state machine — the operational reference for the routed `copilot_pr_followup`, `wait_watch`, `reviewer_fixer`, and `final_approval` paths behind `dev-loop`. The machine's states and transitions are defined by [Copilot Loop State Graph](./copilot-loop-state-graph.md).

Use it with the [Copilot PR Follow-up Skill](../copilot-pr-followup/SKILL.md), the [Public Dev Loop Contract](./public-dev-loop-contract.md), and, when the current step depends on async start/resume/status or retrospective enforcement, the [Retrospective Checkpoint Contract](./retrospective-checkpoint-contract.md).

## Deterministic orchestration authority

At each PR-follow-up/watch decision, use `detect-copilot-loop-state.mjs` or reviewer-side
`detect-reviewer-loop-state.mjs` for the current state, allowed transitions, next action
and stop condition. Their mappings are owned by [Copilot Loop State Graph](./copilot-loop-state-graph.md)
and [Reviewer Loop State Graph](./reviewer-loop-state-graph.md).

For MVP `story -> PR -> tracker sync`, follow
[Tracker-First Story-to-PR Contract](./tracker-first-loop-state.md), including its
inherited `#21` authority/link/reverse-sync rules and post-merge sync verification.

## Key guarantees from the state machine

These routing guarantees are owned by [Copilot Loop State Graph](./copilot-loop-state-graph.md); see `COPILOT-STATE-UNRESOLVED-PRIORITY`, `COPILOT-STATE-TERMINAL-STOP`, `COPILOT-STATE-REPLY-BEFORE-REREQUEST`, and `COPILOT-STATE-ACTIVE-REQUEST-WAIT` there for the routing rules driving `unresolvedThreadCount`, `copilotReviewRequestStatus`, and `agentFixStatus`.

## How to use the state machine in practice

1. Run `node <dev-loops-package-root>/scripts/loop/detect-copilot-loop-state.mjs --repo <owner/name> --pr <number>`
   to get the current Copilot-loop state, decisive snapshot fields, and recommended next action.

2. After a separate `node <dev-loops-package-root>/scripts/github/request-copilot-review.mjs` call, apply `COPILOT-FOLLOWUP-REQUEST-BRANCHING` in the [follow-up skill](../copilot-pr-followup/SKILL.md), then refresh the detector normally. `--review-request-status` is unsupported. For combined detection/request/watch routing, use `copilot-pr-handoff.mjs` and consume its returned request/watch contract; it preserves its own request result, not an externally supplied override.

3. When the agent has applied a fix and wants to signal reply/resolve is next, build a snapshot
   with `agentFixStatus: "applied"` and use `--input <snapshot.json>` for interpretation.

4. Branch on the detector output instead of inventing a polling loop:
   - `state=waiting_for_copilot_review` with `snapshot.copilotReviewOnCurrentHead=false`: do **not** poll manually; either run `node <dev-loops-package-root>/scripts/loop/run-watch-cycle.mjs --repo <owner/name> --pr <number>` for persistent async waiting or report the wait state and resume later after the single detector call
   - `state=waiting_for_ci` with `snapshot.ciStatus` in `{ "pending", "none" }`: do **not** poll manually by default; use `node <dev-loops-package-root>/cli/index.mjs loop watch-ci --repo <owner/name> --pr <number> --timeout 540` or `node <dev-loops-package-root>/scripts/github/wait-pr-checks.mjs --repo <owner/name> --pr <number> --timeout 540` (one call waits at most about 170 s per `DEV-LOOP-PROBE-TIMEOUT-CEILING`; on `outcome: "pending"` run the returned `reissue` unchanged; settle-blocking with a 0/1/2 exit contract) to block-wait on the combined check/status state (provider-agnostic — CircleCI, GitHub Actions, and any external commit-status / check-run). `gh run watch <run-id>` is an Actions-only fallback when the current-head run id is already known and you know the gating checks are GitHub Actions. Either way, on `timeout`/`changed` report pending CI and resume later after the single detector refresh. The [Zero-suite local-validation exception](./copilot-ci-status-contract.md#zero-suite-local-validation-exception) never overrides a detector result of `none`. For `ciStatus` `none`, follow the answer for a head without a usable CI result in the [CI status contract](./copilot-ci-status-contract.md#zero-suite-local-validation-exception); its single `--timeout 600` wait replaces the wait above.
   - `snapshot.ciStatus="failure"` remains a stop/fix state, never a wait loop

5. For reviewer-side draft-review work, run `node <dev-loops-package-root>/scripts/loop/detect-reviewer-loop-state.mjs --repo <owner/name> --pr <number> [--local-state <path>]`.
   If the state reaches `draft_review_ready`, stage the pending review with
   `node <dev-loops-package-root>/scripts/github/stage-reviewer-draft.mjs --repo <owner/name> --pr <number> --review-file <merged-review.json> --local-state-output <state.json>`,
   then re-run the detector with `--local-state <state.json>`.

6. Interpret the machine output per [Interpreting Copilot completion versus PR lifecycle completion](./copilot-loop-state-graph.md#interpreting-copilot-completion-versus-pr-lifecycle-completion); a fresh gate-coordination `nextAction` takes precedence over a `pre_approval_gate` hint. For stop states (`review_request_unavailable`,
   `blocked_needs_user_decision`), report to the user and do not proceed.

7. Before you request another Copilot round on a later head, apply `COPILOT-STATE-CARRIED-CONVERGENCE`
   in [Copilot Loop State Graph](./copilot-loop-state-graph.md). It owns the carried-convergence
   preconditions and the `suppressed_post_convergence` outcome (ADR 0090).

## Judgment calls that remain in the agent layer

See [Copilot Loop State Graph](./copilot-loop-state-graph.md)'s "Agent judgment boundary" for the bounded list of decisions the state machine leaves to the agent.

## Pre-follow-up working rules

> **Phase boundary:** Steps 1-4 apply when no PR exists yet (issue intake).
> If a PR already exists, skip to [Deterministic orchestration authority](#deterministic-orchestration-authority) —
> the state machine owns all post-PR routing.

### Step 1: Choose the work item

Prefer a GitHub issue over an ad hoc TODO, prioritizing `type:task` under the relevant
epic and `status:ready`. Inspect milestone, labels and acceptance criteria; check for
an existing PR before proposing execution.

Useful checks:
- `node <dev-loops-package-root>/scripts/github/list-issues.mjs --repo <owner/name> --state open`
- `node <dev-loops-package-root>/scripts/github/view-issue.mjs --repo <owner/name> --issue <number>`
- `node <dev-loops-package-root>/scripts/github/gh-read.mjs pr-list --repo <owner/name> --state open`

For a status/progress/readiness/merge-state/next-step question (including “what is next”), follow `FACADE-STATUS-AUTHORITATIVE-FAIL-CLOSED` and the status reporting contract in [Public Dev Loop Contract](./public-dev-loop-contract.md), and include the resolved artifact identity in the answer. For issue targets, resolve issue↔PR linkage via the startup resolver (`node <dev-loops-package-root>/cli/index.mjs loop startup --issue <number>`, run inside the `dev-loop` async subagent) rather than running `detect-linked-issue-pr.mjs` manually.

### Step 2: Confirm issue scope before execution

Before implementation or follow-up fixes, summarize the issue number/title, parent
epic if present, milestone, labels, exact acceptance criteria, intended narrow scope
and non-goals inferred from the issue/plan.

If the work item is phase-like, ambiguous, or likely to shape more than one downstream step, default to a short fan-out / fan-in refinement pass before implementation:
- generate 2-3 plan variants in parallel when practical
- compare the variants explicitly
- merge them into one bounded execution plan
- only then proceed with GitHub execution

If the issue text is too vague, stop and ask a short clarification question rather than guessing.

### Step 3: Decide the next action

Use this heuristic:

#### Start the implementation in this session when
- there is a ready implementation issue with clear acceptance criteria
- no PR exists yet for that issue
- the next step is “start work” rather than “finish this already-open PR right now”

Follow Phase 4 of the [Issue Intake Procedure](issue-intake-procedure.md).

#### Prefer Pi follow-up when
- a PR already exists
- Copilot has already pushed work and now needs review/fix follow-up
- there are unresolved comments or failing checks
- the user wants async in-session watching and response

#### Prefer plain analysis only when
- the user is asking what should happen next
- authorization for GitHub state changes has not been given yet
- the issue/PR state is unclear and needs inspection first

### Step 4: Implementation handoff rules

Use the GitHub issue as authority; preserve its acceptance criteria and narrow scope,
without adjacent backlog work. Prefer one issue per PR unless the user requests bundling.

Before any GitHub mutation such as assigning the issue, posting instructions, or changing labels, confirm first unless explicitly authorized.

Implement the issue as [Issue Intake Procedure](issue-intake-procedure.md) Phase 4 describes, with implementation-focused, test-aware changes.

## PR description contract

This section governs tracker-backed PRs; issue-less/plan-file-backed PRs are governed by merge precondition 7 in merge-preconditions.md instead.

Author a detailed structured description ([Agent Instructions](../../AGENTS.md) when present, otherwise the [PR Body Skeleton](../dev-loop/templates/pr-body.md)). At minimum include change summary, scope/context, explicit acceptance criteria, explicit definition of done (`pr create` renders both sections from the issue matrix), explicit non-goals, and `Closes #N` (or `Fixes #N`, or a `Refs #N [slice: <id>]` line for a slice PR) for the linked issue.

Checkbox rule: acceptance criteria, definition-of-done items, and any task list must be rendered as real GitHub markdown checkboxes inside list items (`- [ ]` / `- [x]`, also `* [ ]` / `* [x]`). Do not wrap checkbox markers (e.g. `[x]`) in backticks. Do not place checkbox markers inside table cells — task lists are not interactive there even with a leading `- `.

`validateTrackerBackedPrBodySpec` (`@dev-loops/core/loop/pr-body-spec`,
reusing `validatePrBodySpec`) runs at BOTH ends of the lifecycle: `create-pr.mjs` fails
closed at PR-creation time on a non-conformant tracker-backed body, and `ready-for-review.mjs`
re-checks it at draft exit. For a PR closing an issue, its OWN body must contain an Objective/why section, an In scope section,
Acceptance criteria and Definition of done checklists, explicit Non-goals, and
`Closes #N`/`Fixes #N` (or a `Refs #N [slice: <id>]` line for a slice PR); otherwise it fails closed. A linked issue's criteria or reviewer
judgment cannot substitute. The
[PR Body Skeleton](../dev-loop/templates/pr-body.md) is conformant.

<!-- rule: OPS-PR-VALIDATION-STABLE-EVIDENCE -->
`OPS-PR-VALIDATION-STABLE-EVIDENCE`: For tracker-backed PRs, the PR description's Validation section MUST record each validation command or named check together with its stable pass/fail outcome. A SHA or result explicitly labelled historical is allowed. It MUST NOT include volatile aggregate test, assertion, or asset counts; skip counts; durations; timestamps; or incidental totals unless an explicit acceptance criterion makes that exact quantity behaviorally significant. A current-head SHA, a "current" or "fresh" head claim, and gate verdict or lifecycle status (for example "draft_gate clean at <sha>") MUST NOT appear in the body. These head-bound details and detailed totals MUST live in head-stamped validation artifacts and gate verdict comments. The description MUST NOT hold a list of changed files, or a count that a person must correct by hand when the diff changes; the validation commands and the sections that `pr create` renders from the issue matrix stay allowed. A gate requirement stated as DoD prose (for example "draft_gate and pre_approval_gate pass on the final head") is a requirement, not a status claim, and is allowed.

<!-- rule: OPS-DRAFT-FIRST-PR -->
`OPS-DRAFT-FIRST-PR`: New PRs MUST open as **draft** through `create-pr.mjs`, which
rejects `--ready`. Agents MUST NOT create ready PRs. The two sanctioned draft exits are
`ready-for-review.mjs` (`gh pr ready`) for a normal ready flip, and `restore-ready.mjs`
only to restore a PR that `convert-to-draft.mjs` made a transient draft while CI is
blocking. Both run through `readyForReview()` and require clean current-head `draft_gate` evidence (`GATE-EXEC-ROUND-CAP`, ADR 0324).
`LOCAL-PR-CREATE-CANONICAL` in [Local implementation](../local-implementation/SKILL.md)
owns the PR body skeleton.

Use `create-pr.mjs` only after authoritative issue↔PR resolution finds no open linked
PR; otherwise reuse/update that PR. The wrapper preserves `gh pr create`'s stdout
(the PR URL line first), appends the early-surface JSON line when a base resolves (plus a `{board}` line on the lightweight issue-less or body-less path), and defaults to self-assignment (`--assignee @me`).

A session that creates the branch and PR itself MUST run the pre-PR review per
`PRE-PR-BEFORE-FIRST-PUSH` in [Pre-push review contract](./pre-pr-review-contract.md)
before the branch's first push and before `create-pr.mjs`; until then, the session
and its sub-delegates commit locally and do not push. `pr create` also refuses without the review record (the guard and its writer are in `PRE-PR-BEFORE-FIRST-PUSH`).

MUST use `node <dev-loops-package-root>/scripts/github/create-pr.mjs --repo <owner/name> --assignee @me --base <base> --head <head> --title "..." --body-file <body-file>` (always draft, self-assigned by default; `--assignee @me` is the default).

<!-- rule: CLOSING-REF-BRANCH-MISMATCH -->
`CLOSING-REF-BRANCH-MISMATCH`: `create-pr.mjs` and `edit-pr.mjs` MUST fail closed
when ANY closing reference in `--body`/`--body-file` disagrees with the expected issue.
Check every case-insensitive `close`/`closes`/`closed`, `fix`/`fixes`/`fixed`, and
`resolve`/`resolves`/`resolved` reference; a correct first reference cannot excuse
a wrong later one. Resolve the expected issue from `issue-<N>` or `dl/issue-<N>-*`:
creation uses `--head`, otherwise the current branch, with explicit `--issue <n>`
taking precedence; editing uses the PR head branch, otherwise `closingIssuesReferences`.
Matching references, no closing references, or no resolvable issue (issue-less
lightweight) pass. `--allow-cross-issue` records an intentional exception. The guard
only compares issue numbers: it never rewrites the body or changes GitHub auto-close
semantics. `validatePrBodySpec` still owns the draft-exit `Closes`/`Fixes` vocabulary.

## Timeout and watch policy

One Copilot review watch boundary must be capped. Defaults:
- poll interval for review/activity watchers: **1 minute** (derived from `packages/core/src/loop/policy-constants.mts` DEFAULT_POLL_INTERVAL_MS)
- max watch timeout per Copilot review boundary: **30 minutes** (derived from `packages/core/src/loop/policy-constants.mts` COPILOT_REVIEW_WAIT_TIMEOUT_MS)
- if that 30-minute watch budget expires, refresh authoritative state once; if the refreshed state still resolves `waiting_for_copilot_review`, stop with `watch timeout — PR #<number> needs manual attention`
- do not silently extend that 30-minute cap unless the user or conductor explicitly authorizes a longer watch budget for the active PR
- parent/subagent no-activity threshold for watcher-style runs: at least **15 minutes**
- active-long-running notice threshold for watcher-style runs: about **30 minutes**

`probe-copilot-review.mjs`, `run-watch-cycle.mjs`, and the `watchArgs` emitted by `copilot-pr-handoff.mjs` build in these defaults. Do not pass removed CLI policy flags (`--poll-interval-ms`, `--probe-only`). The scripts reject them, and every routed `dev-loops` subcommand rejects them the same way, with the script's exit code and error text. `probe-copilot-review.mjs` does accept `--timeout` (watch budget in seconds; `0` = single immediate idle check, no watch); timeouts and intervals are otherwise derived from `packages/core/src/loop/policy-constants.mts`.

### Outer-loop checkpoint: canonical re-attachment artifact

`outer-loop.mjs` writes the outer-loop checkpoint (`tmp/copilot-loop/<owner>/<repo>/pr-<n>/outer-loop-state.json`) at every conductor cycle. It is the canonical re-attachment artifact for async subagent runs and records:

| Field | Meaning |
|---|---|
| `pr` | PR number |
| `repo` | Repository slug (`owner/name`; lowercased by `outer-loop.mjs`) |
| `outerAction` | Next action: `continue_wait`, `reenter_copilot_loop`, `reenter_reviewer_loop`, `stop`, `done` |
| `copilotState` | Current copilot inner-loop state |
| `reviewerState` | Current reviewer inner-loop state |
| `reviewerScope` | Reviewer scope mode (always present; e.g. `all_reviewers` or `single_reviewer`) |
| `reviewerLogin` | Reviewer GitHub login (always present; `null` unless single-reviewer scope) |
| `reason` | Stop reason (`null` when `outerAction` is not `stop`) |
| `timestamp` | ISO 8601 timestamp of checkpoint write |
| `waitCycles` | Number of wait cycles accumulated |
| `headSha` | PR head SHA at checkpoint time (`null` when unavailable) |

### Re-attachment contract

When a fresh `dev-loop` async subagent starts on a PR that already has an outer-loop
checkpoint, it must read the checkpoint before entering any intake or follow-up procedure:

1. If `outerAction` is `continue_wait` or `reenter_copilot_loop`: auto-resume the loop
   rather than treating the start as fresh intake.
2. If `outerAction` is `reenter_reviewer_loop`: enter the reviewer-loop path.
3. If `outerAction` is `stop`: the loop is blocked or needs a human decision; report the `reason` and ask for direction.
4. If no checkpoint or `outerAction` is `done`: `done` means the PR is merged/closed; normal fresh startup.

The checkpoint is the only source of truth for re-attachment. Do not rely on chat context
or local notes to determine "where we left off."

## Hard rule: no agent-authored shell polling

Helper-owned sleep inside `run-watch-cycle.mjs` or `probe-copilot-review.mjs` is allowed and is not a blocker. Agent-authored shell polling (`sleep`, `for`, `while`, `timeout` wrappers around tool invocations) is a contract breach. The one exception is the bounded local loop of `COPILOT-FOLLOWUP-WAIT-TOOLS`; the [copilot-pr-followup skill](../copilot-pr-followup/SKILL.md) owns its limits. This rule applies to ALL repos using the dev-loop workflow.

## Runner handoff teardown

<!-- rule: RUNNER-HANDOFF-TEARDOWN -->
`RUNNER-HANDOFF-TEARDOWN`: A coordinator that owns a PR runner claim MUST release it at hand-back with `pr-runner-coordination.mjs handoff --repo <owner/name> --pr <number>`. The routed form is `node <dev-loops-package-root>/cli/index.mjs loop runner-coordination handoff --repo <owner/name> --pr <number>`, which Claude Code runs through the `dev-loops-run` launcher, with no `--run-id`, no `DEVLOOPS_RUN_ID=` prefix and no `export`. Every command that heartbeats, asserts or releases a claim resolves the lane's run id in this order: verified native Codex identity on Codex; otherwise `DEVLOOPS_RUN_ID`, `PI_SUBAGENT_RUN_ID`, the local lane run-context file `<worktree>/.pi/dev-loop-run-context.json` for a native Pi async descendant of the session whose id that file holds (ignoring a symlinked directory or file, or an unverifiable path), the native Pi synthesis, then the lane file as the fallback outside native Pi async contexts. A lane id names the Claude Code session that minted it: under Claude Code with `CLAUDE_CODE_SESSION_ID` set, the minted id is `devloops-<uuid>.<session key>`, and the session key is the first 12 hex characters of the SHA-256 of the session id. A Claude Code session with another key that reads such a lane file resolves the same id with its own key and never writes the file. While the claim is fresh, its claim and takeover are refused with `active_run_exists`; its heartbeat, assert, watch claim, release and handoff with `ownership_lost`; its automatic release returns `release_skipped`. Subagents and `claude --resume <session-id>` keep the session id; `/clear`, `/branch`, a fork and a move to the background change it. Recovery for a live owner, where X is the owner run id that the refusal prints: when the operator confirms that the other session has ended, or an earlier accepted `loop startup --claim` of the refused lane itself reported run X, run `node <dev-loops-package-root>/cli/index.mjs loop runner-coordination release --repo <owner/name> --pr <number> --run-id X`, then `loop startup --claim`. For a stale owner (by default 30 minutes without a heartbeat), the claim, assert and heartbeat refusals print the `takeover` command; run it, then `loop startup --claim`. In every other case, and when the first session returns after one of these recoveries, the refused lane stops, because the other session owns the PR. In the linked worktree, `loop startup --claim` mints an id and writes the file when no run id resolves. It reuses the file when it already holds the resolved id. Otherwise it writes or replaces the file only for a file-safe id supplied by an env carrier or the caller's own native Pi synthesis. It reports the resolved id as `runContext.runId` and the path written or reused as `runContext.statePath`. If the id does not match the file format (`[A-Za-z0-9._:-]{1,128}`) and is not already stored, or was learned only from a file that changed or disappeared before reuse, startup leaves the file alone and reports `runContext.statePath: null`. A `handoff_recorded` or `handoff_noop` result deletes that file when it holds the handed-off run id and the handoff runs from that lane's linked worktree, so the next `loop startup --claim` in that worktree resolves or mints its own run id. `handoff_recorded` also deletes a file that holds the same lane id with the key of another session. `handoff_noop` does this only when the caller's own run was the last one on the claim record, for example after its own `release`. The delete is best-effort: a symlinked path or a failed delete leaves the file and does not change the result. A file that holds any other id stays. `loop startup --pr <n> --claim` takes the PR runner claim for the lane run id and reports it as `runnerClaim`. It refuses with `needs_reconcile` and the reason `active_run_exists` when another run holds the claim, and it never takes over. Every other startup route takes no claim. There, the first runner-coordinated command, such as the Copilot review request or a CI or review probe, takes it, so a `handoff_noop` before that writer is the expected result. `loop startup --claim` must run from the lane's linked worktree. From the main checkout or outside a checkout, with no run id from the environment or the Pi synthesis, it writes no file and returns `needs_reconcile`, whose `nextAction` says to check `git worktree list` first. When a worktree under `tmp/worktrees/dev-loops/` already has the lane's branch (for a PR, its head branch), the coordinator re-runs `loop startup --claim` from that worktree. Otherwise it runs the named `loop ensure-worktree` command, which creates or reuses the named worktree path, and re-runs `loop startup --claim` from there. One exception: from the main checkout, an `--issue` start that routes to `local_implementation` first returns the worktree-isolation refusal, whose `nextAction` names only the worktree path and the `loop ensure-worktree` command. On native Codex it never writes the file. A lane started without `--claim` (queue pickup, or a request that names no target) resolves its run id from the environment, the Pi synthesis or an existing run-context file in its linked worktree; startup mints no run id on those routes. A coordinator that starts or resumes a loop on a target it owns, including a successor on an already-assigned PR, runs `loop startup --claim` from the lane's linked worktree. That call reuses the file when it already holds the resolved id. A release keeps the file. Queue pickup still starts without `--claim`. A lane started without `--claim` holds no run id and takes no runner claim only when no run id resolves from the environment or the Pi synthesis and no run-context file exists in its linked worktree. Run the claim commands from the lane's linked worktree; a run-context file in the main checkout or a git submodule checkout is never read. When a run id resolves, `handoff` uses it and a mismatching `--run-id` is `ownership_lost`. When none resolves, the explicit `--run-id <the id used at claim>` is accepted as the identity and the handoff succeeds only when it equals the active owner; any other owner gives `ownership_lost`. On native Codex the verified thread identity is still required, no run-context file overrides it, and an explicit `--run-id` alone is refused with `run_id_required`. With neither id, `handoff` refuses with `run_id_required` and a message that names the remedy. The automatic release at a terminal stop (`loop handoff`, `loop gate-coordination`) resolves the same run id. When the result carries `runnerRelease.status: skipped_no_async_run_id` (its `remedy` names the command), a coordinator that claimed the PR MUST run the explicit `handoff` before its hand-back. Stale-claim recovery: when a writer refuses because the lane's own claim is stale (`Active run <id> … is stale`), run `pr-runner-coordination.mjs takeover --repo <owner/name> --pr <number> --run-id <runContext.runId>` (routed: `node <dev-loops-package-root>/cli/index.mjs loop runner-coordination takeover ...`) and retry the writer. Without a claim the handoff writes nothing: `handoff_noop` when no owner exists, `ownership_lost` (exit 1) when another run holds the claim. A fixer's CI wait runs `wait-pr-checks.mjs --no-claim`, which takes no claim, so a completed fixer leaves the runner claim as it found it; when a fixer still owns the claim (an older template), resume that worker to run `pr-runner-coordination.mjs handoff --repo <owner/name> --pr <number>`, then retry. `takeover` succeeds only once `status` reports `stale: true` (exit signal or max age); otherwise it refuses with `active_run_exists`, and a missing run id is `run_id_required`. `status` reports `stale` and `staleReason`, and `takeover` refuses a live non-stale owner.

## Hard rule: no inline interpreters

<!-- rule: OPS-NO-INLINE-INTERPRETER -->
`OPS-NO-INLINE-INTERPRETER`: Coordinator and agent flows MUST NOT invoke an inline interpreter (`node -e`/`node --eval`, `python3 -c`, `bun -e`/`--eval`/`-p`/`--print`, `bun -` or `bun <<EOF` stdin scripts, `python3 - <<EOF` heredocs, or equivalent) to (a) parse any dev-loops tool output, or (b) mutate repository files. A scratch script (`.mjs`, `.py` or `.sh`) written and run in place of a denied inline command counts as an inline interpreter. Sanctioned paths: a tool's `--jq`/`--silent` output flags (or `gh ... --jq`) for (a); the editor/patch tools, or `gh ... --body-file` composed from a `--jq` read, for (b). The hook does not cover interpreters outside the pinned toolchain (node, python, bun), such as `perl`, `ruby` and `deno`. This rule applies to ALL repos using the dev-loop workflow.

Post-watch read pattern: after a probe/watch settles, do not parse its output — re-read state via `detect-copilot-loop-state.mjs --repo <owner/name> --pr <number>`; read the unresolved thread bodies via `capture-review-threads.mjs --repo <owner/name> --pr <number> --unresolved --bodies` (the canonical working-set read, with trusted bodies pre-joined per thread; a thread with no trusted comment appears in `skippedUntrusted`, `GATE-REVIEW-COMMENT-TRUST`) and the thread/comment ids for reply-resolve via `list-review-threads.mjs --repo <owner/name> --pr <number> --unresolved-only` (see [Copilot PR Follow-up Skill](../copilot-pr-followup/SKILL.md) Step 6).

If the polling interval is 1 minute, do not treat silence shorter than one full poll interval as suspicious, and do not configure needs-attention thresholds close to a few seconds for this loop.

## Hard rule: editor-tool writes

<!-- rule: OPS-EDITOR-TOOL-WRITES -->
`OPS-EDITOR-TOOL-WRITES`: A coordinator (`dev-loop`, `gate-coordinator`), developer or fixer MUST write repository files with the Edit and Write tools, never with a direct shell write (a redirect, `tee`, `sed -i`, `perl -i` or a `cp`/`mv` over an existing file). A repo script that a task or work order names, such as the asset generator, may write files. The Claude Bash gate denies a shell write whose target is a repository file that is not gitignored (tracked or new), or whose target it cannot resolve. A write is a redirect, `tee`, `sed -i` or `perl -i`. A coordinator is also denied a repo-mutating `cp`/`mv` destination, an `rm`/`mv` of an existing repository file or directory and a `dev-loops-run`, `node` or `bun` script under the repository `tmp/`. A coordinator is also denied a direct `node`, `bun` or `python` run of a literal script path under the repository `tmp/`, or outside every repository and the dev-loops toolchain root. The check also applies where the existing classifier already resolves the interpreter head (launcher words, `bash -c` payloads, substitutions); no other run form has a hook rule, and a script behind an unknown value flag is not detected (ADR 3600). A developer or fixer is also denied a `cp`/`mv` over an existing file, including `<dir>/<basename>` for a directory destination, and any `cp`/`mv` under a `.git` segment, and keeps a copy or rename to a new path and `rm`, because Edit and Write cannot rename or delete (`WORKTREE-NONINTERACTIVE-FILE-OPS`). A target under `tmp/`, another gitignored path or outside every repository (`/dev/null`) is allowed. A coordinator deny names `COORDINATOR_DELEGATION_BOUNDARY` (delegate the edit to a developer worker; for a denied script run, run a script from the sanctioned roots through `dev-loops-run --repo-root <checkout> scripts/<path>`, or delegate). A developer or fixer deny names this rule (write the file with the Edit or Write tool). A deny of an unresolvable target also says to rerun with a literal path: an absolute path, or a relative path after a `cd` joined to the write with `&&`. The gate does not classify `git apply`, `patch`, `git checkout -- <path>`, package managers or scripts under `scripts/` or `cli/` that write files. Pi stays convention-only (ADR 0328).

## Hard rule: no timeout wrapper

<!-- rule: OPS-NO-TIMEOUT-WRAPPER -->
`OPS-NO-TIMEOUT-WRAPPER`: Coordinator and agent flows MUST NOT wrap a sanctioned dev-loops command in `timeout N`: the wrapper hides the `dev-loops-run` head from operator allow rules (issue 2755). Run the command bare. Wait and probe tools bound themselves with `--timeout <seconds>`; other commands rely on the harness tool-call timeout. The Bash-gate hook denies the wrapped form with this rule ID.

## Hard rule: no pattern kill

<!-- rule: OPS-NO-PATTERN-KILL -->
`OPS-NO-PATTERN-KILL`: An agent MUST stop only a process that it started, by its task id or its PID. The orchestrator MAY also stop an orphaned shell or a process that an ended agent left running, when an operator instruction or a skill step calls for that stop. It uses the task id or one literal PID, and it confirms the working directory of the process first. Every agent, the orchestrator included, MUST NOT select a process by name, by pattern or by a PID list computed from either one. An agent MUST stop each background task that it started, by its task id or its PID, before it hands back. To find a PID, list candidates with `pgrep -fl <pattern>`, confirm the working directory of the process, then run `kill <pid>`. The Claude Bash gate denies, for every actor in a managed repository, `killall` and every `pkill` form except `pkill -P <pid>` with a literal number. The hook sees only a literal `pkill` or `killall` command word, also behind a wrapper, in `$(...)`, in backticks and in `bash -c` or `eval` text. It does not see `kill $(pgrep ...)`, `xargs kill`, a loop over `ps` output, a command name built at run time or a `find -exec` form outside that walk; this rule forbids them too. Enforcement is Claude Code only, and Pi stays convention-only.

## Hard rule: policy-hook denial is recoverable

<!-- rule: OPS-POLICY-HOOK-DENIAL-RECOVERABLE -->
`OPS-POLICY-HOOK-DENIAL-RECOVERABLE`: A dev-loops policy-hook denial ends its text with one marker line, `policy-hook: <rule-id>; compliant form: <text>`. On such a denial the actor does not run the denied command. It tries the named compliant form once within its role authority and continues only if the correction succeeds. A compliant form can be the same command with the denied part removed, for example without a stray interpreter or without a read joined to a launcher call. The actor reports the denial text and the compliant form at its next hand-back boundary. A failed correction stops the actor, who hands back the original denial verbatim and the correction result. A denial without the `policy-hook:` marker line stops the actor immediately; this covers a permission denial, an auto-mode classifier denial, a hook denial with a `stop:` marker line (apart from the one search-or-read exception of `OPS-HOOK-STOP-CLASS`) and a denial from an operator-installed guard outside dev-loops. The actor runs the compliant form only when its own role contract permits that action; otherwise it stops and hands back the denial text verbatim. The recovery for every stop is the same hand-back: the actor quotes the denial text verbatim, and the orchestrator decides with the operator. "Once" is counted inside one actor run from the actor's own transcript. The Pi read-only guard ends every reviewer denial with the `REVIEW_READ_BOUNDARY` marker. A `claude` or `pi` command denial ends with the `SUBAGENT_HARNESS_CLI` marker on Claude Code and on Pi. The marker set is `POLICY_HOOK_COMPLIANT_FORMS` in `packages/core/src/loop/bash-gate-decisions.mjs` for the forms that Claude Code hooks read, and `PI_POLICY_HOOK_COMPLIANT_FORMS` in `extension/readonly-role-gate.ts` for the Pi-only forms.

<!-- rule: OPS-ONE-COMMAND-PER-STEP -->
`OPS-ONE-COMMAND-PER-STEP`: Under Claude Code, an actor runs each lifecycle step as its own Bash call. A lifecycle step is a commit, a push, a verdict or validation record, `pr create`, the ready flip or a merge. No `&&`, `||`, `;`, `|`, `&` or newline joins a lifecycle step to another command. Claude Code checks every subcommand of a compound command on its own (https://code.claude.com/docs/en/permissions.md, "Compound commands"). Under Claude Code, an actor reads a repository file with the Read tool, and searches with the Grep tool when its tool list grants Grep. An actor reads GitHub state through its `scripts/github/` wrapper, for example `probe-ci-status.mjs --commit <oid>` instead of a raw `gh run list` (full form for one read: `probe-ci-status.mjs --repo <owner/name> --commit <oid> --timeout 0`). On an auto-mode classifier denial the actor stops under `OPS-POLICY-HOOK-DENIAL-RECOVERABLE` and quotes the denial text verbatim; the hand-back also names the exact denied command. The orchestrator then asks the operator one question through the question tool, under `MAIN-AGENT-OPERATOR-QUESTION-SCOPE` and `MAIN-AGENT-ASK-NOT-BLOCK-LANES` in `skills/docs/main-agent-contract.md`. The question quotes the denied command and the denial category. It offers `Re-dispatch` only when the denied command breaks the one-command form; the re-dispatched lane runs the step as single calls. It always offers `Operator runs it` (the operator runs the exact command with `!`; the documented known gap under `PURPOSE-OPERATOR-ANSWERS-ONLY`, logged as a blocker in the issue that owns the stopping tool) and `Stop the lane`. The orchestrator never relays an operator approval to a subagent as consent, and no actor reruns the same denied form.

<!-- rule: OPS-HOOK-STOP-CLASS -->
`OPS-HOOK-STOP-CLASS`: A dev-loops hook stops an actor for exactly two classes, and every terminal dev-loops denial ends with one marker line, `stop: <class>; <deny-id>; <one-sentence reason>`. The class `escalate` means the actor may not decide this and an operator or the orchestrator must. The class `process-change` means the outcome shows that a rule, contract or tool must change. On a `stop:` marker the actor stops and hands back the denial text verbatim. One exception applies only when every part of the denied command, including substitutions and nested shell text, searches or reads repository files, and the denial ends with a `stop: escalate` marker. The actor then searches once with a pattern that holds no `gh` word, or reads the files with the Read tool, reports the denial at its hand-back and continues. In every other case the actor stops. The actor runs no part of the denied command again unchanged. For `escalate`, the orchestrator decides with the operator. For `process-change`, the orchestrator also files one follow-up issue or records one retro finding that cites the deny id, so the lesson lands in a durable home (`STYLE-DURABLE-RULE-HOME`). Every other dev-loops denial ends with the `policy-hook:` marker of `OPS-POLICY-HOOK-DENIAL-RECOVERABLE`. A brief or an emitted work order adds no command ban on top of the role contracts and the dev-loops hook denials; the bans in the role contracts stay unchanged. Permission and auto-mode classifier denials belong to Claude Code and carry no dev-loops marker. The marker set is `TERMINAL_STOP_REASONS` in `packages/core/src/loop/bash-gate-decisions.mjs`, and `withHookMarker` builds both marker lines.

## Codex runtime setup

<!-- rule: OPS-WRITABLE-TOOL-CACHE -->
`OPS-WRITABLE-TOOL-CACHE`: Sanctioned validation and log tooling MUST route child-tool caches deterministically without per-command agent overrides. npm smoke tests preserve an explicit cache or a writable default, and otherwise probe a temporary cache before consuming npm commands. Actions log retrieval uses the uncached per-job API. A real permission denial still stops the actor under `OPS-CODEX-RUNTIME-SETUP`; this rule grants no permission changes or denial retries.

<!-- rule: OPS-CODEX-RUNTIME-SETUP -->
`OPS-CODEX-RUNTIME-SETUP`: Codex coordinators and workers MUST apply this setup before scoped artifact writes, Git writes or targeted verification, after any mandatory startup/envelope or pull-first bootstrap. Fixers verify the pinned contract digests and apply the copy of this rule inlined in their role template. This is bounded runtime guidance, not comprehensive Codex support; it never broadens the role, branch, paths or phase authority. `operation: complete` remains delivery-only: no source edits, source validation, staging or commit. Only the completion order may authorize pushing `candidateHead` to the verified branch when the remote trails it. If the remote already matches, skip the push.

- Use actual managed tools and permissions. Codex has no native Claude role or Claude hook grant. Preserve legitimately inherited run context and the invoked operation's context requirements; never fabricate Claude/Pi identity variables, alter permission settings, launch another harness or work around a denied tool (a denial with the `policy-hook:` marker line is the sanctioned exception, `OPS-POLICY-HOOK-DENIAL-RECOVERABLE`).
- For searches, use only forms permitted by the active role and managed tool permissions. See the [cross-harness search rules](cross-harness-regression-contract.md#read-only-role-enforcement-on-pi).
- Give each `npm view` or `pnpm view` lookup a new cache directory: `npm_config_cache="$(mktemp -d)" npm view <package> version`. Sanctioned validation and log commands get no prefix.
- For temporary artifacts and repository edits, use supported native file/patch tools with absolute paths. Read back artifacts with file-read tools or `cat`. Apply `OPS-NO-INLINE-INTERPRETER` above to temporary artifacts too: no inline Python/Node or interpreter heredoc for artifact writing or output parsing. Use sanctioned CLI output selectors for parsing.
- Before an authorized protected Git write, obtain read-only facts from the explicit authorized worktree: `git rev-parse --show-toplevel`, `git branch --show-current`, `git rev-parse --path-format=absolute --git-dir` and `git rev-parse --path-format=absolute --git-common-dir`. Linked worktrees may place per-worktree and shared Git metadata outside writable roots. Check those actual absolute locations against the managed permission profile; a writable checkout does not imply writable shared metadata. Stop on a branch/root mismatch. Address mutations with `git -C <absolute-authorized-worktree> ...` per [Worktree guidance](./worktree-guidance.md#default-rule-use-a-worktree-for-mutating-local-work).
- Under Codex only, before an authorized Git write to protected shared Git metadata, use `tools.exec_command` with `sandbox_permissions: "require_escalated"` and a factual `justification` up front when the actual managed environment requires it; do not probe with a write expected to be denied. Apply the same resource check to configured targeted suites needing shared Git metadata or local sockets. A managed request remains subject to normal approval review; it does not grant new workflow authority. A rejected request is a denial.
- A local WebKit launch can abort inside the workspace sandbox. When `loop ui-review-drive` stops with `browserType.launch: Target page, context or browser has been closed`, run the same command once more with the approval request of the previous bullet. This stop is a runner setup gap and no denial.
- An ordinary command-input error or executed failing test is not automatically a permission/classifier denial; inspect the actual result and use supported recovery only if there was no real denial. A permission or classifier denial, or any denial without the `policy-hook:` marker line, stops this actor immediately: no subsequent read, verification or alternate-command attempt (a denial with the marker line follows `OPS-POLICY-HOOK-DENIAL-RECOVERABLE`). Hand back the original denial verbatim and already-known cwd, branch, tool, permissions and runtime context. Do not provoke a denial to test this rule or retry a denied form.
- A sandbox block of an optional process listing is a command result and no denial. This covers only a read-only `ps`, `top` or `pgrep` call that no step requires and that the sandbox itself blocks (for example `operation not permitted: ps`) while the result of a test command that this actor started is not yet collected. Record the command and its output for the hand-back. Then collect the test result through the tool session that started the test. Run no second process listing and no cleanup. A rejected approval request stays a denial, and this bullet changes no other stop.
- Record actual collaboration parent/child task identities and actual `CODEX_THREAD_ID` (or its absence) from genuine runtime evidence, the setup source, native commands/tools and outcomes. A parent's recorded binding is not proof of child inheritance. Report an actual commit or precise blocker; static contract tests do not prove runtime permission enforcement, and Codex evidence must never claim native Claude hooks ran.
- Native Codex async context requires matching first-record `session_meta` child evidence (`source.subagent.thread_spawn`, consistent parent IDs and positive depth); `CODEX_THREAD_ID` alone is only a lookup key. The bounded current-layout reader fails closed on missing, unsupported or uncertain metadata and derives the shared `codex-thread-<child-id>` run identity without inherited Pi/neutral markers. MAIN follows [Codex active joins](./main-agent-contract.md#codex-active-joins) to mitigate the upstream idle-parent wake limitation; this is not a repair to Codex itself.

For the operator: a linked-worktree lane under the Codex `workspace-write` sandbox needs write access to Git metadata that the sandbox protects. Set `sandbox_workspace_write.writable_roots` to `["<repo>/.git","<repo>/.git/worktrees/<name>"]`. A session started in the main checkout needs only `<repo>/.git`, which covers every worktree. A session started in a linked worktree also needs `<repo>/.git/worktrees/<name>`, the path of that worktree. Only the operator changes this setting, and the change applies to a new Codex session. With this setting, a sandboxed Codex session can also change the Git hooks and the Git configuration of the repository, so the operator sets it only for sessions that they trust with that.

Pi and Claude keep their existing role loading, native tools and hook authority. This section adds no native enforcement to either harness.

<!-- rule: OPS-STAGED-SECRET-SCAN -->
`OPS-STAGED-SECRET-SCAN`: For authorized implementation work, run staging, staged secret scan and commit as three separate tool invocations; inspect each native exit before the next. A failed stage permits no scan or commit; a scanner error stops the actor and hands back `blocker: secret_scan_error` with the scanner's error text, and no credential exits apply. Each scanner hit is a candidate the actor judges from its file, line and `ruleId`. A real credential stops the actor with a typed hand-back `blocker: secret_scan_hit` that names file, line, `ruleId` and the two exits: remove and rotate the credential, or add a same-line `secret-scan:allow <reason>` marker for a public value. A public value gets that marker; re-stage and re-scan before the commit. A denied marker edit stops the actor and is never retried through another agent. Resolve the scanner from the verified selected source/install toolchain (for fixers, the emitting root): verify `scripts/security/scan-staged-diff.mjs` there, then invoke `node <absolute-verified-scanner-path>` with the authorized mutation worktree as explicit cwd. Never select a cwd-relative consumer script or change cwd to the toolchain. Follow [WORKTREE-SCRIPT-LAUNCHER-CWD](./worktree-guidance.md#agent-shell-commands) for launcher use and retain existing commit and validation contracts. The secret-scan blockers and exits (`secret_scan_hit`, `secret_scan_error`, remove and rotate, `secret-scan:allow`) bind every harness, Claude and Pi included. This rule grants no stage or commit permission to artifact-only roles or delivery-only operations.
