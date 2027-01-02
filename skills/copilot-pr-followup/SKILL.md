---
name: copilot-pr-followup
description: >-
  Internal routed strategy behind `dev-loop` for GitHub-first Copilot-owned PR
  follow-up: inspect the canonical PR state, request or re-request Copilot when
  appropriate, wait deterministically for new review activity, run narrow Pi
  fix/reply/resolve passes, verify gate evidence, and stop for explicit human
  approval before merge.
compatibility: Internal routed strategy for Copilot PR follow-up. Needs gh auth for PR-followup automation.
allowed-tools: read bash edit write subagent review_loop
user-invocable: false
---

# Copilot PR Follow-up

Canonical internal owner of post-PR mechanics behind public `dev-loop`: discovery,
watch, fix/reply/resolve/re-request, gates, final approval and merge readiness.

## Route ownership

Use this skill whenever the public router lands on any PR-follow-up path that shares the same
post-PR mechanics:
- `copilot_pr_followup`
- `external_pr_followup`
- `reviewer_fixer`
- `wait_watch` uses the separate [Wait / Watch Procedure](../docs/wait-watch-procedure.md);
  load this full follow-up skill only when a fresh envelope selects follow-up.

Route-specific companion docs:
- routed `issue_intake` work is implemented through this skill plus [Copilot Loop Operations](../docs/copilot-loop-operations.md) and [Issue Intake Procedure](../docs/issue-intake-procedure.md)
- routed `final_approval` work is implemented through this skill's **Human approval checkpoint** section; [Final Approval](../final-approval/SKILL.md) is now a thin redirect to that canonical section
- the deterministic state-machine/operator guide lives in [Copilot Loop Operations](../docs/copilot-loop-operations.md)

## Operational cookbook

<!-- pi-only -->
Resolve `<dev-loops-package-root>` in the script commands below per the CLI invocation section of [dev-loop SKILL](../dev-loop/SKILL.md).
<!-- /pi-only -->

**1. Detect current loop state**
```sh
node <dev-loops-package-root>/scripts/loop/detect-copilot-loop-state.mjs --repo <owner/name> --pr <number>
```
Emits JSON including `{ ok: true, state, allowedTransitions, nextAction, snapshot }`. Follow `nextAction`.

