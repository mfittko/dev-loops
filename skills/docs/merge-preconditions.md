# Merge preconditions

Canonical owner for merge preconditions across all workflow families.

## Conflict-free (mergeable) is a precondition at every gate

A PR that conflicts with its base gets **no `pull_request` CI run**, so the gate would
stall. Conflict-free is therefore a required gate precondition, checked at **two seams**:
before requesting CI/Copilot, and again before merge.

- The PR's `mergeable` / `mergeStateStatus` drive it. A `CONFLICTING` /
  `DIRTY` / `BEHIND` PR does **not** pass any gate (`gateBoundary:
  conflict_resolution`, `nextAction: resolve_merge_conflicts`).
- A freshly-pushed head briefly reads `UNKNOWN`. The detect layer **re-polls a bounded
  number of times**; if it never settles, the gate **fails closed to a recheck**
  (`nextAction: wait_for_ci`). An unsettled merge state is never treated as clean.
- `loop info` surfaces a **Mergeable:** line (mergeStateStatus included). It also
  reads the repository rulesets for the base branch (classic branch protection
  required checks are not read). A required check with no entry at the head
  renders a `Required checks:` line, and green observed CI never reads as success
  beside it. In the `Required checks:` projection only, the latest run of each
  required check counts, so there a superseded run never reads as failed. A `BLOCKED` merge state never renders as
  mergeable: it names the missing, pending, or failed required checks and
  ruleset approvals it knows, and each approval also renders as an
  `Operator blocker:` line. The covered `pull_request` approval parameters are
  `required_approving_review_count`, `require_code_owner_review`,
  `require_last_push_approval`, and
  `require_extra_approval_for_unattributed_changes`; the first three are
  omitted when the PR `reviewDecision` is `APPROVED`. A failed rules lookup
  renders `INCOMPLETE` instead of a mergeable claim.
  `loop info --pr <n> --json` carries the same projection as a top-level
  `branchRules` object with keys `resolved`, `missingRequiredChecks`,
  `pendingRequiredChecks`, `failedRequiredChecks`, and `operatorApprovals`; it
  is `null` for a PR that is not `OPEN`.
  `loop info --pr <n>` also runs the gate coordination detector once and prints a
  `Head:` line, a `draft_gate:` line, a `pre_approval_gate:` line (each verdict
  with its recorded head, `earlier head` when it is not current, or `none`; a
  recorded base-merge carry counts as current and prints its origin head without
  `earlier head`; a clean `draft_gate` verdict that names the current head as its
  fix commit also counts as current and prints the head it was recorded at,
  without `earlier head`), a
  `Gate boundary:` line and a `Next:` line with the detector's `nextAction`.
  `--json` carries the detector output unchanged in a top-level `gate` key. When
  the detector fails, times out (120 s) or prints no JSON, the text shows one
  `Gate: unavailable (<error>)` line and no `Next:` line, `gate` is
  `{ "error": "..." }`, and the exit code stays 0. The gate read is read-only
  (the detector runs with `--read-only`): it posts and edits no PR comment, so a
  base-merge carry that is not yet recorded prints as an earlier head. `Next:`
  can then name a gate run that a default detector run would not.

### Deterministic auto-resolve (additive CHANGELOG and root lockfiles)

When a PR is behind/`CONFLICTING`, run the conservative resolver before resuming
the gate path:

```sh
node <dev-loops-package-root>/scripts/loop/resolve-pr-conflicts.mjs [--base <branch>] [--push]
```

It merges `origin/<base>` into the PR branch and resolves **only two safe cases**: a `CHANGELOG.md` conflict where both sides only ADD list/section entries
(keep BOTH sides, in order), and a conflict in a root lockfile (`package-lock.json`, `pnpm-lock.yaml`, `bun.lock`, `yarn.lock`).
For a lockfile it checks out the base side and regenerates it with one fixed install command per lockfile name
(`npm install --package-lock-only --ignore-scripts`, `pnpm install --lockfile-only --ignore-scripts`, `bun install --ignore-scripts`, `yarn install`),
so the lockfile matches the merged `package.json`. A failed regenerate aborts the merge and leaves the branch at its pre-merge head. After every merge commit, clean or resolved, it first runs `node --check` on each `.mjs` file the merge changed and parses each changed `.mts` file after it strips the types. A `.mts` file with syntax that type stripping cannot remove (`enum`, a runtime `namespace`, parameter properties) is not checked. A parse error, such as a duplicate import binding from two auto-merged import blocks, rolls the merge back to the pre-merge head and tells the operator to merge `origin/<base>` by hand and fix that file. It then runs the commands that the default-branch `.devloops` `validation.paths`
select for the resolved files (never the checkout's own block), deduplicated and sorted rather than in config order, and (with `--push`)
pushes. `verified: false` means no base `validation.paths` command applies to the resolved
files (a clean merge always reports it). A failing command or an unreadable base config resets the
branch to its pre-merge head and fails closed. `--no-verify` skips the parse check and the commands. **Any other conflicted path (`package.json` and nested lockfiles included), or a non-additive CHANGELOG edit, FAILS
CLOSED** naming the conflicted paths; resolve those by hand.

## Required before merge

<!-- rule: MERGE-PRECOND-REQUIRED -->
Before merge, ALL of the following MUST hold:

1. ✅ Conflict-free with base (`mergeable: MERGEABLE`; not `CONFLICTING`/`DIRTY`/`UNKNOWN`; a head that is only behind its base fails item 13)
2. ✅ CI green (`success`) on current head. The bounded zero-suite `crediblyGreen`
   exception never substitutes for this: `evaluatePrGateCoordination` fails it closed
   identically to a real CI failure at the pre-approval and final-approval boundaries
   (#552). It only extends the draft-gate wait until CI actually settles green. A check of a replaced workflow run does not count, and an unfinished run at the head, except a Gate evidence run, reads as pending ([Replaced workflow runs](copilot-ci-status-contract.md#replaced-workflow-runs)). One waiver exists: `merge.requireCi: false` in the `.devloops` of the PR base branch (default `true`, ADR 4501). It covers absent, pending, cancelled and stale checks at the current head. A failed check still refuses, also beside pending checks, and so does an unreadable status rollup. The loop's own gate-evidence contexts (`gate-evidence`, `gate-evidence-runner`, `gate-evidence-reporter`, `head-declared-keys`) do not count as failed checks here, because their own preconditions cover them. `gates.*.requireCi: false` differs: it also waives a failed check. Under the waiver, a passing local validation artifact for the head satisfies this item: `tmp/gate-context/<owner>-<repo>/pr-<n>/pre_approval_gate-<headSha>.validation.json` in any linked checkout, as `gate resolve-validation` writes it. Its `repo`, `pr` and `headSha` equal the PR under merge, `ok` and `allPassed` are `true`, `profile` is a string, and `suites` is not empty with `exitCode` 0 in every entry. A `ci-only` or `not_configured` artifact never passes. The file is unsigned. With no passing artifact, `ci_green` fails and names the `gate resolve-validation` command, which needs `validation.mode: local` on the default branch. `merge-pr` reports `ciRequirement: "waived_by_config"` when the artifact satisfied this item.
3. ✅ Draft gate satisfied — clean `draft_gate` verdict per `GATE-COMMENT-VERDICT-VALUES` ([Checkpoint Verdict Comment Contract](./gate-review-comment-contract.md))
4. ✅ Pre-approval gate satisfied — clean `pre_approval_gate` verdict on the current head, same rule. `merge-pr` accepts a carried verdict only when the posted carried-heads record holds an entry for the current head and re-classifying the bound heads reproduces that entry's evidence ([`GATE-EXEC-BASE-MERGE-VERDICT-CARRY`](./gate-review-sub-loop-contract.md))
5. ✅ All review threads resolved
6. ✅ Merge authorization from the operator — explicit for the active scope, or a recorded standing authorization (see [Merge authorization](#merge-authorization))
7. ✅ Closing-reference state matches artifact backing, each arm owned by a different contract: tracker-backed work — PR body contains `Closes #N` or `Fixes #N` (owned by the PR description contract in [copilot-loop-operations.md](copilot-loop-operations.md)), or, for a slice PR of an epic, a body that links its issue with the slice line `Refs #N [slice: <id>]` and carries no closing keyword, so it closes neither the epic nor a later slice (merge accepts that body mechanically, while `SPEC-SLICE-PR-KEEPS-CLOSING-REF` in [Artifact Authority Contract](artifact-authority-contract.md) still governs the slice PR's closing reference); issue-less lightweight (PR-body-as-spec, no backing issue) — the closing reference is absent by design and `node <dev-loops-package-root>/scripts/loop/validate-pr-body-spec.mjs --repo <owner/name> --pr <number> --no-issue` passes clean (owned by `ARTIFACT-LIGHTWEIGHT-BODY-INVARIANTS` in [Artifact Authority Contract](artifact-authority-contract.md)); plan-file promotion (P4) — the PR body carries the committed plan-doc path as the spec-of-record and, being issue-less by design (`buildPromotionPrBody` neutralizes closing keywords), the closing reference MUST NOT be present
8. ✅ PR **title** free of merge-blocking markers — see [Title markers](#title-markers) for the exact constructions that count
9. ✅ Size-budget human-approval requirement satisfied for an escalated/T1 PR — see [Size-budget merge gate](#size-budget-merge-gate-issue-1480)
10. ✅ Copilot convergence on the current head. `evaluateCopilotConvergence` reports one of three states. `current_head_clean`: the latest current-head Copilot review is `🟢 Approval recommended`, has no disposition header, or is `🔵 Needs a closer look`. A zero-file review is the exception that `COPILOT-STATE-CARRIED-CONVERGENCE` in [Copilot Loop State Graph](copilot-loop-state-graph.md) owns. A `🔵` is conductor-overridable. Item 5 still applies, so a `🔵` merges only with zero unresolved threads. `current_head_findings`: the latest current-head review is `🟡 Changes recommended` or has an unrecognized header, and the merge refuses fail-closed unless a trusted `copilot-body-disposition` record (`COPILOT-STATE-BODY-DISPOSITION-RECORD` in [Copilot Loop State Graph](copilot-loop-state-graph.md)) names that review for the current head. In both of these states the latest submitted Copilot review still decides: when it sits on an earlier commit (Copilot reviewed an older commit after the current head) and the carried-convergence predicate (`COPILOT-STATE-CARRIED-CONVERGENCE`) does not find it converged, the merge refuses. `no_current_head_review`: no Copilot review exists on the current head. A review on an earlier head is stale and never counts as the current-head verdict. A Copilot error review (a headerless body that starts with `Copilot encountered an error` or `Copilot was unable to review this pull request`, disposition `review_error`) is no review. It never sets the latest review, the converged predicate, the round count or the current-head facts, so a head whose only Copilot reviews are error reviews reports `no_current_head_review` (ADR 0114). This state passes only through a disposition that `merge-pr` pins to the current head, in this order. `copilot_gate_disabled` applies first when the round cap is 0. `converged_once` applies when the loop's carried-convergence predicate (`COPILOT-STATE-CARRIED-CONVERGENCE`) finds the latest Copilot review converged on an earlier head and no Copilot review is outstanding on the current head. The delta since that head is not checked; `pre_approval_gate` covers the current head (ADR 0090). A final-round `🟡 Changes recommended` review whose threads are resolved, with one later fix commit above it, reports `no_current_head_review` with disposition `converged_once` and carried convergence. `round_cap_clean_fallback` applies when the round cap is reached. It is refused when the last review converged and a significant change landed since. `copilot_unavailable` applies when the durable `request_not_observable` record for the current head, or carried to the current head across a base-only merge, reaches its threshold and no Copilot review is outstanding on the current head (Copilot accepted review requests that never became observable; see `copilot_unavailable` in [Copilot Loop State Graph](copilot-loop-state-graph.md)). `copilot_gate_disabled` also applies last when both the loop's detector and the `internalPathPatterns` that `merge-pr` loads classify the PR as internal-only. For a light-dispatched PR, pass `--lightweight` so `merge-pr` composes the lightweight round cap. `merge-pr` applies that cap only when the `pre_approval_gate` entry of the gate evidence has `executionMode` `inline_single_agent` and `scopeUnderThreshold` `true` (light dispatch re-derived from the merge-base diff, ADR 0026) and carries no granted operator light track (such a PR is not light-dispatched). In every other case, an unreadable entry included, it ignores the flag and uses the full cap. A repo without required fan-out evidence (`gates.requireFanoutEvidence` `false`) records no such entry, and a repo with light mode disabled records one with `scopeUnderThreshold` `false`, so neither gets the lightweight cap. When the flag was ignored and the lightweight cap is lower than the full cap, a `no_current_head_review` refusal names the entry's facts. The merge result records `copilotConvergenceState` and `copilotDisposition`, plus `copilotCarriedConvergence` (`{ source, sourceReviewId, sourceHeadSha, bodyDisposition }`, per `COPILOT-STATE-CARRIED-CONVERGENCE`) for `converged_once`, and `copilotBodyDisposition` for a record-cleared current-head finding. A record clears a current-head finding only when it names the review that raised it. Pre-approval entry and merge read the current-head disposition through the same `evaluateCopilotConvergence` evaluator. Gate entry keeps its own absent-review handling.
11. ✅ Retrospective checkpoint (`retrospective_checkpoint`), only when `workflow.requireRetrospective` is `true`. The earlier qualifying merge MUST have a `complete` or `skipped` checkpoint. `merge-pr` calls the shared evaluator that startup also calls and refuses while it reports any `pendingRetrospectives` entry. The refusal names the PR number and full merge commit of each entry, or the reason code and recorded checkpoint state for an entry with no identity. With the flag unset or `false`, `merge-pr` reads no checkpoint file and adds no precondition entry. See [Retrospective checkpoint contract](retrospective-checkpoint-contract.md) and ADR 0125.
12. ✅ ADR tripwire (`adr_tripwire`), on every merge class. `merge-pr` reuses the base and PR-head fetch of item 13, with no fetch of its own, and evaluates the tripwire at `origin/<baseRefName>...<headRefOid>` against the current PR body. It refuses when the tripwire blocks, and fails closed when the tripwire cannot be evaluated. See [Decision record contract](decision-record-contract.md) and ADR 0132.
13. ✅ Base integrated (`base_not_integrated`), on every merge class. `merge-pr` fetches the PR base branch (explicit refspec) and the PR head once, at the top of the preconditions. The ADR tripwire (item 12), the secret scan (item 14) and the operator path commit check (item 18) reuse that fetch. After the ADR step, one ancestry check with no refetch refuses when `origin/<baseRefName>` is not an ancestor of `headRefOid` (`git merge-base --is-ancestor`). This enforces `GATE-EXEC-BASE-REFRESH` ([Gate review sub-loop contract](./gate-review-sub-loop-contract.md)): merge `origin/<baseRefName>` into the branch, push, and re-run the gate round at the new head. A failed fetch, an origin that does not match `--repo` or a failed git step refuses fail-closed. `mergeStateStatus` is not a substitute, because it reports `BEHIND` only under a strict up-to-date protection rule. When `base_not_integrated` is the only failure, or the only other failure is an `operator_path_commit` refusal that prints the hook diff question (`HOOK-DIFF-ASK-APPROVAL`), and the coordinator has handed back, the orchestrator first dispatches the refresh worker of `MAIN-AGENT-BASE-REFRESH-WORKER` ([Main-agent contract](./main-agent-contract.md)).
14. ✅ Secret scan (`secret_scan`), on every merge class. `merge-pr` reuses the base and PR-head fetch of item 13, with no fetch of its own, and scans the lines that `origin/<baseRefName>...<headRefOid>` adds, including files git classifies as binary (`git diff --text`). It refuses on any hit and fails closed when the diff read or the scan errors. The refusal names the file, line and rule, never the matched value. The two exits are to remove the credential and rotate it, or to add a same-line `secret-scan:allow <reason>` marker for a public value.
15. ✅ Spike PR (`spike_pr`), on every merge class. `merge-pr` refuses a PR whose body carries the `dev-loops:spike-pr no-merge` marker line (ADR 0293). This check runs first and alone, under `--check` too: it short-circuits before every other precondition, including the config load and the `humanMergeOnly` refusal, so the refusal lists only `spike_pr`. There is no waiver surface.
16. ✅ Gate evidence run (`gate_evidence_run`), on every merge class. `merge-pr` waits for a queued or in-progress Gate evidence run of the head and refuses a failed newest non-cancelled run (unless the `gate-evidence` status is `success`), a timed-out wait or run read, and a head that changed during a wait or after a failed-run read. The wrapper bullet below owns the wait, the deadline and the recovery of each refusal.
17. ✅ Deferral target closing (`deferral_target_closing`), on every merge class. `merge-pr` reads `closingIssuesReferences` with its PR read and refuses while a same-repository closing issue holds a trusted comment whose first line is `<!-- dev-loops:deferred-summary -->` and which names this PR as its source (trust per ADR 0248), and the PR body has a Non-goals reopen line naming that issue. The refusal names the issue, the source and the recovery. It protects the issue that holds a gate deferral from closing with the merge of a non-last slice (ADR 3892). A last slice has no reopen line, so it passes and closes the issue; the post-merge step records the deferred findings on the milestone's release issue (ADR 4122, ADR 4362). It also fails under `--check`, next to the other failures, and has no waiver surface.
18. ✅ Operator path commits (`operator_path_commit`), on every merge class and every PR base. The operator approves the complete final hook diff of the PR once (`HOOK-DIFF-ASK-APPROVAL`); no rule reads single commits. `merge-pr` reuses the base and PR-head fetch of item 13 and runs after the secret scan (item 14). The check makes no network call. It also fails under `--check`, next to the other failures. The check is `scripts/github/_operator-path-commits.mjs`.
    - Protected path: a repository path that equals `scripts/github/merge-pr.mjs`, `scripts/github/merge-pr.mts`, `scripts/github/_merge-post-steps.mjs`, `scripts/github/_merge-post-steps.mts`, `scripts/github/_merge-evidence-run.mjs`, `scripts/github/_merge-evidence-run.mts`, `scripts/github/_merge-copilot-disposition.mjs`, `scripts/github/_merge-copilot-disposition.mts` or `.claude/hooks`, or starts with `.claude/hooks/`. The match uses Unicode case folding on a UTF-8 name, and ignores ASCII case on any other name.
    - Hook diff: the bytes of `git diff origin/<baseRefName>...<headRefOid>` of the protected paths, with the pinned options of `scripts/github/_patch-id.mjs`, `--full-index` and `--text`. A PR with no protected path in that diff passes.
    - Pass: a signed hook diff record for this repository, PR and sha256 of the hook diff. On a machine without the hook key, a fresh operator approval of the merge at the current head or patch-id (item 6) also passes; a standing authorization never does. On a machine with the key only the signed record passes, and a key that cannot be used refuses with the key recovery of `MERGE-ASK-APPROVAL`.
    - A later change to a protected path changes the digest. A commit that changes only other paths, and a merge of a base that changed none of the PR's protected files, keep it.
    - A hook diff that is not valid UTF-8, or that holds a control or invisible format character in its text or in a path (tab and newline excepted in text), refuses before any question. The lane removes the character and pushes. When the head no longer holds the character and only the base version does, no push clears this refusal, so the operator reviews the PR and merges it by hand.
    - Refusal: the reason lists the protected paths and the diff file `<main checkout>/tmp/hook-diffs/<sha256>.diff`, which holds exactly the bytes of the digest. The `recovery` holds the filled question, both options, the step after a `Yes` (run the merge wrapper again) and the Claude Code session route for a Pi or Codex host (ADR 4223).
    - A git failure or timeout refuses (fail closed), with the recovery `call the merge wrapper again; when the same refusal repeats, hand it back`. The diff reads no replace ref, graft, inherited `GIT_DIR` or checkout configuration.
    - Accepted residuals: the digest binds the bytes of the file at the time of the answer, and nothing proves what the operator read (ADR 4221). The check covers no other path: the check module, the hook bundle sources under `packages/core/src` and the generator, a symlink that points at a protected file and `.claude/settings.json` are unprotected. It does not run at push, gate or ready time.

> Runner-coordination lock: the pre-merge evidence check fails closed on a stale/foreign runner claim for the PR. A completing run releases its claim best-effort at every terminal stop: Copilot-loop terminal states (`loop handoff`, #1128) and gate-coordination terminal stops (`loop gate-coordination`: the actions in `TERMINAL_RUNNER_RELEASE_ACTIONS` in `scripts/loop/detect-pr-gate-coordination-state.mjs`, #1632). The explicit handoff, the evidence-gated recovery and the takeover refusal policy live in `RUNNER-HANDOFF-TEARDOWN`. The typed `recovery` report and recording the status in the hand-back live in the "Releasing the PR claim at a terminal stop" and "Releasing the PR claim before the hand-back" sections of `agents/dev-loop.agent.md`. If a lock held by a completed/dead run still blocks the merge, take it over explicitly with `node <dev-loops-package-root>/cli/index.mjs loop runner-coordination takeover --repo <owner/name> --pr <number> --run-id <the merge run's id>`. See [Copilot loop operations](copilot-loop-operations.md#runner-handoff-teardown). Never take over a genuinely active (non-stale) run.

> Stranded Copilot review request (human-only): Copilot never delivers a review requested on a head that already carries its own clean submitted review, so below the round cap the loop waits indefinitely and `pre_approval_gate` cannot post. At the cap the loop routes to `round_cap_clean_fallback` and `pre_approval_gate` can post, but one shape still waits at merge: the current head has its own clean review, a later converged Copilot review sits on an earlier commit, and a request is outstanding. A converged review needs no outstanding request (ADR 0090), so `merge-pr` refuses with `copilot_convergence` until Copilot delivers the outstanding review or the request is withdrawn. The `pre_approval_gate` evidence of that head stays valid while it waits. Withdraw the request explicitly with `node <dev-loops-package-root>/scripts/github/withdraw-copilot-review-request.mjs --repo <owner/name> --pr <number> --reason <why>`. It is an exit-0 no-op when no request is pending, refuses unless Copilot has already submitted a review and no unresolved threads remain, and verifies the withdrawal; prefer it over a raw `gh pr edit --remove-reviewer`. It is deliberately NOT in the sanctioned-command set, and an agent must not invoke it.
>
> Head-advanced sibling case (issue 1441): the loop converged and the round's threads were reply-resolved on a NEW head, so `copilotReviewOnCurrentHead` is false. The request tool already returns `suppressed_post_convergence` for a converged latest review. When the latest review has not converged, `withdraw-copilot-review-request.mjs` covers this case, but only when the delta since Copilot's last SUBMITTED review is provably a pure doc/prose bump. It classifies the raw delta with `classifyDeltaSinceLastReview`, which is stricter than the base-relative `resolveConvergenceCarry`: an integrate-only base move still refuses here. Any code/test/config/CI or unclassifiable delta, a non-linear advance, or an unavailable compare also refuses. Before the removal it records an operator-authorized suppression marker scoped to that exact head (`scripts/loop/_post-convergence-review-suppression.mjs`). `request-copilot-review.mjs` and the gate-coordination state (`detect-pr-gate-coordination-state.mjs`, `evaluatePrGateCoordination`'s `postConvergenceReviewSuppressed` input) honor that marker under the `COPILOT-STATE-CARRIED-CONVERGENCE` thread and delta checks in [Copilot Loop State Graph](copilot-loop-state-graph.md). Any further push invalidates the marker.

## Sanctioned merge wrapper (issue #1939)

The main orchestrator runs the sanctioned merge wrapper `scripts/github/merge-pr.mjs`
(`node <dev-loops-package-root>/scripts/github/merge-pr.mjs --repo <owner/name> --pr <n> --human-approved-by <login>`,
squash by default, `--method` configurable). It runs the full precondition list
above fail-closed and refuses with a non-zero, machine-readable reason naming the
failing precondition. Only when every precondition holds does it merge and return
`{ ok, merged, mergeCommit, approvedBy, mergeClass, approvalVia, ... }` under the standard
`--jq`/`--silent` base-CLI contract. It reuses `detect-checkpoint-evidence` for the
draft_gate / current-head pre_approval_gate / threads / runner-lock / fan-out-provenance set. Before a merge into `main`, the orchestrator reads each open release issue and honors the merge hold of `RELEASE-MERGE-HOLD` in the [release runbook](release-runbook.md).
The orchestrator passes the operator focus file of the PR's gate rounds, when one exists, as `--operator-focus-file <path>` to both the `--check` run and the merge, so the deferral follow-up step skips each finding that the operator rejected (ADR 4242). The file also closes each act item that the operator rejected at the act-list check (ADR 4271), and `merge-pr.mjs` lists those dropped act items with their decision text under `droppedActItems` in the merge and `--check` results. A `--check` result with a failed evidence check lists no dropped items, so an empty list there does not show that the file closed nothing.

- The wrapper includes the `merge_owner_required` precondition (ADR 3897). This runtime guard is the merge-owner boundary: the check runs inside the script, so it applies to every spelling of the script path.
  - Grant: a one-use file with a random 32-character hex name, mode 0600, in `<approval directory>/merge-owner/` (mode 0700, the directory of `MERGE-ASK-APPROVAL`). It holds the command text and binds no head or session.
  - Writers: the Claude Code PreToolUse Bash hook writes one for an allowed call with neither `agent_id` nor `agent_type` whose command names the script. The Pi `tool_call` handler writes one for a `bash` call of an untagged main session that names the script. A subagent gets none, and Codex has no writer.
  - Subagent denies: a subagent may not run a command whose command word is `claude` or `pi` (Claude Code Bash gate and Pi `tool_call`), because a nested session counts as the main session. `scripts/loop/run-second-model-review.mjs` is the sanctioned second-model launch for the gate coordinator (`docs/decisions/4177-second-model-review-wrapper.md`), `scripts/loop/ask-second-refiner.mjs` is the one for challenge mode of the grill (`docs/decisions/4450-second-refiner-call.md`, `docs/decisions/4508-challenge-mode.md`), and raw `claude` and `pi` stay denied for every subagent. On Pi, a session with a role may also not `write` or `edit` a path in the approval directory, may not give `subagent` or any `subagent_*` tool an `output` or `sessionDir` path in it, and may not name it in a `bash` or `powershell` command. Such a session may also run no `bash` or `powershell` command while its session cwd is inside the directory.
  - Requirement: under `CLAUDECODE=1` or a non-empty `PI_SESSION_ID`, a merge run consumes one grant before its first GitHub read. A grant counts only when one command of its text runs the script with exactly the arguments of the run (the words after the script word, redirects excluded). The script word is the command word, or the first operand of `node`, `bun` or `dev-loops-run`. A word after it that the shell can expand (`$`, a backtick, an unquoted glob or brace character, a leading `~`) serves nothing, so a value passed through a shell variable refuses. Without either marker, a verified native Codex child thread refuses, and a Codex main thread or an operator terminal needs no grant. `--check` never requires a grant; under either marker it deletes one fresh matching grant.
  - Window: a grant counts for 30 seconds (and at most 5 seconds in the future). A consume deletes older grants. One grant serves one run.
  - Refusal and recovery: exit 1 with `failures: [{ precondition: "merge_owner_required", reason }]` and `recovery`. A subagent hands back the merge-ready evidence and the orchestrator merges. The main session reruns the merge as its own Bash command that names `scripts/github/merge-pr.mjs`; one command that runs the script twice leaves the second run without a grant. The grant needs one plain command with literal arguments: no variable, substitution, glob, `~`, subshell, heredoc or wrapper with options (`env -i`, `timeout -k`); `dev-loops-run --repo-root <dir>` is allowed. A main-session rerun that refuses again means the Bash gate hook is missing or older than the script: update or enable the dev-loops plugin, or run the merge in a terminal. A grant directory that is a symlink, not mode 0700 or owned by another user refuses too: remove `<approval directory>/merge-owner` or set it to mode 0700.
  - Residual risk: no grant is unforgeable. A same-user process that bypasses the hooks can write one (a glob or variable path, or a script that calls the writer) or drop the marker (`env -u CLAUDECODE`). A subagent run can consume the main session's grant between the hook write and the main run. A command that only mentions the script leaves a grant for 30 seconds. A grant written before a later hook, a permission prompt or the operator denies the command stays valid for 30 seconds. A native Codex child with `DEVLOOPS_DETACHED=1` is not recognized as a child. A nested harness session that the command-word deny does not see (`npx`, a script file) and an agent-team teammate count as main sessions, and so does a Pi child without a role tag that is no native async child. With the Claude Code sandbox enabled, its read deny makes every consume fail. ADR 3897 lists every gap.
- The wrapper includes the `gate_evidence_run` precondition (issue #3411). Right after its first PR head read, and before every other read, it lists the Gate evidence runs of the head (one run-list read per poll) and waits while any run is queued or in progress, bounded by a 540 second wall-clock deadline at a 15 second interval. The caller's tool timeout must cover that wait; the wrapper writes one stderr line with the run id when a wait starts (never under `--check`), so after a wait the refusal JSON is the last stderr line: a caller parses that line, not the whole stream. The spike check runs first, then the local config and `humanMergeOnly` checks, all before the wait. Each run-list read ends at the remaining deadline (at least 5 s for the last poll) or at the 60 s limit of one request, whichever comes first, so a hung read ends in the timeout refusal. The refusal names the 60 s request limit when that limit ended the read. After a wait the wrapper reads the PR head again, checks the spike marker again and refuses when the head changed. A failed run also triggers one PR re-read (with the same spike check and the same head-change refusal), so the `gate-evidence` status it is judged against is at least as new as the run read. A head that moves during any other run read (a successful, absent or timed-out read with no wait) triggers no re-read and no `head_changed` refusal. Every config load of `merge-pr` itself reads the `.devloops` and `.pi/dev-loop/defaults` layers from `origin/<baseRefName>` (through `readHeadDevloopsSource`), never from the invoking checkout, so a PR that changes a key `merge-pr` loads itself (`autonomy.humanMergeOnly`, the Copilot round cap and the merge authorization keys) merges under the base value (issue 3950). The evidence detector child (`detect-checkpoint-evidence.mjs`) receives `--base-ref-name` and reads both layers of its policy config from the same `origin/<baseRefName>`, so `gates.requireFanoutEvidence` and the light mode follow the base value. The first load reads the local `origin/<baseRefName>` as it is. An empty or blank `baseRefName` refuses with `configError: true` before any base read; the recovery is to confirm that the PR reports a base branch, then call `merge-pr` again. A failed base read refuses with `configError: true`; the recovery is `git fetch origin <baseRefName>` or a fix of the base `.devloops` or `.pi/dev-loop/defaults`, then call `merge-pr` again. The extension defaults come from the running toolchain. The wrapper reloads the config once, after the run-list resolution and the base fetch of item 13 (repeating the config-error and `humanMergeOnly` refusals), because the first read can last minutes without a wait and the reload then reads the freshly fetched base. A cancelled run never decides, because cancellation order follows concurrency-group join order. When no run is active, the newest non-cancelled completed run decides: a failing conclusion refuses, unless the head's `gate-evidence` commit status is `success`, in which case the check passes. Every failed-run, timeout and head-change refusal names one recovery, and the refusal reason and the `recovery` field of the refusal JSON carry that same text. For a failed run with a `gate-evidence` status the recovery is `scripts/github/reconcile-gate-evidence-status.mjs --repo <o/r> --pr <n>`, then call `merge-pr` again; when reconcile reports `evidence-not-satisfied-fail-closed`, run `merge-pr` with `--check` and fix the other failures it lists. For a failed run with no `gate-evidence` status (a failed status post), reconcile finds no run id and reports `no-run-to-refire`, so the recovery is `gh run rerun <run-id> --repo <o/r>`, then call `merge-pr` again. GitHub rejects a rerun of a `startup_failure` run, so with no `gate-evidence` status that conclusion uses the lost-run recovery (the "Recovery for a head that needs a new run" bullet below), which starts a new run with a gate-verdict event; with a status it uses the reconcile recovery above. An `action_required` conclusion with no `gate-evidence` status uses the run approval (`gh api -X POST repos/<o/r>/actions/runs/<run-id>/approve`) for a public-fork run and otherwise the lost-run recovery; with a status it uses the reconcile recovery above. A timeout (of the wait or of one run read) refuses naming the run id when one is known; the recovery is to wait and call `merge-pr` again, because GitHub rejects a rerun of an active run, and when no run id is known (the first read timed out) the recovery is to call `merge-pr` again. A head that changed during a wait or after a failed-run read refuses with the recovery to call `merge-pr` again and re-gate the new head. When every run is cancelled, none exists, or the repository has no `gate-evidence.yml` (the run-list read answers status 404), the check passes. The `gate_evidence` precondition reads the detected evidence, not the commit status. A run that concluded `success` can still have posted a failure status; branch protection blocks that status at the merge write. A 405 answer of the merge write is always a refusal, and the wrapper then reads the merge state again to choose the recovery (a moved base or head needs no read and names a new run): when the state cannot be read (the read fails or returns no merge state), the recovery is to run `merge-pr` again; when the state is `BLOCKED`, it is the same reconcile command (while the `gate-evidence` status is not green and the workflow exists); any other state names no recovery. Any other error of the run-list read fails closed with `ok` and `error` only (also under `--check`), with no `failures` or `recovery`. Limit: runs started by an `issue_comment` event carry the default-branch SHA, so a read by head SHA does not list them and the wrapper does not wait on them.
- Directly before the merge write the wrapper reads `mergeable` and `mergeStateStatus` again, because a token that may bypass a branch rule can merge past it through the REST merge. Only a clean state merges: `merge_state_blocked` (`BLOCKED`), `merge_state_behind` (`BEHIND`), `merge_state_conflict` and `merge_state_unreadable` (a failed or incomplete read, or `UNKNOWN`) each refuse with a recovery and no write. `merge_state_blocked` names the reconcile command while the `gate-evidence` status is not `success` and the repository has the Gate evidence workflow. A merge queue on the base branch is not read.
- The wrapper includes the `deferral_target_closing` precondition (item 17, ADR 3892, ADR 4122). It reads the comments of each same-repository closing issue whose PR body has a Non-goals reopen line naming it, so a later PR edit cannot undo the gate deferral release of a non-last slice silently. The refusal names the issue and its source. When the source is the PR body, the recovery is to replace the closing reference with `Refs #N [slice: <id>]` through `edit-pr.mjs` and run `merge-pr` again. For any other source, a manual issue link, the recovery is to remove the link and run `merge-pr` again. A Refs slice body passes, and so do a deferral comment from another PR and one from an untrusted author.
- `--check` is a read-only mode (issue #2500). It runs the full precondition set (a spike PR refuses at `spike_pr` alone, before the rest) and never merges or comments. Its one write is the hook diff file of item 18 under `tmp/hook-diffs/` of the main checkout. It prints `mergeClass` (`drain` or `escalated`), `approvalPath` (`standing_authorization`, `human_review` or `comment_marker`), outside signed Codex the exact `approveMergeLine` (`approve merge <headSha>`, with ` patch-id <patchId>` appended when the head contains `origin/<base>`) for `comment_marker`, `approvalMatch` (`head`, `patch_id` or `null`, next to `approvalVia`), `sizeClass`, and every failing precondition. It reads the Gate evidence runs once, never sleeps, and reports an active run, a failed newest non-cancelled run (unless the `gate-evidence` status is `success`), a read timeout and, after a failed-run read, a head change as `gate_evidence_run` entries next to the other failures. It exits 0 whenever the preconditions could be evaluated; `ok: false` carries the failures. A config load error still refuses `--check` with a nonzero exit and the stderr refusal JSON. `--human-approved-by` is optional with `--check`. Only the orchestrator runs this preflight. The merge boundary is the runtime guard above (`merge_owner_required`). The Bash gate writes no grant for a subagent call, so a subagent merge run is refused. The gate does not deny a command for naming the script (ADR 4533). `--check` needs no grant; a subagent does not run it (`WORKTREE-NONINTERACTIVE-FILE-OPS`). Without `--human-approved-by` the approval path assumes no approval exists, because the report cannot see approvals by other logins; the output carries `approverAssumed: true`. When gate evidence is unreadable or belongs to another head, `sizeClass` is `null`. When the evidence belongs to another head or lacks the size outcome or the T1 fact, `--check` reports `mergeClass`, `approvalPath` and `approveMergeLine` as `null`, and `mergeClass` stays `escalated` only for a stable release (detected, or `--stable-release`). A refused non-check run on an escalated PR carries the same `mergeClass`, `approvalPath`, `approveMergeLine` and `sizeClass` fields, except a `gate_evidence_run` refusal: it precedes classification and carries `failures` and `recovery` only, so run `--check` to get the approval fields.
- Under signed enforcement in Codex, `approveMergeLine` is always `null`. A verified marker still reports `approvalPath: "comment_marker"`. With no accepted approval, `approvalPath` is `null`. The report includes `codexRecovery` for missing merge approval, missing size approval without outstanding change requests, or gate evidence carrying the signed approval diagnostic. Outstanding change requests alone need resolution, so they do not trigger recovery. For an eligible drain, check for existing recorded standing authorization first. The capability checks apply only if fresh consent is needed.
- The approval gate reads only submitted reviews (`SUBMITTED_REVIEW_STATES`), through the same projection `detect-checkpoint-evidence` uses, so a later PENDING draft never shadows an earlier APPROVED review.
- After a confirmed merge the wrapper posts a merge record comment on the PR naming `approvalVia`, the approver login and the merged head SHA. The comment has no `approve merge` line. It is fail-soft: a failure changes neither `ok`, `merged` nor the exit code.
- The wrapper includes the `adr_tripwire` precondition: the ADR tripwire must pass at the PR head.
- The wrapper includes the `secret_scan` precondition: the lines the PR head adds over `origin/<baseRefName>` must hold no credential hit, or carry a same-line `secret-scan:allow <reason>` marker.
- The wrapper includes the `spike_pr` precondition: a PR body carrying the `dev-loops:spike-pr no-merge` marker line (ADR 0293) is refused first and alone, under `--check` too.
- Every merge passes `--human-approved-by <login>`, validated as a real GitHub login
  (not a bare boolean or free text) and stamped on the result and audit trail.
- **humanMergeOnly refuses the wrapper.** When `autonomy.humanMergeOnly` is set, merge is
  a human-only action: the wrapper refuses outright (the agent hands off, and does not run
  even the wrapper), regardless of any fresh approval. The read-only `--check` is the one
  exception: it reports the `human_merge_only` failure and exits 0.
- **Merge class.** A normal **drain** merge is satisfied by a recorded standing
  authorization OR a fresh operator approval. Config alone establishes no standing
  authorization (`autonomy.humanMergeOnly: false` authorizes nothing on its own): the
  orchestrator passes `--standing-authorization` only for a recorded standing authorization.
  During a drain the orchestrator merges one eligible PR at a time and reruns `--check` after each merge against the updated base before proceeding.
  Absent that flag, a drain merge also requires a fresh operator approval. A
  **stable-release** (detected, or `--stable-release`), **size-escalated** (`gates.size` outcome
  `escalate`/`block`), or **T1-touching** merge is escalated: a standing
  authorization does NOT satisfy it — a fresh per-merge operator approval is required.
  Under signed Claude enforcement, escalations require a signed Claude ask under `MERGE-ASK-APPROVAL` for comment approval. All independent checks still apply, including size approval when required.
- **Head-pinned.** The merge write carries the checked head SHA, so a push between the
  precondition reads and the merge fails closed. The gate-evidence head must also match the
  checked head, and CI-green excludes the separately-validated `gate-evidence` check.
- **Fresh per-merge approval** is verified against an agent-unforgeable, head-pinned
  record, in preference order: a genuine `APPROVED` review by `<login>` on the current
  head SHA (a Copilot/bot review never satisfies it), else a head-pinned operator comment
  marker `approve merge <headSha>` authored by `<login>`. The marker may carry a
  suffix, `approve merge <headSha> patch-id <patchId>`. When the PR head contains
  `origin/<base>` and no head-pinned record matches, a marker by `<login>` whose
  `<patchId>` equals the current patch-id also satisfies it, so a base-only head change (a base merge) keeps the approval (ADR 0279).
  On a machine that holds the hook key, a comment counts only with its harness record (`MERGE-ASK-APPROVAL`), so the operator answers the approval question instead of typing the line.
  The only supported source of the id is the `approveMergeLine` that `merge-pr --check` prints. The id is the
  first token of `git patch-id --verbatim` over a diff with pinned git options (the exact command is in ADR 0279; the diff also pins `core.precomposeunicode=false`).
  Whitespace and binary changes count. A change to the added or removed lines or to their three context lines changes the id.
  When the head does not contain the base, the wrapper computes no patch-id and only a
  head match counts. A review approval stays head-only. The result reports
  `approvalMatch` (`head`, `patch_id` or `null`). No agent writes that marker:
  every sanctioned comment writer refuses any body line that opens with `approve merge`, and the gate writers wrap it in a code span in reviewer text
  (`OPERATOR-OWNED-LINE`, no override; the registry and its other lines are in
  [Decision Record Contract](decision-record-contract.md)). The approval check fails closed
  on a stale (earlier-commit, different patch-id), agent/bot-authored, or wrong-login approval, and re-gates on
  every head bump that changes the patch-id. The Copilot `operator` disposition
  record that clears `copilot_convergence` follows the actor policy of
  `COPILOT-STATE-BODY-DISPOSITION-RECORD`: subagents never post it, the orchestrator posts it
  only through a comment wrapper with `--standing-authorization`, and the human may always post
  it (operator decision, 2026-10-09). The ask hook is also a writer: it posts the marker from an exact `Yes` to the Copilot disposition question (ADR 3300).
- **Stable-release safety.** The wrapper only merges the PR to its base. It NEVER tags
  or publishes and does NOT satisfy the operator-owned stable-release approval gate;
  a stable release only raises the approval requirement. The wrapper detects one without the flag when the root `package.json` version at the head has no prerelease suffix, and either that version or its `CHANGELOG.md` section differs from the merge base of the head and `origin/<base>`. A failed merge-base, or a failed read or parse of either file, also raises the class; an absent file, or a `package.json` without a version, does not. Limit: only a regular root `CHANGELOG.md` is compared, and only its `## <version>` or `## v<version>` headings.
- Raw `gh pr merge` is forbidden — see `RAW-GH-PR-MERGE-BYPASS` in
  [Anti-patterns](anti-patterns.md).

### Items 3 and 4 apply to every path, not just the dev-loop tooling

Items 3 and 4 (clean `draft_gate` / current-head `pre_approval_gate` verdicts) are
enforced two ways, and both must be closed for the precondition to hold in
practice:

- **Client-side:** the PreToolUse Bash hook blocks an ungated `gh pr ready` and denies a
  raw `gh pr merge` outright, and `merge-pr.mjs` calls `detect-checkpoint-evidence.mjs`
  before merging.
- **Server-side:** the `gate-evidence` status check (`.github/workflows/gate-evidence.yml`)
  re-runs the same verdict check with GitHub's own token for every non-draft PR. It always
  evaluates the DEFAULT BRANCH's detector (trusted code); the resolved PR head SHA is only
  the status target.
  - The refusal of an unreadable head angle layer source (`config_load_failed`) also reaches this
    check and `reconcile-gate-evidence-status.mjs`: both pass `--base-ref-name` and fetch the PR
    head. The strength comparison of base mandatory angles does not run there
    (`--skip-fanout-ledger-check`).
  - It is **pre-merge-only** (#1702). Triggers: PR
    opened/reopened, `ready_for_review`, `synchronize` on a ready PR (draft pushes stay
    skipped by the draft guard, ADR 0186), a submitted or edited review, a standalone review
    comment, and a created/edited PR issue comment that starts with the gate-comment marker
    (`### Gate review:`), the approve-merge marker (`approve merge `) or the carried-heads record marker (`<!-- dev-loops:carried-heads:v1`) from a trusted author (`OWNER`/`MEMBER`/`COLLABORATOR`), an edit that removes a leading `approve merge ` line, and the deletion of a comment whose body starts with `approve merge `. Only a first-line marker re-fires the workflow; a marker on a later line authorizes the merge without a re-fire, and the recovery is to re-run the `gate-evidence` workflow (ADR 3749). A new
    round's verdict review (`GATE-COMMENT-SINGLE-SURFACE`) fires
    `pull_request_review [submitted]`; a same-head in-place correction fires
    `pull_request_review [edited]`. The issue-comment arm covers only legacy verdicts and the zero-dep fallback poster.
  - A run always posts a **definitive** status (success/failure, never `pending`) as an
    explicit commit status on the resolved PR head SHA, never as the triggering job's own
    check-run. `not_established` (no clean verdict for the current head yet) is a
    fail-closed `failure` that the next verdict post re-fires to `success`.
  - The workflow has two jobs
    (`docs/decisions/0076-gate-evidence-reporter-split-always-settles-required-status.md`,
    amending 0043): `gate-evidence-runner` keeps `cancel-in-progress: true` and posts no
    status; the non-cancelling `gate-evidence-reporter` always settles the required status
    at the final head after a burst of review/comment events.
  - Recovery for a head that needs a new run (no run listed, only cancelled or successful runs, a `startup_failure` run, or an `action_required` run outside a public fork),
    only when the head has no `gate-evidence` status or reconcile reports `no-run-to-refire`; for a head with a `gate-evidence` status, run
    `reconcile-gate-evidence-status.mjs` first (see the stuck-status bullet below). Any other listed failed run uses the `gate_evidence_run` recovery above. When a correct verdict exists: re-run the round's
    verdict post with a corrected field (the in-place `PUT` fires `edited`), post the next
    round's verdict review, or, where the full toolchain is unavailable, use the zero-dep
    fallback poster's issue comment. An identical same-head rerun is a deliberate no-op and
    does not re-fire. `gh run rerun` replays the stale original event payload and is not a
    native re-fire path.
  - Stuck status at merge-readiness (issue #1935, ADR 0057): when a verdict-post re-fire
    was cancelled by `cancel-in-progress` or evaluated before the verdict was API-visible,
    the required status stays `failure` although a clean current-head verdict exists, and
    the merge stays `UNSTABLE`. The loop excludes `gate-evidence` from its CI wait
    (`LOOP_DERIVED_CI_CHECK_NAMES`), so nothing heals this automatically. Run
    `scripts/github/reconcile-gate-evidence-status.mjs --repo <o/r> --pr <n>`. It reads the
    evidence the way the check does (`detect-checkpoint-evidence --skip-fanout-ledger-check`)
    and, only when the evidence is satisfied but the status is stuck non-green, re-fires
    the run that posted the stale status (a workflow re-run through the REST API, id parsed from the status
    `target_url`). It never posts a status itself and re-fires nothing when the evidence is
    not satisfied. `merge-pr` waits for an in-flight run itself (`gate_evidence_run`), so a
    run that is merely still running needs no reconcile; call `merge-pr` again.
  - There is no `pull_request_review_thread` Actions trigger. A bare "Unresolve
    conversation" UI action with no review or comment does not re-fire the check; the next
    review or comment re-catches it.
  - The check closes the ready/merge bypass for direct API, web UI and raw `gh` calls
    outside the hook **once branch protection on `main` requires it**. Until then it
    reports at pre-merge/verdict points but does **not** block merge. When GitHub blocks the
    merge (state `BLOCKED` before the write, or on a second read after a 405 answer of the write) and the `gate-evidence`
    context is not `success`, the `merge-pr.mjs` error names the required check and this recovery.

### Required-context invariant: the status, never the job

<!-- rule: MERGE-PRECOND-REQUIRED-CONTEXT-IS-STATUS -->
`MERGE-PRECOND-REQUIRED-CONTEXT-IS-STATUS`: the `main` branch-protection
required status is the `gate-evidence` commit status and MUST NEVER be a
Gate-evidence job (any of `gate-evidence-runner`, `gate-evidence-reporter` or `head-declared-keys`). Superseded
runs of the runner and the reporter leave `cancelled` check-runs that drive `mergeStateStatus` to
`UNSTABLE`; the always-settling status keeps those cancellations from blocking a merge.
Only those two jobs have concurrency groups; `head-declared-keys` is never
superseded and a failed or cancelled run of it stays non-benign. An `UNSTABLE` whose only
non-success entries are superseded runner or reporter cancellations, with the `gate-evidence`
status `success`, is benign: `classifyBenignGateEvidenceUnstable`
(`@dev-loops/core/loop/copilot-ci-status`) labels it for `loop info`. No committed
branch-ruleset/config-audit surface exists yet; when one is added, it MUST assert the
required contexts include `gate-evidence` and exclude all three jobs.

The server-side check verifies the same visible verdict fields as the client-side
tooling, including the light-mode inline exception
([Gate coordinator fan-out rules](./gate-coordinator-fanout-contract.md#light-mode-inline-acceptance-under-threshold-micro-prs))
and the [review-proportionality non-overridable floors](./gate-coordinator-fanout-contract.md#review-proportionality-dispatch-plan-non-overridable-floors).
It recomputes the risk-path and size-outcome floors from the merge-base diff with plain
`git`/`check-size-budget.mjs` reads, so that re-verify runs even under
`--skip-fanout-ledger-check`. It does **not** re-verify the fan-out findings-log
ledger/provenance layer (`gates.requireFanoutEvidence` / `requireFanoutProvenance`),
which lives in a gitignored, machine-local `tmp/` file under the main worktree (#2315).
That layer remains client-side/self-reported-only.

`--skip-fanout-ledger-check` is a deliberate exception for that machine-local ledger
(`tmp/gate-findings/<slug>/pr-<n>/<gate>-<head>.json`); making CI read it is a non-goal.
The verdict-post refusal in `scripts/github/upsert-checkpoint-verdict.mjs` closes the
local write-skip: a `requireFanoutEvidence` `fanout_fanin` verdict post fails closed
unless the canonical durable ledger for the reviewed head already exists on disk, via
the SAME `ledgerExists` predicate the merge-time check uses.

### Angle pool and groups resolve from the PR HEAD; mandatory angles add the base floor

The ledger bytes are read from ANY checkout (`resolveLedgerCheckouts`: main plus every
worktree). The config sources of a valid fan-out are split per key:

- Each gate's mandatory angles are the union of the base set and the PR head set. The head
  `.devloops` cannot remove a base mandatory angle through `enabled: false` or by dropping
  `mandatory: true`. The extension defaults come from the running toolchain. The head angle layer
  takes `.pi/dev-loop/defaults` from the invoking checkout's disk. An entry disabled there removes
  the angle from the head set. With `--base-ref-name`, the base set stays unchanged. Without it,
  the entry also leaves the base set.
- The strength fields of a base mandatory angle come from the base: the persona, prompt (with the
  `developer-checklist` lines), gate scope, `model` and `tier`. With `--base-ref-name`, the merge
  check refuses a head angle layer that resolves one of them differently, and names the gate, the
  angle and the fields. The check also compares each angle in the head pool or under any head gate
  key whose name matches without case and without the `-delta-at-` suffix, unless the base pool of
  the gate holds or the base defines that exact name, with the same values. The refusal names each
  such name that differs. The check follows the base branch tip, so when the base
  changed the angle definition after the branch point, merge the base branch into the head and rerun
  the gate round.
  Without `--base-ref-name`, the check does not run. The
  recovery is to restore the base definition at the PR head `.devloops`, or align the invoking
  checkout's `.pi/dev-loop/defaults` with the base, then rerun the gate round at the new head. To
  change the definition of an angle that `.devloops` marks `mandatory: true`, first merge a PR that
  drops `mandatory: true` and keeps the base definition, then change the definition in a second PR.
  An angle that the toolchain's `extension-defaults.yaml` marks mandatory changes through a
  toolchain release. The check does not run under `--skip-fanout-ledger-check`.
- With `--base-ref-name`, an unreadable head angle layer source fails closed with
  `config_load_failed`. For an empty head SHA or a head commit that the invoking checkout cannot
  resolve, run `git fetch origin pull/<N>/head`, then call `merge-pr` again. For a `.devloops` at
  the head that cannot be read, fix it, push, then rerun the gate round. Without `--base-ref-name`,
  the angle layer falls back to the policy config.
- The angle pool and `gates.fanout.groups` come from the **PR HEAD commit's committed `.devloops`**.
- With `--base-ref-name`, gate activation (`required`), the `gates.fanout.sizeTiers` switch and
  the reviewer floor come from `origin/<baseRefName>`. Without one, they come from the invoking
  checkout.
- With `--base-ref-name` and `gates.requireFanoutProvenance: true` in the base config,
  `gates.fanout` has a base unit-count floor. The check resolves the ledger's angles with the head
  settings and with the base `gates.fanout.mode`, `groups` and `maxAnglesPerGroup`, cap-splits each
  unit at 5 angles and counts the units that hold a fresh angle. A lower head count fails a
  `fanout_fanin` gate. A head rename of a member of a base group can raise the base count, and the
  check then refuses the head. The recovery is to restore the base `gates.fanout` settings at the PR head,
  or align the invoking checkout's `.pi/dev-loop/defaults` with the base, then rerun the gate round.
  A change that lowers the unit count cannot merge through its own PR. The floor follows the base
  branch tip, so when the base changed `gates.fanout` after the branch point, merge the base branch
  into the head and rerun the gate round.
- Under the same two conditions, a base `gates.fanout.mode: per-angle` also refuses one reviewer for
  two fresh angles, even when the recorded dispatch units hold both. The recovery is to restore the
  base `gates.fanout.mode: per-angle` at the PR head, then rerun the gate round (per-angle mode skips
  single-wave packing).
- When the caller passes `--base-ref-name`, the detector reads the `.devloops` and
  `.pi/dev-loop/defaults` layers of its policy config (every key above except the head-sourced angle
  layer) from `origin/<baseRefName>`. A file that the base commit does not hold adds no layer. A
  base ref or base file that cannot be loaded fails closed with `config_load_failed`: run
  `git fetch origin <baseRefName>` or fix the base `.devloops` or `.pi/dev-loop/defaults`, then call
  `merge-pr` again. A `.devloops` or `.pi/dev-loop/defaults` file that the base tree lists but whose
  blob cannot be read, or a failed tree check, fails closed the same way and never reads as absent.
  The `gate-evidence` CI workflow and `reconcile-gate-evidence-status.mjs` also pass
  `--base-ref-name`, so a base file that does not load fails them with
  `config_load_failed` too. CI runs with `--skip-fanout-ledger-check` and does not enforce angle
  coverage. The base read ignores head-declared keys.
  Without `--base-ref-name` (direct detector runs and in-process callers that pass no base ref
  name), the policy config is the invoking checkout's config.
  The size budget takes `gates.size` and `classify` at the tip (not the merge base) of the anchored base ref that its diff uses, with or without `--base-ref-name` (ADR 4693). A base `.devloops` or
  `.pi/dev-loop/defaults` that cannot be read or does not load gives the size outcome `block`: fix the file on the base branch. A PR that repairs that file is refused too, so the operator puts the repair on the base branch directly (an operator commit or merge outside this path). For unknown keys only, integrate the base into the PR head or update dev-loops when a key is new, and delete a removed key on the base branch. A caller that passes a branch name then runs `git fetch origin <base>`.
  A caller without a base branch name (`detect-checkpoint-evidence.mjs` without `--base-ref-name`) passes the base commit id that the PR records, so for it the fix applies only after the PR head has integrated the fixed base.
- To rename or remove a base mandatory angle, use two steps. First, the PR keeps the old angle
  enabled in the head pool (it may drop `mandatory: true`) and its gate round covers the old
  angle. A PR that edits `.devloops` can fire the `config_source_touch` floor (light mode
  enabled), which discards an explicit `--angles` list. Add the `gate:full` label to the PR, then
  run `write-gate-context.mjs --angles` with a list that includes the old angle. Second, a
  follow-up PR removes or disables the old angle after the base no longer marks it mandatory.

`buildFanoutEnforcement` in `scripts/github/detect-checkpoint-evidence.mjs`
reads the head config via `git show <headSha>:.devloops` (same bare/`.yaml`/`.yml`/`.json` precedence as
the disk loader) and re-parses it with `loadDevLoopConfig`'s `devloopsOverride` option.
Extension defaults come from the running toolchain and `.pi/dev-loop/defaults` from the invoking
checkout's disk.
Without a base ref name, a head commit that is not resolvable locally makes resolution fall back
to the policy config. With a base ref name, it fails with `config_load_failed`. When the head `.devloops` fails
to parse/validate, `detect-checkpoint-evidence` fails closed with `config_load_failed`
(`CONFIG-LOAD-FAIL-CLOSED`) and `merge-pr` refuses through its `gate_evidence` precondition
with a refusal message that names `config_load_failed`. Neither uses a fallback. With a base ref
name, an invalid disk `.pi/dev-loop/defaults` also fails with `config_load_failed`: fix that file in
the invoking checkout and call `merge-pr` again. `merge-pr` fetches the
`head-declared-keys-<sha>` artifact for the current head through `fetch-head-declared-keys.mjs` and passes the
keys with the head SHA to the detector (ADR 0234), so a head key that the head schema declares passes; an empty
set keeps the `config_load_failed` refusal, which then names its recovery. A non-conformant
fan-out fails closed under either config.

### Evidence writes and `gh pr merge` MUST be separate tool calls (#1172)

The PreToolUse Bash gate evaluates `gh pr merge` **before** the Bash tool call executes, so a
compound command that writes gate evidence (the findings-log ledger,
`upsert-checkpoint-verdict`) and merges in the same call is blocked and the write never runs.
The block message names this case. Write, verify, then merge alone:

1. Write the gate evidence (findings-log ledger / checkpoint verdict) in its own Bash call.
2. Verify it landed (e.g. `ls tmp/gate-findings/<slug>/pr-<n>/`) in a separate call.
3. Run the sanctioned merge wrapper (`node <dev-loops-package-root>/scripts/github/merge-pr.mjs …`) alone, with no other
   command chained via `&&`/`;`/newline.

## Title markers

`findBlockingTitleMarkers` (`@dev-loops/core/loop/pr-title-markers`) enforces merge-blocking
title markers. `WIP` and `DRAFT` (case-insensitive) block only in one of four constructions:

- bracketed: `[WIP]`, `[draft]`
- parenthesized: `(wip)`, `(DRAFT)`
- colon-suffixed: `WIP: add feature`, `draft: new module`
- standalone (the entire title, nothing else): `WIP`, `draft`

Exemptions and anchoring:

- A hyphen, underscore, or space joining the marker into a compound noun is exempt from every
  construction: `draft-gate`, `draft_gate`, `draft gate`, `wip-branch`.
- The bracket/paren/colon opening delimiter must sit at the start of the title or right after
  whitespace, so `fix(draft): support x`, a path segment, a scoped label, `Fix bug,(draft)`
  and `Fix login(wip)` stay unflagged.
- The colon must close the tag (followed by whitespace or end-of-title), so `draft:latest`
  and `wip:branch` stay unflagged.
- A dash-set-off trailing tag (`Fix login flow — WIP`) stays unflagged.
- `DO NOT MERGE` (case-insensitive) and `🚧` match anywhere in the title. Only whitespace
  joins the words of `DO NOT MERGE`, so hyphen- or underscore-joined spellings such as
  `do-not-merge` or `do_not_merge` do not flag.

This is enforced at two points:

- At the **draft → ready-for-review** transition: `ready-for-review` refuses `gh pr ready` while the
  title carries a marker.
- At the **pre-approval gate boundary and final approval** (for non-draft PRs): the gate-coordination
  state (`detect-pr-gate-coordination-state.mjs`) returns `title_marker_blocked` so a PR un-drafted externally still cannot enter pre-approval or
  reach merge-ready with a marked title.

A marker is allowed only while the PR is still in draft; it must be removed before the PR leaves draft.

## Merge authorization

- Merge authorization MUST be explicit for the active issue/PR scope, OR supplied by a recorded standing authorization (below)
- `"Merge authorized if gates green"` is valid explicit authorization
- Implied approval from prior turns MUST NOT be treated as sufficient; only a recorded standing authorization carries across scopes

### Recorded standing authorization (ADR 0050)

An operator MAY record a standing merge authorization that applies to every PR whose
full gate pipeline passes: clean `draft_gate` and `pre_approval_gate` verdicts at the
current head, zero unresolved review threads, a green gate-evidence audit, and green CI (or the `merge.requireCi: false` waiver of item 2 in [Required before merge](#required-before-merge)).
A standing authorization is valid only when all of the following hold:

- the repo config sets `autonomy.humanMergeOnly: false` (the config alone authorizes nothing)
- the authorization is recorded in a durable artifact (an accepted decision record naming
  the condition), not only in a chat turn
- the gate pass is complete at the current head; a gate-incomplete PR stays unauthorized

This recorded authorization's current-head condition is stricter than the general
one-time draft transition rule in [PR Lifecycle Contract](pr-lifecycle-contract.md).
The detector accepting an older draft transition record does not establish this
standing authorization; if its condition is unmet, obtain fresh per-scope approval.

Absent a recorded standing authorization, the per-scope explicit rule above governs.
A standing authorization surfaces through the per-run authorization signal
`resolveEffectiveMergeAuthorized`, which satisfies sibling contracts that require
"explicit merge authorization for the active scope".

### `autonomy.humanMergeOnly` — fixed human-only merge (non-overridable)

When a repo sets `autonomy.humanMergeOnly: true` in `.devloops`, merge is a fixed
human action and this authorization step is **non-overridable**:

- `resolveAutonomyStopAt` always includes `merge`, even if `stopAt` is set to `[]`.
- The effective merge authorization fails closed: `resolveEffectiveMergeAuthorized`
  returns `false` regardless of the `mergeAuthorized` envelope flag or an explicit
  "merge" instruction. The lifecycle resolver therefore never advances to the merge
  state and parks at the `pre_approval_gate` human-merge handoff.
- The agent still runs the full mechanical pre-merge evidence check and reports
  merge-ready + gate evidence, then hands off to a human for the GitHub merge action
  (ADR 0007). The wrapper also refuses a human invocation while this config is set;
  do not hand off an unusable wrapper command or change the config to bypass it. Under `humanMergeOnly` the agent
  **never** performs the merge itself — not the wrapper and never a raw `gh pr merge`;
  merge is a human action.

### Size-budget merge gate (issue #1480)

An escalated or T1 PR (the `gates.size` outcome recorded on the `pre_approval_gate`
verdict — see [Checkpoint Verdict Comment Contract](./gate-review-comment-contract.md))
needs a **valid human approval** and **zero unresolved CHANGES_REQUESTED** before
merge, regardless of any standing merge authorization above. A Copilot-clean verdict
alone is never sufficient for these PRs.

- The pure decision (`resolveSizeBudgetHumanApprovalRequired`,
  `@dev-loops/core/loop/size-budget-merge-gate`) requires human approval when the
  recorded size-budget `outcome` is `escalate` or `block`, OR the PR touches the T1
  tier (a T1 file is in the diff). A plain `pass` outcome with no T1 slice carries no
  size-imposed requirement.
- "Valid human approval" is the shared, head-pinned resolver the `merge_approval` gate
  uses (`verifyFreshHumanApproval`, `@dev-loops/core/loop/merge-approval`; see the
  **Fresh per-merge approval** bullet above), fed in as `humanApprovalSatisfied`. It
  accepts only the designated approver (the `--human-approved-by <login>` passed to the
  merge wrapper): a genuine `APPROVED` review on the current head SHA, or, on the
  solo-owner path, a head-pinned `approve merge <headSha>` comment, or a
  `approve merge <sha> patch-id <patchId>` marker whose `<patchId>` equals the current
  patch-id when the head contains `origin/<base>` (ADR 0279), so a base-only refresh
  keeps it. Any other login, a Copilot/bot author, or a stale approval that matches
  neither the head nor the patch-id never satisfies it. On a machine that holds the hook
  key, an approve-merge comment counts only with its harness record (`MERGE-ASK-APPROVAL`),
  so the operator answers the approval question instead.
  `resolveHumanReviewDecision` (same module, `reviewDecision === "APPROVED"`) is only a
  fallback that has no production caller; the production `merge-pr.mjs` wiring
  (`evaluateMergePreconditions`) always uses the shared resolver.
- **Fail-closed**: absent or unreadable size-budget evidence (a `pre_approval_gate`
  verdict without the `**Size-budget outcome/T1 slice**` fields — see
  `detect-checkpoint-evidence.mjs`), an unreadable T1-touch signal, an unknown review
  decision, or a nonzero/unreadable unresolved-CHANGES_REQUESTED count all require
  human approval — never treated as a silent pass.
- `resolveLifecycleState` (`@dev-loops/core/loop/lifecycle-state`) consults this gate
  IN ADDITION TO `resolveEffectiveMergeAuthorized`: when it is required, the lifecycle
  parks at `pre_approval_gate` instead of advancing to `merge`, even under a standing
  authorization. The agent must not merge such a PR, including via the sanctioned
  wrapper, until valid human approval satisfies it, and it must never run a raw
  `gh pr merge`. `scripts/github/merge-pr.mjs` itself refuses (precondition
  `size_budget_human_approval`) until that approval is present.
- `GATE-COMMENT-SIZE-BUDGET-FIELDS` in the
  [Checkpoint Verdict Comment Contract](./gate-review-comment-contract.md) owns the
  populated size fields on a `pre_approval_gate` verdict. A pre-existing verdict posted
  before that field set existed reads back `sizeOutcome`/`sizeTouchesT1` as `null`, which
  fails closed per the bullet above.
- **This gate is also consulted LIVE on the authoritative pre-merge CI path**:
  `buildPreMergeGateCheck` in `scripts/github/detect-checkpoint-evidence.mjs`, which the
  `gate-evidence` required check and `merge-pr.mjs`'s gate-evidence probe both run, reads
  `preApprovalGateMarker.sizeOutcome`/`sizeTouchesT1` (as `touchesT1`) and records a
  pre-merge failure when `resolveSizeBudgetHumanApprovalRequired` requires human
  approval. With no single named approver on that surface, it tries
  `verifyFreshHumanApproval` for every distinct human login in the fetched
  reviews/comments, so the same two approval paths from any one of them satisfy it.

### `approval` — offer to assign a human at the handoff (opt-in)

When a repo sets `approval.enabled: true` in `.devloops`, the loop **offers** to route the
PR to a contributor at the `pre_approval_gate` / `waiting_for_merge_authorization` boundary.
Disabled by default; no candidate sourcing when disabled.

```yaml
approval:
  enabled: true
  candidatesFrom: [codeowners, recent-committers]
  assignees: [alice, bob]
```

At the handoff boundary, resolve and surface candidates:

```sh
node <dev-loops-package-root>/cli/index.mjs gate offer-human-handoff --repo <owner/name> --pr <number>
```

This prints the deduped, ordered candidate list (priority:
`assignees` > `codeowners` for the touched paths (last-match-wins) >
`recent-committers` to those paths, PR author/bots excluded). It assigns no one.

**OFFER-only — the operator confirms the assignee.** On confirmation, run:

```sh
node <dev-loops-package-root>/cli/index.mjs gate offer-human-handoff --repo <owner/name> --pr <number> \
  --assign <login> --request-review <login>
```

which runs `gh pr edit --add-assignee` / `--add-reviewer` for the confirmed
human(s).

The `--request-review` apply form runs whether or not `approval.enabled` is set. The orchestrator runs it after operator confirmation, and a subagent hands back the login.

## Post-merge

After a confirmed merge, `merge-pr.mjs` runs five steps itself and reports them under `postMerge`: the main-checkout fast-forward below, the branch-keyed worktree removal below, the deferral follow-up record, the board move to Done, and the repo's `postMerge.actions`. The deferral follow-up step (`postMerge.deferralFollowUp`, ADR 4122, ADR 4362) posts one comment on the release issue of the closing issue's milestone (the one open issue there titled `Release <milestone title>`) that holds the trusted deferral bullets on the closing issue since its newest trusted follow-up link comment, and posts the link comment on the closing issue. Before the post, it reads the comments of the release issue. When a trusted follow-up comment there holds the same source line (pull request and closing issue) and is newer than the newest link comment, the step posts only the link comment, so a second run records nothing twice. It creates no issue and no board item, and reports `{ ok, releaseIssue, comment, reason, recovery }`. It skips with a `recovery` when the closing issue has no milestone or the milestone holds no release issue or more than one. With `--operator-focus-file`, it drops each bullet whose fingerprint the file rejects (a `reject:` decision, ADR 4242); a `defer` decision keeps the bullet, and a merge without the flag records every bullet. It skips with a reason when no bullet remains, and the reason says so when the operator rejected every remaining bullet (no link comment is posted then). It also drops each bullet whose fingerprint a trusted `<!-- dev-loops:deferral-resolved -->` comment on the closing issue names, in the same window as the bullets (ADR 4137); when resolved records, alone or with rejects, empty the list, the reason reads `every remaining deferred finding on issue <N> is resolved or rejected by the operator`. A missing, unreadable or malformed focus file refuses the merge, also under `--check`, with the `gate check-operator-focus` recovery. On failure the step reports `ok: false` and the manual `recovery` (check that the release issue has no `<!-- dev-loops:deferral-follow-up -->` comment from this PR; only then post the bullets there with `scripts/github/comment-issue.mjs`, first line `<!-- dev-loops:deferral-follow-up -->`; in both cases post the link comment, first line `<!-- dev-loops:deferral-follow-up-link -->`); a release-issue comment posted before the failure stays, and the `recovery` then names it and asks only for the link comment. The board step moves the card of each same-repo closing issue, or of the PR when it closes none, to the Done column when a board is configured. A board failure is a skipped entry with its reason under `postMerge.board`, and the next `loop startup` self-heal or `queue reconcile` repeats the move from the merged state. Each step is fail-soft. All five skip with a reason when the main checkout's `origin` is not `--repo`. Run a step manually only as the fallback when its result reports a skip or an error. The actions step can run for up to `POST_MERGE_ACTIONS_TIMEOUT_MS` (900s). Give the command the highest tool timeout the harness allows; the Claude Code Bash tool maximum is 600s. `merge-pr.mjs` writes the stderr line `merge-pr: merged <repo>#<n> ...` before the steps run. A tool timeout after that line means the PR is merged. Rerun the actions step by hand with `scripts/loop/run-post-merge-actions.mjs --repo-root <main checkout> --pr <n>`.

- Fast-forward the main checkout's local `main` to `origin/main` (#1596): resolve the main (primary) checkout via `git worktree list` (first entry) from the current cwd, then run this guarded step-wise sync (best-effort, `|| true`), which merges only when the checkout is on `main` — never on a detached or off-`main` checkout:

  ```sh
  main=<main-checkout>
  ref="$(git -C "$main" fetch origin main && git -C "$main" rev-parse --symbolic-full-name HEAD)" \
    && [ "$ref" = refs/heads/main ] \
    && git -C "$main" merge --ff-only origin/main || true
  ```

  `--symbolic-full-name` is required (never `--abbrev-ref`, which `core.warnAmbiguousRefs` can rename to `heads/main` when a tag shares the branch's short name). `merge-pr.mjs` and the Pi `post-merge-update` hook run this same step-wise flow automatically (shared via `syncMainCheckout` in `packages/core/src/loop/main-checkout-ff.mts`); the command above makes it deterministic and copy-pasteable for the dev-loop's own merges. `--ff-only` refuses a diverged main without rewriting history — a diverged main checkout on `main` warns and continues, never blocking. Read-only gate scripts (`probe-ci-status.mjs`, `detect-copilot-loop-state.mjs`, …) run from the main checkout, so a stale local `main` made them execute pre-merge code (re-introducing the CI-wait stall every PR).
  - **`main_checkout_not_on_main` (a detached or non-`main` checkout):** after a successful fetch, a main checkout proven to be detached or on another named branch is never merged, switched, or reset — the flow only reads its ref (plus, for a detached checkout, a short SHA via `git -C <main-checkout> rev-parse --short HEAD`) and, once fetch succeeds, the post-fetch `HEAD..origin/main` behind count. It reports the stable diagnostic kind `main_checkout_not_on_main` at severity `error`, naming the absolute checkout path, the branch or `detached@<short-sha>`, and the decimal behind count. `merge-pr.mjs` returns the diagnostic in the `postMerge.fastForward` entry of its JSON result. Pi surfaces it via `ctx.ui.notify(message, "error")`, falling back to an stderr write when no UI is available. Persistence is session-only — the message lives in the merge-pr result or the Pi UI notification, never a file, GitHub comment, or dashboard entry. The action stays non-fatal; reconcile manually: preserve any local-only commits, then check out `main` and fast-forward it to `origin/main` yourself. A fetch failure, an unresolved worktree (`git worktree list` failed, was killed, or didn't parse — Pi falls back to the cwd repo root and still runs the sync there; a `not_on_main` result against that fallback checkout stays the generic warning instead of the error diagnostic, since the fallback may be a linked feature worktree rather than the true main checkout), an unreadable ref, a failed behind-count read, or a diverged `main` checkout all keep their existing best-effort warning/fallback behavior instead.
- Verify all main-push workflows are green at the merge commit (`docs/decisions/0050-agent-merge-on-full-gate-pass.md` names this a load-bearing post-merge duty): `node <dev-loops-package-root>/scripts/github/probe-ci-status.mjs --repo <owner/name> --commit <merge-commit-oid> --timeout <seconds>` is the sanctioned commit-scoped read — it combines the most-recent 100 GitHub Actions workflow runs for that commit (any failure → `failure`; a run still queued/in_progress, a completed run without a known conclusion, no run, or a list at the read limit (100) → `pending`; otherwise `success`; the loop's own `Gate evidence` runs are left out of the state and of `failedRuns`, while `runCount` counts every run read) and block-waits up to `--timeout` for the runs to settle. A full list stays full: when `runCount` is 100, read each required workflow with `node <dev-loops-package-root>/scripts/github/gh-read.mjs runs --repo <owner/name> --workflow <file> --commit <full sha>`. This replaces an ad hoc `gh run list --commit <oid>` + hand-rolled poll, which bypasses the standard `--jq`/`--silent` output contract.
- Remove merged worktree (canonical, `WORKTREE-CLEANUP`): `merge-pr.mjs` removes the linked worktree that has the merged head branch checked out at the merged head SHA. It also deletes the local head branch when no worktree has it checked out and its tip is the merged head SHA. The manual fallback, which deletes no branch, is `node <dev-loops-package-root>/scripts/loop/cleanup-worktree.mjs --repo-root <main> (--issue <n> | --pr <n> | --branch <name> [--head-sha <sha>])`.
  See [Worktree usage guidance](./worktree-guidance.md#post-merge-cleanup).
- Archive long-done queue items (NOT a cron): `node <dev-loops-package-root>/cli/index.mjs queue archive-done --repo <owner/name> || true`.
  It runs after a merge only when the repository declares it under `postMerge.actions`; otherwise run it by hand. It archives
  the Done-column cards whose issue or PR closed at least `queue.archiveOlderThanDays` (default `7d`) ago, and skips archived ones.
  Best-effort: `|| true` masks a board, config or API error, so a failure never blocks merge completion. It does not mask
  the action time limit (`timeoutMs`, default 120 seconds): clear a large backlog by hand first. See
  [Projects Queue Contract](./projects-queue-contract.md#archiving-completed-items).
- Clean up stale branches
- <!-- rule: MERGE-POSTMERGE-FULL-SHA-REPORT --> `MERGE-POSTMERGE-FULL-SHA-REPORT`: the merge report MUST name the full 40-hex merge commit SHA, never an abbreviated SHA.

## Ask-dialog approval (Claude Code)

<!-- rule: MERGE-ASK-APPROVAL -->
`MERGE-ASK-APPROVAL`: Parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`. Under Claude Code, an operator's yes answer in the ask dialog counts as the per-merge approval of an escalated or stable-release merge. The orchestrator asks one question with the exact text `Approve merge of <owner/name> PR #<n> at head <40-hex> with patch-id <40-hex>?` (the hook records only a question that equals this template exactly, with a positive safe-integer PR number and no `.` or `..` slug segment) (the ` with patch-id <40-hex>` part is left out when `merge-pr.mjs --check` prints no patch-id, because the head lacks the base tip; the record and the posted line then carry the head only), the options exactly `Yes` (description exactly `Approve this merge`) and `No` (description exactly `Do not merge`) with no other field such as a preview, and single select. Only the answer exactly `Yes` counts. Before the question, the orchestrator posts the teaser that the `MERGE-ASK-APPROVAL` paragraph of the [main-agent contract](./main-agent-contract.md) lists, and the teaser never goes into the question, an option or a preview field. The PostToolUse `AskUserQuestion` hook (`.claude/hooks/post-tool-use-ask-approval.mjs`) reads the answer. A question that names a merge for a PR but does not equal the template (a near miss) records nothing, and the hook replies with the template and the ask-again recovery. On a yes it writes a record (repo, PR, head SHA, patch-id, question, answer, time, session) outside every checkout, signed with an HMAC key the harness holds (ADR 0315). It then posts `approve merge <head> patch-id <id>` plus a marker line `<!-- dev-loops:ask-approval id=<record-id> -->` on the PR. Once this machine holds the hook key, `merge-pr.mjs` accepts an approve-merge comment only when a signed record for the same repo, PR, head and patch-id exists and the head or the patch-id equals the current one. This holds for a comment the operator types by hand too. On a machine with the hook key only the hook-posted line counts. Any other approve-merge comment is dropped and the refusal names the recovery: ask the approval question again with the current facts. A key or directory problem (wrong size, loose mode, symlink, unreadable) has its own refusal: the operator removes `<approval directory>/.key` for a wrong-size, symlinked or foreign-owned key, or removes the group and other bits from the key and sets the directory to 0700 for a loose mode, then answers again, or the merge runs where the verifier can read the approval directory. Only an absent key file (ENOENT) counts as no key. Without the key (Pi and other harnesses) every reader accepts an unmarked operator comment as today and treats a hook-marked comment as a plain line (the CI gate-evidence runner never holds the key, so the hook-posted approval turns its status green). A Pi session on a machine that also holds the key is refused the same way; its recovery is an APPROVED review on the current head, or running the merge under Claude Code. The record check accepts a record only when its signed question parses as the merge approval question (domain separation, ADR 4213): the approval directory also holds the signed round-grant records of `GATE-EXEC-CAP-BRAKES`, and a marked comment that cites one is refused, whatever head its line names. A merge approval record grants no gate round, because its question fails the grant question parse. The directory holds a third record kind, the signed light-track grant of `GATE-EXEC-PROPORTIONALITY` (ADR 4190). The orchestrator asks it with the exact text `Approve light track for <owner/name> issue #<n>?` or `Approve light track for <owner/name> PR #<n>?`, the options exactly `Yes` (description exactly `Approve the light track`) and `No` (description exactly `Do not approve`) with no other field, and single select. On an exact yes the same hook writes a record with no head and no patch-id for an open target (an issue number that is a PR records nothing) and posts the two-line audit comment on the target: `approve light-track <owner/name> issue #<n>` (or `PR #<n>`), then the marker `<!-- dev-loops:ask-approval kind=light-track -->`. The marker names no record id, and the hook output never prints one. A light-track record is no merge approval, because its question fails the merge question parse, and a merge approval record is no light-track grant. A light-track grant never counts as the operator approval of an escalated size class. The directory also holds the signed approval of a PR's hook diff (`HOOK-DIFF-ASK-APPROVAL`, below). The same record check runs in every reader of the approval line: `merge-pr.mjs`, the standing-authorization ready gate (`_policy-change-approval.mjs`) and the pre-merge gate check (`anyFreshHumanApproval` in `detect-checkpoint-evidence.mjs`). `.claude/hooks/pre-tool-use-approval-guard.mjs` denies the agent tool calls it can judge that read, write or name the record directory or the record signing functions (`writeApprovalRecord`, `createApprovalHmacKey`, `loadApprovalHmacKey`), matched as whole identifiers (a consumer's own `loadKey` or `createKey` passes), and a tool_input with more than 10000 nodes (the whole argument tree is scanned, object keys included, so ordinary nested MCP payloads pass). A hit on a path in the record directory or its parent ends with the `stop: escalate` marker, because a Read of it is denied again. A name-only hit ends with the `MERGE_ASK_APPROVAL_NAME_HIT` policy-hook line, which names the Read tool as the compliant form. The scan skips the string values under the keys `content`, `new_string`, `old_string`, `new_source` and `description`, at any depth and for every tool, MCP tools included. The PreToolUse `AskUserQuestion` guard (`.claude/hooks/pre-tool-use-ask-answers-guard.mjs`) denies a call that carries a non-empty `answers` map next to an approval question, a round-grant question, a light-track question, a Copilot disposition question, a hook diff question, a start question or a filing question, because the post hook trusts `tool_response.answers` as the operator's answer and no model-supplied answer may reach it in any mode. In this repository the project `.claude/settings.json` adds permission denies and a sandbox read deny (the sandbox deny applies only when the sandbox is enabled). A plugin consumer gets the guard hook alone, because a plugin `settings.json` does not carry `permissions` or `sandbox` entries into a consumer project. The consumer adds `Read`, `Edit`, `Write` and `NotebookEdit` denies on `~/.config/dev-loops/merge-approvals/**` (and the sandbox `denyRead` entry `~/.config/dev-loops/merge-approvals`) to its own project settings for the second layer. A process that bypasses the hooks can still read the key (ADR 0315 lists the limits). The raw comment write deny and the comment writers (`OPERATOR-OWNED-LINE`) keep agents from posting the line. Only the hook posts it. Decision: ADR 0315 (`docs/decisions/0315-ask-dialog-merge-approval-record.md`).

<!-- rule: HOOK-DIFF-ASK-APPROVAL -->
`HOOK-DIFF-ASK-APPROVAL`: Parent: `MERGE-ASK-APPROVAL`. The operator approves the complete final hook diff of a PR once, before the merge (item 18, `operator_path_commit`). The question is exactly `Approve hook diff of <owner/name> PR #<n> in tmp/hook-diffs/<64-hex>.diff?`, with the options `Yes` (description `Approve this hook diff`) and `No` (description `Do not approve`) with no other field, and single select. The 64 hex digits are the sha256 of the diff bytes. The refusal of `operator_path_commit` prints the filled question and writes the diff file. On an exact `Yes` the PostToolUse ask hook checks that the named file of the main checkout hashes to the digest in its name and writes one signed record with no head and no patch-id (ADR 0315). It posts no comment. A missing, unreadable or changed file, a `No`, any other answer or option set and a question that differs from the template record nothing. The answers guard denies a pre-filled `answers` map next to this question. Approval grants no authority over settings, protections, force pushes, merges or releases. Time of the question: the orchestrator asks when every failure that `merge-pr.mjs --check` reports is `operator_path_commit` or one that the operator's merge approval clears (`merge_approval`, `size_budget_human_approval` and the size approval entry of `gate_evidence`). The gates have then passed, so the diff is final. While `base_not_integrated` is reported, the orchestrator asks nothing until the base is merged into the branch. Orchestrator steps: tell the operator to open the diff file, then ask the printed question once in its own `AskUserQuestion` call. When the hook reports a record, run the merge wrapper again. On a `No` or a decline in other words, report the blocker once and do not ask again. Do the same when the hook gives no outcome, or reports that asking again cannot help (missing capability). After any other answer or hook report that records nothing (a missing or changed file included), run `merge-pr.mjs --check` again and ask the new question once. Without the ask dialog (Pi, Codex), a machine without the hook key accepts a fresh operator approval of the merge, and a machine with the key needs the record from a Claude Code session (ADR 4223). Lanes commit hook files with their change and never wait for this approval (`WORKTREE-NONINTERACTIVE-FILE-OPS`). Decision: ADR 4086 (`docs/decisions/4086-one-hook-diff-approval-per-pr.md`). The same hook writes one more signed record kind for the start and filing questions of `ARTIFACT-TRIAGE-START-ORDER` in [artifact authority](artifact-authority-contract.md#triage-and-start-order). Such a record is no merge approval: `merge-pr.mjs` refuses a comment that cites it.

## Cross-references

- [Confirmation rules](confirmation-rules.md)
- [Validation policy](validation-policy.md)
- [Stop conditions](stop-conditions.md)
- [PR Lifecycle Contract](pr-lifecycle-contract.md)
- [Checkpoint Verdict Comment Contract](./gate-review-comment-contract.md) — `GATE-COMMENT-VERDICT-VALUES`
- [Gate review sub-loop contract](./gate-review-sub-loop-contract.md) — `GATE-REVIEW-COMMENT-TRUST`: the unresolved-thread blocker counts trusted threads only
- [Contract style guide](contract-style-guide.md)