**2. One-step detect → request → emit watch params (preferred handoff contract)**
Before this claim-capable handoff, a Codex coordinator inspects its actual tools for `collaboration.spawn_agent`. When absent, pass `--codex-reviewer-spawn-unavailable` on the command below, including after a coordinator work-order pull. The shared pre-claim boundary resolves the live gate and dispatch mode; return `FANOUT_UNAVAILABLE` with its recovery when refused. When present, omit the signal. Follow `GATE-EXEC-CODEX-PRECLAIM-CAPABILITY` in [Gate coordinator fan-out rules](../docs/gate-coordinator-fanout-contract.md#fail-closed-fan-out-unavailable--route-to-conductor); Pi and Claude keep the ordinary command.

```sh
node <dev-loops-package-root>/scripts/loop/copilot-pr-handoff.mjs --repo <owner/name> --pr <number>
```
Use this helper output as source of truth for the normal routing seam. Interpret:
- `requestWatchContract.routingState` for request-vs-watch posture
- `requestWatchContract.requestStatus` and top-level `action` / `nextAction`
- `watchArgs` only when `action: "watch"` and `requestWatchContract.watchEntryConfirmed=true`
- `requestWatchContract.stopState` for explicit blocked/stop handling

**3. Preferred async wait-boundary helper**
```sh
node <dev-loops-package-root>/scripts/loop/run-watch-cycle.mjs --repo <owner/name> --pr <number>
```
Persistent async watch/fix loop, not handoff-only behavior: `watch → detect → if threads found, fix + reply + resolve → re-request → watch again → … → pre_approval_gate → merge`. A single returned watch cycle is never completion by itself.

<!-- pi-only -->
**PERSISTENCE MODEL: Subagents do bounded implementation tasks and exit on external wait. The main session drives the loop and re-dispatches when continuation is feasible.** If `cycleDisposition` is `pending` and `terminal` is `false`, the subagent exits on the wait boundary; the main session re-dispatches another watch boundary.
<!-- /pi-only -->

> Under the Claude Code harness, the `dev-loops:dev-loop` coordinator runs this loop as one agent. The helper-owned wait tools (`node <dev-loops-package-root>/cli/index.mjs loop watch-cycle`, `gh run watch`, `node <dev-loops-package-root>/cli/index.mjs gate probe-copilot`) block and return. When `cycleDisposition` is `pending` and `terminal` is `false`, the coordinator runs the next watch cycle itself. The coordinator does not exit on the wait boundary for a parent re-dispatch; it drives the loop until a terminal state or the watch budget expires, and it also stops at each run-ending case under `COORDINATOR-ROUND-BOUNDARY-HANDBACK` (the end of a gate round and the end of a fix pass). A bounded fix may still go to the `fixer` agent (Step 6).

Max watch timeout: **30 minutes** (from `policy-constants.mts` COPILOT_REVIEW_WAIT_TIMEOUT_MS); expired budget + still `waiting_for_copilot_review` = hard stop. If the user explicitly asks for async handoff-only behavior, say that out loud and stop after the handoff boundary.

**4. Low-level helpers**
```sh
node <dev-loops-package-root>/scripts/github/request-copilot-review.mjs --help
node <dev-loops-package-root>/scripts/github/probe-copilot-review.mjs --help
node <dev-loops-package-root>/scripts/github/list-review-threads.mjs --help
node <dev-loops-package-root>/scripts/github/wait-pr-checks.mjs --help
node <dev-loops-package-root>/scripts/loop/detect-copilot-loop-state.mjs --help
```

For detailed machine guarantees, judgment calls, pre-follow-up planning rules, PR description rules, and timeout defaults, use [Copilot Loop Operations](../docs/copilot-loop-operations.md).

## Required startup reads

Read the canonical entrypoint briefing first: [Entrypoint Strategies](../docs/entrypoint-strategies.md#copilot-pr-follow-up). Then read only the contract docs needed for the current step:

- [Agent Instructions](../../AGENTS.md) (repo constitution)
- [Public Dev Loop Contract](../docs/public-dev-loop-contract.md) (always)
- [Retrospective Checkpoint Contract](../docs/retrospective-checkpoint-contract.md) (when async state/resume applies)
- Active GitHub issue/PR
- Task-relevant source, tests, config, and CI

Route-dependent: see [Copilot Loop Operations](../docs/copilot-loop-operations.md) and [Issue Intake Procedure](../docs/issue-intake-procedure.md) when relevant.
Verify all material claims against source, tests, configuration, and CI.

## Skill asset path resolution

Resolve contract paths from the running skill's installation layout, not the target repository.

Use this rule:
- if the skill is installed as a normalized standalone copy, the required bundled contract docs live under the shared `../docs/` directory next to the installed skill directories. <!-- rule: ASSET-PATH-INSTALLED-NO-ASSUME --> `ASSET-PATH-INSTALLED-NO-ASSUME`: Agents MUST NOT assume helper scripts are bundled unless that installed layout actually contains them.
- if you are working in the `dev-loops` source repository, this skill file lives under `skills/copilot-pr-followup/`, so required bundled contract docs live one level up at `../docs/`
- when in doubt, resolve contract paths relative to this [skill file](./SKILL.md) first, then verify the target file exists before reading it

Required bundled runtime contract docs for installed copies of this skill:
- [Public Dev Loop Contract](../docs/public-dev-loop-contract.md)
- [Retrospective Checkpoint Contract](../docs/retrospective-checkpoint-contract.md)
- [Issue Intake Procedure](../docs/issue-intake-procedure.md)
- [Copilot Loop Operations](../docs/copilot-loop-operations.md)

Read the bundled `../docs/` files. A missing required contract is a packaging/installer bug; do not assume a source checkout is available.
<!-- rule: ASSET-PATH-SOURCE-NO-REPO-LOCAL --> `ASSET-PATH-SOURCE-NO-REPO-LOCAL`: Agents MUST NOT assume `scripts/...` is repo-local to the target codebase they are operating on.

### Stale-installed-CLI: prefer worktree-source verdict/ledger tooling (#1661)

Before running verdict/ledger tooling, resolve its source with this helper. An older installed CLI can lack the gate-evidence CI exclusion and block a `pre_approval_gate` verdict on `WAITING_FOR_CI`.

```sh
node <dev-loops-package-root>/scripts/loop/resolve-verdict-ledger-source.mjs --jq .preferredSource
```

- When `preferredSource` is `worktree`, run the verdict/ledger tooling (`upsert-checkpoint-verdict.mjs`, `write-gate-findings-log.mjs`, `detect-checkpoint-evidence.mjs`, and their gate helpers) from the worktree/source `scripts/` layout instead of the installed layout.
- When `preferredSource` is `installed`, run them from the `scripts/` folder of the installed dev-loops package, as usual.
- The helper fails soft to the installed layout when a version cannot be read. The selection changes the tooling source, not gate behavior.

`GATE-EXEC-SOURCE-READ-WORKTREE` and its briefing-prefix wiring are owned by [Gate coordinator fan-out rules](../docs/gate-coordinator-fanout-contract.md).

## Authority and safety rules

Source code, tests, CI, and config are authoritative. Generated wiki is navigation aid only. See [Confirmation Rules](../docs/confirmation-rules.md), [Stop Conditions](../docs/stop-conditions.md), and [Merge Preconditions](../docs/merge-preconditions.md) for authorization boundaries.

## Structural quality

Apply [Structural Quality](../docs/structural-quality.md) standards from the `deep` review angle during implementation and follow-up fixes.

## Step 5: PR discovery and interpretation

Treat the PR as the main working artifact once it exists.

Before invoking `resolve-dev-loop-startup.mjs --pr <number>` to continue an externally-created PR (one `create-pr` did not just self-assign), claim ownership by adding `--claim` to that startup call (`loop startup --pr <number> --claim`; it assigns the viewer only when the PR is unassigned, and only on the user's explicit start or continue request for this exact PR). The resolver's single-contributor ownership gate fails closed on a foreign or unclaimed assignee, or a linked issue assigned to another human — see [Public dev-loop maintainer contract](../docs/public-dev-loop-maintainer-contract.md#single-contributor-ownership-gate-resolve-dev-loop-startup).

Inspect: PR body/title (must satisfy [PR description contract](../docs/copilot-loop-operations.md)), closing reference (operator-controlled; subagents must NOT modify), author, review summaries, unresolved comments, latest commits, CI results.

While a PR that Copilot opened is assigned to Copilot, startup gives no `draftStart` and no `readyStart`, so the follow-up stops. When the coding agent has finished, the operator lets the session remove the assignment with `node <dev-loops-package-root>/scripts/github/edit-pr.mjs --repo <owner/name> --pr <number> --remove-assignee copilot-swe-agent`. Then `loop startup --pr <number> --claim` gives `draftStart` for a draft and `readyStart` for a ready PR.

<!-- rule: COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY -->
`COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY`: Copilot review requests MUST go through `request-copilot-review.mjs` (see [Operational cookbook](#operational-cookbook)); the agent MUST NOT request Copilot by posting literal `/copilot` or `/copilot re-review` PR comments, and MUST NOT rely solely on `gh pr view --json reviewRequests` to confirm a request. After draft→ready or fix push, explicitly decide whether another pass is desired; if yes, ensure green/credibly green posture first. The helper requirement covers Copilot only: a human reviewer is requested through `gate offer-human-handoff --request-review <login>`, which the orchestrator runs after operator confirmation, and a raw `requested_reviewers` write stays denied for every login.

<!-- rule: COPILOT-FOLLOWUP-REQUEST-BRANCHING -->
`COPILOT-FOLLOWUP-REQUEST-BRANCHING`: The agent MUST branch on the `request-copilot-review.mjs` machine-readable result exactly as follows, and MUST NOT treat an attempted request as equivalent to a confirmed request:
- `requested`: if another Copilot pass is actually desired, immediately re-baseline with `detect-copilot-loop-state.mjs` and follow its `nextAction` (enter persistent wait only through `node <dev-loops-package-root>/cli/index.mjs loop watch-cycle` or `gh run watch`)
- `already-requested`: apply the same detector-first rebasing and wait branching as `requested`
- `suppressed_same_head_clean`: no request was placed. Refresh canonical handoff state and apply the clean-terminal interpretation below. The suppression holds only while the current-head CI is green. When that CI is not green, a run without a flag can still request a review. No flag requests a review on an unchanged head
- `no_changes_since_last_review`: the PR head has not changed since the last Copilot review, so no request was placed. This status alone does not prove clean completion; refresh canonical handoff state and apply the interpretation below. No flag re-requests Copilot on an unchanged head
- `suppressed_post_convergence`: the converged-once carry under `COPILOT-STATE-CARRIED-CONVERGENCE` and `COPILOT-STATE-CONVERGED-BELOW-CAP` ([Copilot Loop State Graph](../docs/copilot-loop-state-graph.md)), including at the cap and under `--force-rerequest-review`: the latest Copilot review converged on an earlier head, so no fresh round was opened, whatever the delta. An operator suppression marker also returns this status. Do NOT enter a Copilot wait seam on suppression; refresh canonical handoff state and apply the interpretation below rather than assuming pre-approval permission. An unresolved thread or an outstanding request re-opens the round as normal
- `suppressed_internal_only`: every changed file matches `internalPathPatterns`, so no request was placed. Do NOT enter a Copilot wait seam; refresh gate coordination, which routes to `pre_approval_gate` without Copilot
- `unavailable`: report the limitation and stop
- `copilot_unavailable`: 2 requests on this head were accepted but never observable. Do NOT enter a Copilot wait seam; refresh gate coordination, which routes to `pre_approval_gate` without Copilot
- `blocked_by_copilot_comment`: no request was placed. Delete the violating `violationCommentIds` (or confirm they only quote the rule inside a code span/fenced block, which does not arm the guard) and re-run; do NOT treat this as a placed request and do NOT enter a wait seam
- `round_cap_reached`: the maximum Copilot review rounds has been reached; no further re-requests will be made. Do not enter a wait seam; proceed to `pre_approval_gate` via `round_cap_clean_fallback`. Refresh `loop gate-coordination` first and follow its `nextAction`, which applies `GATE-EXEC-ROUND-CAP-THREAD-ROUTE` when threads or CI are not clean; run `pre_approval_gate` only when it permits
- `fixerDispositionWarning` on any status except `suppressed_draft` and `blocked_by_copilot_comment` (they return before the disposition read): the fixer disposition is incomplete. It is advisory (ADR 0155) and blocks nothing; run `verify-fixer-disposition.mjs` if you want it complete.
- non-zero / unexpected failure: stop and report error

Branch on `status`, never on `ok`/exit-code truthiness alone: `ok: true` means the helper ran without error, not that a review was placed. Under `--silent`, the exit code is 0 only for `requested`; every other status (including `blocked_by_copilot_comment`) exits non-zero.

For suppression or `no_changes_since_last_review`, refresh with `node <dev-loops-package-root>/cli/index.mjs loop handoff --repo <owner/name> --pr <number> --watch-status changed` (readback only; never requests another review), then follow [Interpreting Copilot completion versus PR lifecycle completion](../docs/copilot-loop-state-graph.md#interpreting-copilot-completion-versus-pr-lifecycle-completion). Clean sub-loop completion is not a reason to request another round.

### Re-attachment guard (check for existing loop state first)

Before intake normalization or asking for PR direction, read the canonical re-attachment
artifact `tmp/copilot-loop/<owner>/<repo>/pr-<n>/outer-loop-state.json` without mutating it.
Never run `outer-loop.mjs` for this guard: it rewrites `timestamp` and may increment `waitCycles`.
Apply this guard on every same-PR resume<!-- pi-only -->, including between Pi async runs<!-- /pi-only -->:

| `outerAction` | Action |
| --- | --- |
| `continue_wait` | Resume from the checkpoint. Under Claude Code, the dev-loop coordinator runs the next watch cycle. |
| `reenter_copilot_loop` | Run `copilot-pr-handoff.mjs` and follow its next step. |
| `reenter_reviewer_loop` | Enter the reviewer-loop path. |
| `stop` | Report `reason` and ask for direction. |
| `done` or no checkpoint | Continue normal step sequencing. |

<!-- pi-only -->
For `continue_wait` under Pi, the subagent exits; the main session re-dispatches a fresh
`dev-loop` async subagent to resume from the checkpoint.
<!-- /pi-only -->

## Step 6: Async watch behavior

Start every wait seam with a detector refresh: `detect-copilot-loop-state.mjs --repo <owner/name> --pr <number>`.

<!-- rule: COPILOT-FOLLOWUP-WAIT-TOOLS -->
`COPILOT-FOLLOWUP-WAIT-TOOLS`: The agent MUST wait only through allowed deterministic tools: `detect-copilot-loop-state.mjs` (one-shot), `scripts/github/probe-copilot-review.mjs --repo <owner/name> --pr <number> --timeout <seconds>` (the bounded FOREGROUND Copilot-review probe; `--timeout 0` = a single immediate check), `node <dev-loops-package-root>/cli/index.mjs loop watch-cycle` (persistent), `copilot-pr-handoff.mjs --watch-status` (refresh after timeout/idle), `node <dev-loops-package-root>/cli/index.mjs loop watch-ci --repo <owner/name> --pr <number> --timeout 540` (one call waits at most about 170 s per `GATE-EXEC-BOUNDED-WAIT-CAP`; on `outcome: "pending"` run the returned `reissue` command unchanged; provider-agnostic CI: CircleCI / Actions / external commit-status; this CLI verb routes to `scripts/github/probe-ci-status.mjs`, which is equally sanctioned invoked directly with an explicit `--timeout`), `scripts/github/wait-pr-checks.mjs --repo <owner/name> --pr <number> --timeout <seconds>` (same provider-agnostic CI wait, with a direct 0/1/2 process-exit-code contract for shell/scripted callers instead of a JSON `status` field; `--timeout 0` = a single immediate check), `gh run watch <run-id> --repo <owner/name>` (Actions-only fallback when the run id is known), `node <dev-loops-package-root>/cli/index.mjs loop wait-until --timeout <seconds> -- <probe command>` (the bounded FOREGROUND wait for a local, non-GitHub condition such as a file (probe: `scripts/loop/path-exists.mjs --path <file>`): the probe must be a `dev-loops-run --repo-root <checkout> <script>` call and any other program is refused before it runs; it runs the probe without a shell every 2 s until the probe exits 0, one call waits at most about 170 s, and on `outcome: "pending"` you run the returned `reissue` command unchanged; PR, CI and Copilot waits keep their capped probes above), or the harness exit notification for a background command (a command started through the harness background-command mechanism, which notifies the agent when it exits); otherwise exit and resume later from a fresh detector call. Each bounded wait in this list (`probe-copilot-review.mjs`, `wait-pr-checks.mjs`, `loop watch-ci` and `probe-ci-status.mjs`) blocks at most about 170 s per call per `GATE-EXEC-BOUNDED-WAIT-CAP`; on `outcome: "pending"` run the returned `reissue` command unchanged, never the original command. Under the Claude Code harness each Copilot and CI probe wait (`probe-copilot-review.mjs`, `wait-pr-checks.mjs`, `loop watch-ci`, `probe-ci-status.mjs`) MUST run in the FOREGROUND (a bounded inline probe with an explicit `--timeout <seconds>`; `0` = a single immediate check); the one sanctioned non-foreground wait is a command started through the harness background-command mechanism and awaited through its exit notification; any `while`/`until`/`for`/`repeat`/`select`/`foreach` loop whose body contains `sleep` (whatever its condition; the check is whole-command, so a loop head plus a `sleep` head anywhere in one command is denied, and such calls must be split), except the bounded local loop `for i in {1..<n>}; do test -s <file> && break; sleep <s>; done` (one brace range of integers, positive integer sleeps, rounds times the sum of all `sleep` arguments at most 170 s, only `for`/`break`/`sleep`/`test`/`[`/`grep`/`pgrep`/`jq`/`echo` commands, and no `$`, backtick, parenthesis, assignment, bare `&` or redirection other than `>/dev/null`, `2>/dev/null`, `2>&1`; the bound covers sleep time only; ADR 4174 lists every refused form), or bare-`&` backgrounding of a probe/wait script is forbidden and mechanically denied — actor-independently and fail-closed, not bypassable by a wrapper (`timeout`/`nohup`/`sh -c`/a node loader flag) — by the PreToolUse Bash-gate (`commandContainsDetachedWaitTool` / `decideBashGate`) for the coordinator and every subagent — Claude Code never joins a bare-`&` shell-backgrounded wait (no async wake for it), so it orphans past the stop. This is prevention-only; a `SubagentStop` background-shell reaper safety-net for whatever slips past prevention is tracked as follow-up #2296. Under `PURPOSE-DETERMINISTIC-FIT` the sleep-loop deny has this ceiling: it matches a loop keyword head and a literal `sleep` head, after path prefixes and wrappers are stripped, in the command or in a payload that it reads as shell (an `sh -c` style payload after wrappers, `eval`, an executed heredoc, a here-string or piped text that feeds a shell, a `{ ... }` function body, a process substitution, a `$(...)` substitution or a backtick substitution). It also reads the text after an unquoted `)` as a command. ADR 4267 lists further accepted residuals for zsh short loops. Accepted residuals outside the ceiling are a payload that `find -exec` runs, a loop without a loop keyword (a recursive function, or `xargs` or `find` that runs a sleeping command once per input), a `sleep` name built at run time (a substitution, a variable or a glob such as `/bin/sl?ep`) and a loop that waits through another command such as `ping -c`; this rule still forbids each of them as a wait, and a bypass outside the ceiling is no hook-review finding.

<!-- rule: COPILOT-FOLLOWUP-REREQUEST-AFTER-PUSH -->
`COPILOT-FOLLOWUP-REREQUEST-AFTER-PUSH`:
After ANY push that advances the head of a PR Copilot has already reviewed — a gate fix, a
Copilot-thread fix, a rebase, a docs touch-up — the agent MUST run
`request-copilot-review.mjs` for the new head and branch on its machine-readable result
(`COPILOT-FOLLOWUP-REQUEST-BRANCHING`) BEFORE entering any watch. Copilot does not re-review
a new head on its own. The green-posture precondition
(`COPILOT-FOLLOWUP-REREQUEST-GREEN-GATE`) and the round cap
(`COPILOT-FOLLOWUP-ROUND-CAP`) still decide WHETHER the request is made. Never enter a
watch on a blocked request or suppression. Refresh canonical handoff state and apply
`COPILOT-FOLLOWUP-REQUEST-BRANCHING`'s shared clean-terminal interpretation: genuine
blocked/refusal outcomes stop and report; a proven clean terminal open-PR outcome
ends only the Copilot sub-loop and consults fresh same-head gate coordination.

Practical rules: do not poll manually. `waiting_for_copilot_review` → `run-watch-cycle.mjs` or report-and-resume. `waiting_for_ci` with pending/none CI → `node <dev-loops-package-root>/cli/index.mjs loop watch-ci` or report-and-resume; `node <dev-loops-package-root>/cli/index.mjs loop watch-cycle` also auto-routes a `waiting_for_ci` boundary to this CI watcher. Before considering the bounded CI exception, read [Zero-suite local-validation exception](../docs/copilot-ci-status-contract.md#zero-suite-local-validation-exception); never self-certify `none` as green. `ciStatus=failure` → stop/fix, never wait.

Preferred approach:
- route decisions through `copilot-pr-handoff.mjs` output; enter watcher only on `action: "watch"` with `watchEntryConfirmed=true`; prefer `node <dev-loops-package-root>/cli/index.mjs loop watch-cycle` for deterministic handoff → watch
- `changed` → refresh startup, build and validate the new envelope, and load its
  `requiredReads` before entering the selected follow-up (Step 7 when fixing);
  do not stop after one watch cycle
- `timeout`/`idle` → re-run `copilot-pr-handoff.mjs --watch-status <status>` once to refresh state; if still `waiting_for_copilot_review` after 30-minute watch budget exhausted, hard stop with `watch timeout — PR #<number> needs manual attention`
- `no_review_pending`: `probe-copilot-review.mjs` returns this at once (zero poll delay) when, on its first poll, no Copilot request is outstanding and no review is PENDING — no review can arrive. Do not re-enter a wait seam; refresh canonical handoff state with `node <dev-loops-package-root>/cli/index.mjs loop handoff --repo <owner/name> --pr <number> --watch-status changed`, then follow gate coordination's `nextAction`
- zero-timeout `idle` probes are for explicit one-shot status/reattach checks only; they are not the normal async wait mechanism
- after a successful fix / reply-resolve / re-request cycle, returning to `waiting_for_copilot_review` is a persistence boundary: resume the watcher instead of reporting completion
<!-- pi-only -->
- if a child async run exits and the refreshed state remains non-terminal (for example `waiting_for_copilot_review`) before merge and without a hard stop, treat that as early exit and the main session re-dispatches the same-PR follow-up path when feasible (the subagent exits on external wait)
<!-- /pi-only -->
- dispatch fix findings to the `fixer` agent; do not run inline fix passes in-watcher
  - <!-- rule: EXTERNAL-REVIEW-JUDGE-BEFORE-FIX --> `EXTERNAL-REVIEW-JUDGE-BEFORE-FIX`: before a `--threads-file` fixer emission, unresolved threads whose root carries no finding marker (human, Copilot inline and bot threads) MUST go through the judge, in one dispatch per pickup. The steps:
    1. Capture with `capture-review-threads.mjs --repo <owner/name> --pr <n> --unresolved --bodies --output <capture>`. Write the PR diff, the content file, with `git diff --output=<diff> origin/<base>...<headRefOid>`. Then run `scripts/loop/spec-context.mjs --repo <owner/name> --issue <linked_issue_number> --content-file <diff> --head-sha <headRefOid> --spec-out <spec> --identity-out <identity>` (`--pr <n>` replaces `--issue` when the PR body is the spec).
    2. Run `scripts/loop/emit-judge-work-order.mjs --repo <owner/name> --pr <n> --head-sha <headRefOid> --harness <claude|pi|codex> --threads-file <capture> --spec-file <spec> --identity-file <identity> [--operator-focus-file <path>]` from the PR worktree checked out at `<headRefOid>` (`dev-loops-run --repo-root <PR worktree>`), because the judge reads the code there. On `judgeSkipped`, skip steps 3 and 4 and emit the fixer with the original capture. Otherwise dispatch the `judge` with the printed `dispatchPrompt`, and join it per `GATE-EXEC-HARNESS-JOIN` in [Gate coordinator fan-out contract](../docs/gate-coordinator-fanout-contract.md) before step 3; the Claude Code command is `node <dev-loops-package-root>/cli/index.mjs gate wait-for-units --judge-plan <planPath>`.
    3. Run `scripts/loop/apply-thread-judge.mjs --plan <planPath> --head-sha <headRefOid> --out <judged capture>`, with `--at-round-cap` at the Copilot round cap.
    4. Read each `commentId` from `list-review-threads.mjs --repo <owner/name> --pr <n> --unresolved-only`. Before the replies, take a fresh `capture-review-threads.mjs --repo <owner/name> --pr <n> --unresolved --bodies --output <fresh capture>`. When a `declined` thread holds a comment there that the step 1 capture lacks, other than its decline `body` (the same text with or without the `<!-- dev-loops:declined -->` first line), post no reply and leave it open for the next pickup. For each other `declined` thread that is still listed, write its `body` to a file and run `reply-resolve-review-thread.mjs --repo <owner/name> --pr <n> --comment-id <commentId> --thread-id <threadId> --body-file <path> --disposition <deferred|rejected>` once.
    5. Emit the fixer with `--threads-file <judged capture>` and the same `--operator-focus-file`. Emit no fixer when `threadCount` is 0, unless the focus file has a `round` note: the note is then the one act item.

    After a crash, rerun steps 3 and 4 on the same plan: the output is the same, a resolved thread leaves the listing, and no new judge dispatch is needed. An operator per-thread disposition is a focus item whose `fingerprint` is the thread id and whose `decision` is `act`, `defer` or `reject:<reason>`; a round note binds no thread.
  - emit the work order with `scripts/loop/emit-fixer-work-order.mjs --repo <owner/name> --pr <number> --head-sha <headRefOid> --harness <claude|pi|codex> --phase full --threads-file <capture>` (the judged capture of `EXTERNAL-REVIEW-JUDGE-BEFORE-FIX` step 3, or the step 1 capture when step 2 printed `judgeSkipped`) and dispatch the printed `dispatchPayload` unchanged, on initial, resumed and replacement dispatches alike (ADR 0106). On Claude Code join the fixer with `node <dev-loops-package-root>/cli/index.mjs gate wait-for-units --artifact <hand-back path> --after <emitted planPath> [--timeout <seconds>]` on the work order's `joinRef` (`COORDINATOR-SINGLE-CHILD-JOIN`). The fix pass pushes in the full phase (ADR 0337): the fixer commits, pushes, waits for CI and writes a one-line handoff, and the next gate round at the pushed head judges the fix, except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END`. The fixer replies and resolves nothing: it lists each declined thread as `{ id, reason }` in the handoff `declined` array. After the fixer joins, the coordinator reads each thread's `commentId` from `list-review-threads.mjs --repo <owner/name> --pr <n> --unresolved-only` and runs `reply-resolve-review-thread.mjs --repo <owner/name> --pr <n> --comment-id <commentId> --thread-id <threadId> --body-file <path> --disposition <rejected|fixed>` once per thread: each declined thread with `rejected` and the reason, and, when the head moved, each other Copilot or human thread of the captured read with `fixed` and the pushed head SHA in the body (a gate-authored thread, whose root carries a finding marker, gets no `fixed` reply and closes through the fixed-act close). That helper always resolves the thread. On an act-list source the coordinator finds a declined item's gate thread by the fingerprint in its finding marker, which starts the thread `body` in that list output, and replies `rejected` with the reason (a merged gate thread gets the `rejected` reply only when every member fingerprint is declined; an act item with `clusterFingerprints` is declined once per listed fingerprint), so an all-declined pass at an unchanged head still lets the gate close: the detector and the clean post both count a declined act item as closed, with no operator focus file. A fixed gate act thread gets no coordinator reply: the next gate round's fixed-act close closes it, except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END`. A gate-authored thread otherwise closes through the verdict path (`close-gate-findings.mjs`). Add the optional `--operator-focus-file <path>` when the operator supplied a round note; new threads, a new head or a new phase require a new emission. A gate act list is emitted per [gate contract Phase 4](../docs/gate-fixer-contract.md#phase-4--fix) instead (`--phase full`, with `--gate`)
  - Human review bodies (feedback in the body of a PR review, with or without inline threads):
    1. At each pickup of the PR, before following the gate-coordination `nextAction`, read the reviews and comments with `scripts/github/view-pr.mjs --repo <owner/name> --pr <number> --json reviews,comments | jq '{reviews: [.pr.reviews[] | select(.authorAssociation | IN("OWNER", "MEMBER", "COLLABORATOR"))], markers: [.pr.comments[] | {login: .author.login, authorAssociation, marker: (.body | scan("dev-loops:review-body-disposition review=[A-Za-z0-9_=+/-]+ fix=[0-9a-fA-F]{40}"))}]}'`.
    2. A review needs a fixer order when its author is a human, its state is `CHANGES_REQUESTED` or `COMMENTED`, and its body asks for a change. Skip a gate verdict (its body carries the `dev-loops:gate-findings-review` marker) and a review that a `dev-loops:review-body-disposition` comment already names (count only a comment by a trusted author, `GATE-REVIEW-COMMENT-TRUST`). Also skip a review when the same author has a later review with state `APPROVED`. The emitter keeps the trust and commit checks.
    3. Emit one order per review with `scripts/loop/emit-fixer-work-order.mjs --repo <owner/name> --pr <number> --head-sha <headRefOid> --harness <claude|pi|codex> --phase full --review-id <review node id>`. Emit each order only after the previous fixer order of the PR has joined, because an emission supersedes the earlier one. Dispatch and join as in the bullet above.
    4. When the fixer returns a rationale and no commit, do not emit the same review again unless the operator decides to fix it (put that decision in the `round` text of `--operator-focus-file`). Name the review id and the rationale in the next hand-back.
    5. When the join report (`<outputRef>.report`) is complete, name the reviewer login in the next hand-back, unless the reviewer is the PR author. The orchestrator then follows `COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY` for the re-request.
- do not report completion while unresolved Copilot feedback remains
- once a watch/probe settles, do not parse its raw output: re-read via `detect-copilot-loop-state.mjs --repo <owner/name> --pr <number>`, and read the unresolved working set via `capture-review-threads.mjs --repo <owner/name> --pr <number> --unresolved --bodies` (joined bodies; the canonical re-entry read) or `list-review-threads.mjs --repo <owner/name> --pr <number> --unresolved-only` (thread/comment ids for reply-resolve) — inline interpreters are barred by `OPS-NO-INLINE-INTERPRETER` in [Copilot loop operations](../docs/copilot-loop-operations.md)

### Canonical async dispatch wording

Every async dev-loop dispatch task body must include this clause verbatim so fresh-context subagents inherit the gate requirement:

> Before reporting merge-ready or stopping at the human approval checkpoint, you must complete the pre_approval_gate procedure and verify that a visible clean checkpoint verdict comment exists on the PR for the current head SHA. Do not stop or report completion without this evidence.

Key rules:
- helper-owned sleep inside `node <dev-loops-package-root>/cli/index.mjs loop watch-cycle` or `node <dev-loops-package-root>/cli/index.mjs gate probe-copilot` is allowed
- agent-authored shell polling is forbidden: do not use `nohup`, detached shell jobs, `tmux`, `screen`, or ad hoc `for i in $(seq ...)`, `while true`, `until ...; do sleep ...; done`, or `sleep`-retry bash loops (the one exception is the bounded local loop of `COPILOT-FOLLOWUP-WAIT-TOOLS`)
- do not wrap repeated `gh pr view`, `gh pr checks`, `gh api`, or `detect-copilot-loop-state.mjs` calls inside shell polling loops, and do not bypass session-based async notifications with detached shell automation
- if the designated async follow-up skill is not appropriate or available, stop and report rather than improvising a shell watcher
- the async-start contract is enforced in code: `outer-loop.mjs` fails closed without a visible async run id when `workflow.asyncStartMode: required` (relaxed automatically under the Claude Code harness — see #830)

### Async delegation guard rules (#524)

All async PR-followup dispatch MUST follow the public skill's [Guard rules](../dev-loop/SKILL.md#guard-rules).

## Step 7: Pi review/fix follow-up loop

This step covers four responsibilities: the draft gate right before `gh pr ready`, the narrower post-review follow-up loop once unresolved feedback exists, the pre-approval gate before calling the PR merge-ready, and the final approval / merge boundary.

### Follow-up loop when unresolved feedback exists

When unresolved feedback exists, use a narrow follow-up loop:

A gate-authored `medium` review thread still inside its gate's round window
(`GATE-EXEC-THREAD-DISPOSITION` in [Gate fixer rules](../docs/gate-fixer-contract.md#finding-threads-and-disposition))
is unresolved feedback exactly like an external Copilot comment. A gate fix pass posts no reply and resolves no
thread, so it closes through the next gate round's fixed-act close, the evidence-only or PR-body act close, the converged close of `GATE-EXEC-NO-DEAD-END`, or a
judge rerun. A gate-authored `question` thread never blocks (ADR 0345): a judge `act` on it stands as `defer`
and it closes through the deferral close or the fixed-act close.

1. inspect unresolved comments/threads and failing checks
   - the canonical loop re-entry read for the working set (the trusted comment bodies of the currently-unresolved threads, e.g. after a fix push, a resolve pass, or a crash) is `scripts/github/capture-review-threads.mjs --repo <owner/name> --pr <number> --unresolved --bodies` — it emits only unresolved threads as `{ threadId, path, line, isOutdated, bodies }` with the trusted comment bodies already joined (untrusted comment text is dropped; a thread with no trusted comment appears in `skippedUntrusted`, `GATE-REVIEW-COMMENT-TRUST`), so no capture-then-parse step (and no inline interpreter) is ever needed to read them
   - enumerate unresolved threads (with the thread/comment ids the reply-resolve helpers below need) via `scripts/github/list-review-threads.mjs --repo <owner/name> --pr <number> --unresolved-only` rather than a hand-written `gh api graphql` query
3. classify findings by the judge's disposition of the cluster (`GATE-EXEC-THREAD-DISPOSITION` in [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md)); severity and round never decide:
   - judge `act`: a fix target at every severity and round; decline it only on reproduction grounds (`GATE-EXEC-JUDGE-AUTHORITY-SPLIT`)
   - judge `defer`: resolved by the closing sweep as deferred; a high is never deferred, a judge `act` on a question stands as `defer` (ADR 0345) and a nit is never a judge defer on its own; a nit member of a deferred mixed cluster closes with the cluster rationale, with no stamp and no filing
   - judge `reject`: reject-closed by the closing sweep; a medium, low or nit thread closes directly, a question closes without an answer reply, and a rejected high stays open on the round-cap path
   - unjudged or ambiguous: stays open
   - high: blocks gate; fixed unless the judge rejected it
   - question: answer it, promote it to a defect severity when the answer reveals one, or escalate to the author when it is unanswerable. A question never blocks gate-close (ADR 0345).
7. if files changed, push the resolving commit before any thread reply claims the fix is present
8. <!-- rule: COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER --> `COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER`: When a comment or thread is actually addressed, the agent MUST reply on GitHub with a short resolution note that references the resolving commit SHA or commit URL when applicable, using the deterministic helpers below rather than ad hoc thread mutations:
   - each thread's resolving reply states the specific change (file or behavior) that fixed THAT thread, with the resolving commit; a shared body across threads is permitted only when one shared root cause genuinely fixed them all, and the reply must name that shared cause
   - for one thread, must use the deterministic helper `reply-resolve-review-thread.mjs` from the `scripts/` folder of the installed dev-loops package with the required `--disposition fixed|deferred|rejected` (a `fixed` reply must contain the full 40-character SHA of the fixing commit, contained in the PR head)
   - for multiple matching unresolved threads, use `reply-resolve-review-threads.mjs --message-map <path>` (a JSON file mapping threadId to `{ "message": <distinct resolution body>, "disposition": fixed|deferred|rejected }`) instead of ad hoc inline `gh api` / `gh api graphql` mutations; `--message` (with a required `--disposition`) alone is only for the shared-root-cause case above
   - when using the single-thread helper, pair `--comment-id` and `--thread-id` from the same fresh PR thread snapshot rather than mixing ids across review rounds
   - use a body file under `tmp/` rather than inline shell text for the single-thread reply body (via `--message` or stdin); the batch helper takes its per-thread bodies from `--message-map <path>` — a JSON file, never stdin — so there is no separate stdin body file to prefer there
   - when the intent is GitHub linkability, keep commit SHAs and issue/PR refs as plain text (for example 3ee82fcb9d4a1f0c6e5b7a8d2c1f4e9a0b3d5c7e and owner/repo#70) and do not wrap them in backticks
   - keep backticks for actual code/path/CLI literals only
   - to reopen a wrongly or prematurely resolved Copilot or gate thread, the orchestrator or the dev-loop coordinator runs `unresolve-review-thread.mjs --repo <owner/name> --pr <n> --thread-id <id>`; they own the reopen, and any actor except a read-only role may run `unresolve-review-thread.mjs`. The read-only roles are the judge on Claude Code, and the judge, the review role and an unresolved role on Pi. A raw `unresolveReviewThread` mutation stays denied for every caller. It refuses with `thread_not_resolved`, `thread_not_on_pr`, `pr_closed_or_merged` or `thread_author_not_reviewer`. At the Copilot round cap, a coordinator never declines and resolves a high or medium thread (GATE-EXEC-ROUND-CAP-NO-DECLINE-RESOLVE); it leaves the thread unresolved for the thread-route fixer, because `emit-fixer-work-order.mjs --threads-file` accepts only unresolved threads. After a wrong resolve, run the wrapper before emitting the fixer work order.
   - if either helper was newly added or recently changed, smoke-check it against one real thread before assuming the rest of the loop can rely on it
9. <!-- rule: COPILOT-FOLLOWUP-VERIFY-BEFORE-RESOLVE --> `COPILOT-FOLLOWUP-VERIFY-BEFORE-RESOLVE`: before resolving an addressed review thread, run a post-fix verification checkpoint
   - confirm the GitHub reply actually exists on the intended thread/comment, not only in local notes or helper stdout
   - confirm the pushed current-head diff genuinely addresses the reviewer concern on the flagged lines or pattern; if the concern is only partially addressed, leave the thread open and explain what remains
   - refresh the API-backed thread snapshot via `node <dev-loops-package-root>/cli/index.mjs gate capture-threads` and use that refreshed data — including the unresolved thread count — for follow-up decisions rather than prose assumptions
   - if any verification check fails, do **not** resolve the thread; leave it open, add a short explanation when needed, and re-enter the fix/reply loop
10. <!-- rule: COPILOT-FOLLOWUP-RESOLVE-AFTER-REPLY --> `COPILOT-FOLLOWUP-RESOLVE-AFTER-REPLY`: resolve the addressed review thread only after the reply is attached successfully, the verification checkpoint passes, and the concern is genuinely addressed
    - do not stop at a local fix if GitHub-side reply/resolve is authorized
11. after completing reply/resolve for a pass, verify zero unresolved threads remain via `node <dev-loops-package-root>/cli/index.mjs gate capture-threads` before proceeding
    - if the refreshed snapshot reports unresolved threads, re-enter the reply/resolve loop for the missed threads
    - a zero count does not waive `GATE-EXEC-FIXER-DISPOSITION-BOUNDARY` ([Gate fixer rules](../docs/gate-fixer-contract.md#finding-threads-and-disposition)), which is advisory (ADR 0155): run `scripts/github/verify-fixer-disposition.mjs --repo <owner/repo> --pr <n> --head-sha <sha> --fixer-plan <fixer-emit-plan.json>` to complete the fixer's tackled set; an incomplete set warns and blocks no request or gate action
12. <!-- rule: COPILOT-FOLLOWUP-ROUND-CAP --> `COPILOT-FOLLOWUP-ROUND-CAP`: The agent MUST decide whether another Copilot pass is desired, applying the round-cap/signal-gating rules below, only after GitHub-side reply/resolve work is done for the addressed threads and the refreshed thread snapshot proves zero unresolved threads remain
    - resolve the review-round cap from config via `resolveRefinementConfig(config, "maxCopilotRounds")` from `@dev-loops/core/config`; default config ships `maxCopilotRounds: 5`. For a light-dispatched PR, resolve `resolveEffectiveCopilotRoundCap(config, { lightweight: true })` instead — `min(localImplementation.lightMode.maxCopilotRounds ?? 1, maxCopilotRounds)` (default lightweight cap: 1) — see the [Artifact Authority Contract](../docs/artifact-authority-contract.md) lightweight section (issue #1210)
    - for a light-dispatched PR, pass `--lightweight` on every round-cap-consuming helper invocation — `detect-copilot-loop-state.mjs`, `copilot-pr-handoff.mjs`, `detect-pr-gate-coordination-state.mjs`, `request-copilot-review.mjs`, and `upsert-checkpoint-verdict.mjs` — otherwise those tools resolve the full-PR cap and the composed lightweight cap is never enforced
    - **light-dispatched is a gate-dispatch fact, not a startup fact:** a PR is light-dispatched only when `resolveGateDispatchMode` resolves `inline` with the reason `under_threshold` for it (scope under the light-mode threshold, no `gate:full` label). A `full_fanout` result with the reason `adversarial_label` changes only the `draft_gate` execution mode, and the PR stays light-dispatched. An `inline` result with the reason `operator_light_track` (an operator light-track grant lifted the threshold, `GATE-EXEC-PROPORTIONALITY`) changes only the gate execution mode: the PR is NOT light-dispatched, so pass no `--lightweight` flag, resolve the full-PR Copilot round cap, and require designer review evidence as the PR's rules require. A PR started via `--lightweight` (PR-body-as-spec, including issue-less PR-first under `localImplementation.issueless`) whose scope is over the threshold is NOT light-dispatched: do not pass `--lightweight` to the round-cap-consuming helpers for it — it takes the full fan-out and the full-PR round cap
    - **Opt out entirely:** `maxCopilotRounds: 0` disables the external Copilot review gate for the repo — the loop runs `draft_gate → pre_approval_gate` with the local harness only, never requesting or waiting on Copilot. Use this when the repo has no Copilot reviewer configured or prefers local-harness-only review.
    - use the completed Copilot review-round count from `detect-copilot-loop-state.mjs` / `copilot-pr-handoff.mjs` as the current PR's review-round count
    - if completed review rounds have reached the resolved round cap above, do **not** re-request Copilot review within that concluded cycle
    - at the round cap, in `detect-copilot-loop-state.mjs`, `request-copilot-review.mjs` and `merge-pr.mjs`, a body-only Copilot finding (no inline thread) blocks `round_cap_clean_fallback` until a trusted disposition record for the current head clears it (`COPILOT-STATE-BODY-DISPOSITION-RECORD` in [Copilot Loop State Graph](../docs/copilot-loop-state-graph.md)). On a review of the current head the `operator`, `reject=<gate>` and `defer=<gate>` forms clear it (the judge binding for the last two is in `COPILOT-STATE-BODY-DISPOSITION-RECORD`); the actor policy in `COPILOT-STATE-BODY-DISPOSITION-RECORD` names who may post it. After a fix push the finding sits on an earlier head: the fixer posts the `fix` form, naming a fix commit after the reviewed commit, and that clears it. The record clears it whatever the delta. Gate coordination does not need the record: it routes the finding to the judge (`GATE-EXEC-COPILOT-BODY-TO-JUDGE` in [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md))
    - when the round limit is reached **and** the refreshed thread snapshot proves zero unresolved threads **and** current-head CI is green (a real `success`), refresh canonical handoff state and apply the shared clean-terminal interpretation above instead of deadlocking on another Copilot rerequest. Consult fresh same-PR/current-head gate coordination and run `pre_approval_gate` only when permitted; reconcile missing draft evidence first. `crediblyGreen` does NOT qualify here: at the pre-approval/final boundary it fails closed to `BLOCKED_NEEDS_USER_DECISION` (unconfirmed CI, #552), so the fallback waits for CI to settle to a real green
    - when using that fallback AND `copilot-pr-handoff.mjs` reports no carry for the current head (`carriedConvergence` absent and no `suppressedPostConvergence`), add a short round-exhaustion note to the visible `pre_approval_gate` gate evidence so the PR records why no further Copilot rerequest occurred. When the handoff reports a carry (`carriedConvergence` non-null or `suppressedPostConvergence`), the handoff state still reports `round_cap_clean_fallback`, but add no round-exhaustion note: the carry, not round exhaustion, is why no further rerequest occurred. Whether a disposition record is still needed at this head is answered by `carriedConvergence` and `copilotBodyDispositionRequired` from `node <dev-loops-package-root>/cli/index.mjs loop gate-coordination`, which `merge-pr.mjs`'s `copilotDisposition` agrees with (`COPILOT-STATE-CARRIED-CONVERGENCE` in [Copilot Loop State Graph](../docs/copilot-loop-state-graph.md))
    - if the round cap is reached before the PR is thread-clean or before CI is a real green `success`, reply-resolve any remaining intentionally deferred threads with a short `deferred to follow-up` note, then follow `GATE-EXEC-ROUND-CAP-THREAD-ROUTE` (fix and reply-resolve unresolved threads, `wait_for_ci` for `pending` or `none` CI, never re-request Copilot) and re-run gate-coordination. Report that the Copilot round limit was reached only when no thread and no CI remedy remains
    - **Signal-gated re-request suppression:** the `detect-copilot-loop-state.mjs` state machine classifies review-thread comments by signal level (High/Mid/Low). High-signal (bugs, security, contract violations) always re-requests; Low-signal (cosmetic nits) never re-requests. When low-signal detection is enabled and thresholds are met, the machine returns a low-signal-converged terminal state without further re-requests. Apply the shared clean-terminal interpretation above and fresh gate coordination rather than inferring pre-approval permission. See [Copilot Loop Operations](../docs/copilot-loop-operations.md) for full signal-level semantics.
    - if the fixer's targeted validation is still known red, continue remediation instead of re-requesting Copilot
    - after a fix push advances the PR head SHA, re-run `detect-copilot-loop-state.mjs` for the new head and apply the [Copilot CI Status Contract](../docs/copilot-ci-status-contract.md). Previous-head CI is stale; only current-head results unblock CI-dependent steps. if GitHub CI/checks for the updated head are known red for a fixable issue, continue remediation instead of re-requesting Copilot. <!-- rule: COPILOT-FOLLOWUP-REREQUEST-GREEN-GATE --> `COPILOT-FOLLOWUP-REREQUEST-GREEN-GATE`: only once the updated head is green or credibly green, explicitly re-request Copilot review for the new head. Always use `request-copilot-review.mjs` — never `gh api POST repos/.../requested_reviewers` directly.
13. after a confirmed re-requested Copilot pass, refresh PR thread state again before reporting completion; if fresh Copilot threads exist, return to this follow-up loop rather than stopping at `review requested`
14. after a confirmed re-request returns the PR to `waiting_for_copilot_review`, jump back to Step 6 and keep the same session alive; do not exit on `review requested` alone
15. if scope has broadened, stop and ask before continuing

Do not treat `fix applied locally` as the end of the loop when the workflow also requires GitHub-side reviewer follow-up. If comment/reply authorization is withheld, report explicitly that the code may be fixed while the PR conversation state remains unresolved.

### Mandatory gate-comment command contract

<!-- rule: COPILOT-FOLLOWUP-GATE-COMMENT-CANONICAL -->
`COPILOT-FOLLOWUP-GATE-COMMENT-CANONICAL`: For every `draft_gate` or `pre_approval_gate` verdict, agents MUST run `upsert-checkpoint-verdict.mjs`, never `gh pr comment`, `gh api`, or `gh pr review`. The helper owns the single COMMENT review, finding placement, markers and digest (`GATE-COMMENT-SINGLE-SURFACE`).

For fan-out/fan-in, use the structured results returned by the SAME single sanctioned call. Its true, unbudgeted `severityCounts` matter only to a caller that adds `--findings-severity-counts` to the post: `node <dev-loops-package-root>/cli/index.mjs gate consolidate-fanin --repo <owner/name> --pr <n> --findings-dir <dir> --head-sha <headSha> --gate <gate> --out <path> --ledger-out <ledger-path> --emit-plan <emit-plan-path> --jq '.severityCounts'`. Its inputs are the reviewers' current-head `tmp/gate-reviews/<repo-slug>/pr-<N>/<gate>-<headSha>/<angle>.json` artifacts (`GATE-EXEC-ARTIFACT-HEAD-STAMP`). Never hand-author or mutate its output with an inline interpreter, invoke consolidation again to extract another shape, or substitute all-zero severity counts.

```sh
node <dev-loops-package-root>/scripts/github/upsert-checkpoint-verdict.mjs \
  --repo <owner/name> \
  --pr <number> \
  --gate <draft_gate|pre_approval_gate> \
  --head-sha <current_head_sha> \
  --findings-ledger <findings-log-path> \
  --spec-authority <identity-path> \
  [--allowed-refs <governing-issue>, resolved as in step 7] \
  [--operator-focus-file <FOCUS file, when the round has one>]
```

The poster derives the findings summary, the severity counts on a clean round and the next action from the ledger's verdict and findings, and reads the execution mode and an inline reason from the ledger, so `--findings-ledger` alone suffices on every gate. An explicit `--verdict`, `--findings-summary`, `--next-action` or `--execution-mode` keeps its meaning and checks, and a `--verdict` that contradicts the ledger is refused.

Pass `--findings-ledger` on EVERY round: use the durable log path returned by `write-gate-findings-log.mjs` (`tmp/gate-findings/<owner-name>/pr-<N>/<gate>-<headSha>.json`), NOT the flat `consolidate-fanin --ledger-out` file, which lacks the required repo/pr/gate/headSha identity. Without it there is no finding surface or finding threads.

`--findings-json` stays an optional addition on `pre_approval_gate` and with `maxReviewRounds` 0; `GATE-EXEC-ROUND-CAP` refuses it on a `draft_gate` while `gates.draft.maxReviewRounds` is above 0. `--findings-json` accepts per-angle results (`[{angle, verdict?, findings:[{severity, summary, file?, line?, disposition?}]}]`) or flat findings (`[{severity, summary, angle?, ...}]`, grouped by angle); unrecognized non-empty input fails closed. Use the sanctioned fan-in `--out`. If a withheld round removed or never wrote it, DO NOT substitute the unbudgeted `--ledger-out` file: that can exceed the render budget. Omit `--findings-json` and pass the durable `--findings-ledger <findings-log-path>`. [Phase 3 — Consolidation](../docs/gate-coordinator-contract.md#phase-3--consolidation-fan-in-synthesis-and-disposition-ledger) owns provenance-based mandatory-angle proof and refusal when neither proof artifact is supplied.

An inline round posts with the same command. `write-gate-findings-log.mjs --inline-reason "<why>"` records a non-empty reason in the inline ledger, and the poster reads it from `--findings-ledger`. An explicit `--inline-reason` on the post wins over the ledger value. An inline post emits a warning. A ledger with no reason, or a blank one, is refused until you rewrite it with `--inline-reason` or pass `--inline-reason`. `detect-checkpoint-evidence.mjs` exposes the recorded mode; `gates.requireFanoutEvidence` governs its admissibility.

`upsert-checkpoint-verdict.mjs` refuses `--force --force-reason`. Ignoring a current-head CI failure needs separate operator authorization, and no flag grants it. When the post is refused because current-head CI is red, follow the `ci_red` route of `COORDINATOR-ROUND-BOUNDARY-HANDBACK` in [Main-Agent Contract](../docs/main-agent-contract.md).

A `pre_approval_gate` verdict needs no size input: the poster derives the size budget, and `GATE-COMMENT-SIZE-BUDGET-FIELDS` in [Gate review comment contract](../docs/gate-review-comment-contract.md) owns the derive, the `--size-budget-json` refusal and the two recoveries (ADR 3969). Draft/review do not derive; their absent size evidence has no size-budget merge-gate effect because that gate reads only pre-approval evidence.

### Gate fan-out/fan-in procedure (agent-orchestrated)

A dedicated `gate-coordinator` agent (`GATE-EXEC-GATE-COORDINATOR`) drives the fan-out of each gate round in a fresh child: the context, carry-forward, fan-out, fan-in, judge and durable-log steps come from its pulled template and the [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md). This section keeps the verdict and triage steps 6 and 7.

6. **Verdict (Phase 4):** post through the [Gate comment command](#mandatory-gate-comment-command-contract) with the same durable log as `--findings-ledger <findings-log-path>` plus `--spec-authority` (plus `[--allowed-refs <governing-issue>]`, resolved as in step 7, so the in-process close matches the recovery command; and `--operator-focus-file <FOCUS file>` on a `draft_gate` or `pre_approval_gate` post when the round has one), exactly as that command states (`GATE-EXEC-FINDING-THREADS`). Only when `gates.postFindingsComments` is enabled, the coordinator also runs `node <dev-loops-package-root>/scripts/github/post-gate-findings.mjs --repo <owner/name> --pr <number> --gate <gate> --head-sha <current_head_sha> --findings-file <findings-log-path>` before any fix work starts. Pass no `--findings-json` for a capped `draft_gate`. Otherwise `--findings-json <path>` is an optional addition on `pre_approval_gate`: add fan-in's same-round `--out` only if it exists (a withheld round deletes it), and `--findings-ledger` alone suffices. Follow the command contract's accepted shapes and coverage-proof requirements. Do NOT run `close-gate-findings.mjs` until after step 7's fixer triage (#1585) (a clean post runs the close itself).
7. **Retry / fixer triage (Phase 5):** on EVERY round, including a clean verdict, apply the owner's Phase 4 and `GATE-EXEC-THREAD-DISPOSITION` to all findings. The judge controls relevance; fixer work receives only the `act` list and retains reproduction-based rejection. Within that list, triage high/medium/low defects; a gate fix pass posts no answer reply on a question thread, which stays open until a judge rerun or an exit named in `GATE-EXEC-THREAD-DISPOSITION` closes it; body-filed findings retain the owner's non-locatable disposition rules. Defects may be fixed cheaply in the same commit when already touching that code. A low the judge disposed `act` is a fix target declinable only on reproduction grounds (`GATE-EXEC-JUDGE-AUTHORITY-SPLIT`), never re-deferred on its severity label, except `GATE-EXEC-LOW-ROUND-FLOOR`. Only a judge `defer` defers a finding, whatever its severity or round, except `GATE-EXEC-LOW-ROUND-FLOOR`; the medium fix window is an input to the judge. A judge `act` overrides the medium fix window: an act item blocks `clean` until a fix commit is re-gated (ADR 0089), except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END`. Nits require no severity-axis fixer cycle; a judge `act` on a nit is the exception and reaches the fixer through the severity-blind act filter, except `GATE-EXEC-LOW-ROUND-FLOOR`. A gate fix pass commits and pushes only; after the join the coordinator posts the `rejected` replies for the handoff `declined` array (Phase 4), and the next gate round's fixed-act close resolves a gate-authored act thread (`GATE-EXEC-THREAD-DISPOSITION`), except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END`.

   A clean `draft_gate` or `pre_approval_gate` post with `--findings-ledger` runs the close itself and returns it as `gateClose` (or `closeError`), so the coordinator runs the command below only after a `findings_present` round's triage, or to recover a `closeError` or a `gateClose` that carries `dispositionFailures`; an entry that names its own recovery follows that recovery. After triage of a `findings_present` round, run
   `node <dev-loops-package-root>/scripts/github/close-gate-findings.mjs --ledger <findings-log-path> --allowed-refs <governing-issue> [--operator-focus-file <FOCUS file, when the round has one>]`
   against the same ledger. Resolve `<governing-issue>` deterministically from the PR's `closingIssuesReferences` / `Closes #N` as read from `view-pr.mjs`; pass all closing issue numbers as CSV for an umbrella PR, never a hardcoded literal. Omit the flag only when the PR closes no issue. This permits bare references to governing issues only; unrelated issue references remain fail-closed.

   The sweep only dispositions threads; it posts no verdict and closes a fixed act thread only through the fixed-act close or the converged close. It resolves only the threads the judge disposed `defer`, leaving act and unjudged threads unresolved — except a gate-authored thread the fixed-act close resolves (`fixedActClosed`), a thread whose markers are all judge `act` with `remedyKind: evidence_only`, which it closes with an evidence-only reply (`evidenceOnlyClosed`), a thread whose markers are all judge `act` with `remedyKind: pr_body`, which it closes with a body-change reply once the live PR body differs, checkbox state ignored, from the one recorded at the verdict head (`prBodyActClosed`), a gate-authored thread of an accepted low code finding that the converged close resolves after the low-only post of `GATE-EXEC-NO-DEAD-END` (`convergedActClosed`), and a `question` thread the judge disposed `reject`, answered or not, which ADR 0088 has the sweep reject-close, citing the judge's rejection rationale; a question the judge deferred closes through the deferral close, and an unanswered question the judge neither deferred nor rejected stays unresolved. It also reject-closes a judge-rejected medium, low or nit defect thread per `GATE-EXEC-THREAD-DISPOSITION` (ADR 0144); a judge-rejected high stays unresolved. A judge-deferred thread always gets the `disposition=deferred` stamp and a filing entry, except a nit member of a judge-deferred mixed cluster, which closes with the cluster rationale in a `Closed at gate close` reply with no stamp and no filing; the ADR 0088 question reject-close never files and never stamps `deferred`. Its reported `unresolvedGateThreadCount` must be zero for downstream gate-close assertions.

   Then re-enter the chain at Phase 1 for the fixed head, except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END` — [Phase 1.2](../docs/gate-review-sub-loop-contract.md#angle-carry-forward-fail-closed) decides what re-runs; only clean angles carry. Context-builder and fan-in always re-run. Each gate round runs in a fresh gate-coordinator child and each fix pass in a fresh fixer child; the coordinator continues at routine boundaries and hands back at a stop under `COORDINATOR-ROUND-BOUNDARY-HANDBACK`. Repeat until the consolidated verdict is `clean` for the current head SHA AND 0 unresolved gate-authored threads remain (`GATE-EXEC-REGATE-MANDATORY`, `GATE-EXEC-THREAD-DISPOSITION`).

   A low/nit act list goes to the fixer and then to the next full round, except that a low-only `draft_gate` round with a delivered fix takes the converged post of `GATE-EXEC-NO-DEAD-END`; after the cap round, rounds N+1 and N+2 are scoped rounds (full rounds when every closed round of the gate ran at the current head) whose act list goes to the fixer with no operator question, and a clean scoped verdict is the draft exit (`GATE-EXEC-CAP-BRAKES`). Past round N a `high` from `threat-model` or a security angle stops for the operator, and a round past N+2 is refused. An operator focus file that decides each open act fingerprint of the latest closed round allows one more scoped round once; the round after it is refused again, and the operator raises `gates.<draft|preApproval>.maxReviewRounds` or retires the PR route. On a machine that holds the hook key the operator also grants any one round past the ceiling: the orchestrator asks the grant question that the refusal prints filled in (`Grant <draft_gate|pre_approval_gate> round <r> for <owner/name> PR #<n> at head <40-hex>?`, options `Yes` and `No`), and an exact `Yes` runs that one round in full (ADR 4213). A `growth_past_forecast` stop exits by a raise of the forecast line of the linked issue; `GATE-EXEC-CAP-BRAKES` states who raises it, the orchestrator or the operator. An act list of only PR-body items takes the body-only converged post of `GATE-EXEC-NO-DEAD-END` instead.

### Draft gate contract (before marking PR ready for review)

The canonical checkpoint verdict comment contract is [Gate Review Comment Contract](../docs/gate-review-comment-contract.md).

- **Gate name:** Draft gate
- **Trigger / boundary:** right before running `gh pr ready` (draft → ready for review)
- **Skip rule:** before entering the draft gate, run `detect-pr-gate-coordination-state.mjs` and check `draftGateAlreadySatisfied`. If `true`, skip the draft gate entirely — the draft→ready transition was already recorded. `draft_gate` is a one-time gate; do not re-post on new heads once clean draft-gate evidence exists for the transition record. (While the PR is still draft, advancing the head SHA does require a new draft-gate comment for the new head, except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END`.) This skip rule applies only to the draft boundary.
- **Execution directive:** run the [Gate fan-out/fan-in procedure](#gate-fan-outfan-in-procedure-agent-orchestrated) (the agent-orchestrated chain defined in [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md)) with the draft gate inspection angles resolved from config.
- **Review angles:** the round's angle set is the `resolvedAngles` of the gate-context bundle; `scripts/github/write-gate-context.mjs` selects it. Default config enables all configured draft gate angle families; consumer repos may opt out individual angles by setting `enabled: false` on that angle's entry. Do **not** apply angles from the other gate; each gate owns its own angle list from config.
- **CI prerequisite:** resolve the draft gate config first (`resolveGateConfig(config, "draft")`). When `requireCi=true` (default), wait for green current-head CI before entering `draft_gate`. When `requireCi=false`, the draft gate may proceed without green CI. This draft-only override does **not** relax `pre_approval_gate` — that gate has its own separate `gates.preApproval.requireCi` knob (default `true`), which when set `false` opts the pre-approval boundary out of the CI precondition independently.
- **Pass criteria:** all configured draft gate angles pass; every judge act item is addressed (on a round with an unjudged finding, every finding at a `blockCleanOnFindingSeverities` severity too); validation passes; no unrelated files are included.
- **Next step after passing:** mark the PR ready for review via `scripts/github/ready-for-review.mjs` — never a raw `gh pr ready` call or the GitHub UI's "Ready for review" button, both of which bypass its gate-authored-thread guard (`RAW-GH-PR-READY-BYPASS` in [Anti-patterns](../docs/anti-patterns.md)).
- **Board status sync:** `loop startup` makes the In-Progress board move best-effort when a lane starts, and `ready-for-review.mjs` makes no board call; run no separate `sync-item-status` step.
- **Non-substitution rule:** a clean `draft_gate` comment only authorizes the draft → ready-for-review transition for that head SHA; cross-gate non-substitution is owned by `GATE-COMMENT-NON-SUBSTITUTION` in [Gate Review Comment Contract](../docs/gate-review-comment-contract.md).
- **Required PR comment:** post a visible checkpoint verdict comment using the mandatory [Gate comment command](#mandatory-gate-comment-command-contract). Comment field content and validation-reporting format are owned by `GATE-COMMENT-VALIDATION-REPORTING`; the draft-boundary comment requirement is owned by `GATE-COMMENT-DRAFT-REQUIREMENTS`; posting-failure fail-closed behavior is owned by `GATE-COMMENT-FAIL-CLOSED` — all in [Gate Review Comment Contract](../docs/gate-review-comment-contract.md).

### Pre-approval gate contract

The canonical checkpoint verdict comment contract is [Gate Review Comment Contract](../docs/gate-review-comment-contract.md).

- **Gate name:** Pre-approval gate
- **Trigger / boundary:** right before calling a PR/branch review-complete, approval-ready, merge-ready, or ready for final handoff
- **Execution directive:** run the [Gate fan-out/fan-in procedure](#gate-fan-outfan-in-procedure-agent-orchestrated) (the agent-orchestrated chain defined in [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md)) with the pre-approval gate inspection angles resolved from config. The `acceptance-criteria` angle is mandatory for this gate (see `.devloops` `gates.preApproval.angles` — the `acceptance-criteria` entry sets `mandatory: true`) and always survives dynamic resolution. Retry rule: in subsequent cycles, [Phase 1.2](../docs/gate-review-sub-loop-contract.md#angle-carry-forward-fail-closed) decides what re-runs.
- **Review angles:** the round's angle set is the `resolvedAngles` of the gate-context bundle; `scripts/github/write-gate-context.mjs` selects it. Default config enables all configured pre-approval gate angle families; consumer repos may opt out individual angles by setting `enabled: false` on that angle's entry.
- **Persona mapping:** the fan-out emitter resolves each assigned angle's persona and focus prompt and stores them as the keyed `angle:<name>` section of the review role template the unit's work order pins (ADR 0086, ADR 2482) — that pinned section is the fan-out reviewer's role source. A reviewer running standalone (outside a fan-out unit) or defensively re-validating a carried role never calls `resolveReviewerRole` inline; the sanctioned standalone/defensive role source is `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --gate <draft_gate|pre_approval_gate|review|spike> --angle <angle>` (`--gate <operation>`, where `<operation>` is the review operation being run; `pre_approval_gate` is this gate's own case). Exit 0: use the returned persona, and use `prompt` when present, otherwise review the angle by name. On a nonzero exit: inside a fan-out unit (defensively re-validating a carried role), emit the blocked result via `emit-reviewer-blocked.mjs` as usual; running standalone (no findings directory or fan-out budget counters), instead stop that angle's pass and report it as blocked in the review verdict output.
<!-- pi-only -->
- **Model tier (Pi and Codex):** use the active harness recorded in the gate context, then resolve each reviewer's model with `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --gate <operation> --angle <angle> --harness <harness>`. This form resolves the angle's own `model` or `tier` first, else the review tier, and never the tier of a routine role with the same name. Only exit 0 permits the dispatch. Pass a model at dispatch **only when non-null**; Codex currently inherits, while Pi uses its configured model when present.
<!-- /pi-only -->
- **Pass criteria:** the sub-loop completes with verdict `clean`; all configured angles pass, following the sequential-fallback rule owned by `GATE-EXEC-FANOUT-SEQUENTIAL-FALLBACK` in [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md).
- **Acceptance criteria verification:** follow the canonical procedure in [Acceptance Criteria Verification](../docs/acceptance-criteria-verification.md) before posting the `pre_approval_gate` comment. `upsert-checkpoint-verdict.mjs` ticks the reviewer-verified items from the findings ledger's `verifiedItems` after every refusal check, directly before it posts the verdict (step 5 of that procedure), under its standing authorization. Leave unchecked rows to that automatic path.
- **Next step after passing:** continue the Step 7 flow and then proceed to the human approval checkpoint below.
- **Non-substitution rule:** a clean `pre_approval_gate` comment governs final-approval readiness for that head SHA and is separate from `draft_gate` evidence; cross-gate non-substitution is owned by `GATE-COMMENT-NON-SUBSTITUTION` in [Gate Review Comment Contract](../docs/gate-review-comment-contract.md).
- **Required PR comment:** post a visible checkpoint verdict comment using the mandatory [Gate comment command](#mandatory-gate-comment-command-contract). Comment field content and validation-reporting format are owned by `GATE-COMMENT-VALIDATION-REPORTING`; the pre-approval-boundary comment requirement is owned by `GATE-COMMENT-PREAPPROVAL-REQUIREMENTS`; posting-failure fail-closed behavior is owned by `GATE-COMMENT-FAIL-CLOSED` — all in [Gate Review Comment Contract](../docs/gate-review-comment-contract.md).
- <!-- rule: GATE-SKIP-NOT-RECOVERABLE-BY-CONVERGENCE --> `GATE-SKIP-NOT-RECOVERABLE-BY-CONVERGENCE`: Skipping the gate MUST NOT be treated as recoverable by asserting convergence.

### Conflict-resolution gate

Before any merge-ready or final-approval claim, run `detect-pr-gate-coordination-state.mjs` for the current PR. If it reports `gateBoundary=conflict_resolution` or `mergeStateStatus` is conflicted, stop the normal gate path immediately and use this recovery flow. Exception: when `baseFreshness.status` equals `base_stale_integrate_first` (the reason starts with that token), follow `GATE-EXEC-BASE-REFRESH` in [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md) instead of steps 1 to 9 (integrate through `resolve-pr-conflicts.mjs`, no authorization step).

1. fetch fresh `origin/main`, confirm the current PR head SHA, and summarize the conflict scope from `mergeStateStatus` plus any reported `conflictFiles`
2. ask for explicit authorization before any merge commit or other branch-state-changing reconciliation command
3. after authorization, reconcile locally on the PR branch; default to a merge commit (`git merge origin/main`) per the behind-branch integration policy in [Local Implementation Skill](../local-implementation/SKILL.md#branch--review--merge-policy), unless the operator explicitly chooses another conflict-resolution command
4. auto-resolve simple conflicts when the correct fix is mechanical and clearly in scope; report complex conflicts explicitly and fix them manually only for in-scope files
5. rerun the smallest honest local validation for the touched conflict slice
6. rerun `detect-pr-gate-coordination-state.mjs` for the new head
7. because the head changed, rerun `pre_approval_gate` for the new head before any approval-ready or merge-ready claim
8. wait for current-head CI again before retrying merge evaluation
9. If the chosen reconciliation rewrote branch history, hand back the lane to the operator for a lease-protected push. Resume the loop after verifying the remote head matches the reconciled commit.

`mergeStateStatus: CLEAN` alone is not enough to resume approval or merge claims. Every [merge-ready precondition](../docs/merge-preconditions.md#required-before-merge) still applies.

### Merge-ready preconditions

See [Merge Preconditions](../docs/merge-preconditions.md). Verify: zero unresolved threads (via `node <dev-loops-package-root>/cli/index.mjs gate capture-threads`), visible clean `draft_gate` + current-head `pre_approval_gate`, the CI precondition in [item 2 of Merge Preconditions](../docs/merge-preconditions.md#required-before-merge). Fresh-context review follows [Gate Review Sub-Loop Contract](../docs/gate-review-sub-loop-contract.md).

### Human approval checkpoint

After merge-ready preconditions pass, verify [Merge Preconditions](../docs/merge-preconditions.md) authoritatively before reporting merge-ready, and cross-check threads via `node <dev-loops-package-root>/cli/index.mjs gate capture-threads` (not prose assertion). Stop at the human approval checkpoint by default, and stop at `waiting_for_merge_authorization` after approval unless merge is explicitly authorized. Only the orchestrator runs the sanctioned preflight and authorized merges. Recorded standing authorization covers eligible drain merges. The wrapper checks every precondition before merging. See [Merge Preconditions](../docs/merge-preconditions.md#sanctioned-merge-wrapper-issue-1939).

When `approval.enabled` is set, don't just park silently at this stop: run `node <dev-loops-package-root>/cli/index.mjs gate offer-human-handoff --repo <owner/name> --pr <number>` to surface candidate reviewers/assignees, then **offer** them to the operator. Only on operator confirmation, route the PR with `--assign <login>` / `--request-review <login>`. This is OFFER-only — never auto-assign. The orchestrator runs `node <dev-loops-package-root>/cli/index.mjs gate offer-human-handoff --request-review <login> --repo <owner/name> --pr <number>` for a reviewer the operator confirmed at this stop, whether or not `approval.enabled` is set; `approval.enabled` gates only the offer step. See the `approval` section in [Merge Preconditions](../docs/merge-preconditions.md); it pairs with `autonomy.humanMergeOnly`.

### Mechanical pre-merge gate evidence check

The sanctioned merge wrapper `merge-pr.mjs` (above) runs this check internally,
fail-closed, before it merges. The wrapper reuses `detect-checkpoint-evidence.mjs` (always-on: it reads both verdict
surfaces — the PR review stream, primary per `GATE-COMMENT-SINGLE-SURFACE`, and visible
PR issue comments for legacy/fallback verdicts — and fails closed unless both required
gate verdicts are visible: a clean `draft_gate` and a clean current-head
`pre_approval_gate`). You may also run `detect-checkpoint-evidence.mjs --repo <owner/name>
--pr <number>` standalone for a read-only pre-merge check. Resolved threads, green CI,
clean Copilot rereview, or local notes never substitute for the wrapper's fail-closed
verdict. If a final approval or merge boundary sees a raw `gh pr merge`
(`RAW-GH-PR-MERGE-BYPASS`), treat that as a workflow violation and stop.

### Stale runner-coordination lock held by a completed run

The pre-merge check fails closed on `.pi/runner-coordination/<owner>/<name>/pr-<n>.json`:
a competing new run receives `ownership_lost`, or `stale_runner` after max age.
The auto-loop releases its own claim best-effort at terminal stops (clean-converged,
blocked, done, including human approval); release never blocks stopping or clears
an active competitor's claim. The headless driver also releases claims still owned
by its run when the process exits.

`copilot-pr-handoff` uses `supersedeStale: true` to take over only confirmed-dead
(recorded exit signal) or max-age-expired claims. A genuinely live owner still blocks.
Before standing down or deciding dispatch, verify actual execution with the harness's
status command (on Pi the `subagent_status` tool): LIVE means an actively updating `EXECUTING` workflow child.
A fresh claim heartbeat alone is insufficient; a completed/control run may have left it.

An async owner that will not reach a terminal stop runs the owner-only `loop runner-coordination handoff` before it returns its handback (`RUNNER-HANDOFF-TEARDOWN` in [Copilot loop operations](../docs/copilot-loop-operations.md#runner-handoff-teardown)).

If a stale claim still blocks the merge because the completing run could not release it (crash, killed process, or a pre-#1109 run), the sanctioned recovery for a lock held by a COMPLETED run is an explicit takeover by the merge run:

```sh
node <dev-loops-package-root>/cli/index.mjs loop runner-coordination takeover \
  --repo <owner/name> --pr <number> --run-id <the merge run's id>
```

`takeover` seizes ownership for the given run id and records the displaced run under `previousRun`. Its refusal policy lives in `RUNNER-HANDOFF-TEARDOWN` ([Copilot loop operations](../docs/copilot-loop-operations.md#runner-handoff-teardown)). Only take over when the prior owner is genuinely completed/dead. A genuinely active (non-stale) run must still be allowed to block — do not take over to race a live run.

## Validation policy

Follow [Validation Policy](../docs/validation-policy.md). Default to the narrowest deterministic targeted check; local full-repository runs go only through `node <dev-loops-package-root>/cli/index.mjs gate resolve-validation`. For repo-local examples: `bun run test:dev-loop` for skill scripts, contract tests for templates, `git diff --check` for docs. When CI runs exist, use `gh run watch` or `detect-copilot-loop-state.mjs` instead of `sleep`-based polling. Distinguish: locally validated, full current-head CI or sanctioned full evidence, awaiting CI, and incomplete evidence.

## Confirmation checkpoints

See [Confirmation Rules](../docs/confirmation-rules.md). Stop and ask before GitHub mutations (edits, assignments, labels, comments, reviews, thread resolution, commits, pushes, merges, workflows) unless explicitly authorized.

## Stop conditions

Follow [Stop Conditions](../docs/stop-conditions.md). Genuine stops: `blocked` state, `done`, `approval_ready` without merge auth, ambiguous state, scope drift. Non-stops: `waiting` watcher states, quiet observations.

## Anti-patterns

Follow [Anti-patterns](../docs/anti-patterns.md) and this skill's request, wait,
reply/resolve, gate-comment and merge boundaries. A conflicted PR never authorizes a
blind `gh pr merge`, `gh pr update-branch` or unapproved rebase.

## Output expectations

Report the inspected issue/PR, current state, next recommended action and any required
authorization concisely.
