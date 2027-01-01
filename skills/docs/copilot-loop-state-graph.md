# Copilot Loop State Graph

Canonical owner for the async Copilot review/fix loop state machine.

## Overview

The machine maps observable PR/GitHub/worktree facts (the **snapshot**) to exactly one **current state**, its **allowed next transitions**, and a **recommended next action**. [PR Lifecycle Contract](./pr-lifecycle-contract.md) defines the lifecycle that consumes it. Implementation:

- **Pure logic**: `packages/core/src/loop/copilot-loop-state.mts` — state constants, transition table, `normalizeSnapshot`, `interpretLoopState`
- **CLI**: `scripts/loop/detect-copilot-loop-state.mjs` — auto-detect or `--input` snapshot interpretation

## State Definitions

| State | Meaning |
|---|---|
| `no_pr` | No open PR exists for the current work |
| `pr_draft` | PR exists but is in draft state |
| `pr_ready_no_feedback` | PR is ready-for-review; no Copilot review requested or received yet |
| `waiting_for_copilot_review` | Copilot review is still active for the current head via `requested_reviewers`, an immediately confirmed request, or a pending current-head review; waiting for the current-head review-request lifecycle to settle |
| `unresolved_feedback_present` | Unresolved review threads exist that require fix and/or reply/resolve |
| `already_fixed_needs_reply_resolve` | Agent has applied a fix; threads still need reply/resolve on GitHub before re-request |
| `ready_to_rerequest_review` | All threads resolved; Copilot has reviewed at least once; only re-request once the updated head is green or credibly green |
| `review_request_unavailable` | Copilot review request returned `unavailable` and no observable in-progress review evidence exists; must stop/report |
| `copilot_unavailable` | Copilot accepted review requests that never became observable (no requested reviewer, timeline event or review). `copilotRequestNotObservable` is set from the durable per-head record that `request-copilot-review.mjs` (one count per unobservable request) writes under `tmp/copilot-loop/` of the main checkout (the same file from every linked worktree); the count reaches 2 on the head. The wrapper then returns status `copilot_unavailable`, which `applyConfirmedReviewRequest` maps to this fact. The state carries `copilotUnavailableReason: "request_not_observable"`, gate coordination allows the pre-approval gate and the evidence notes that Copilot was unavailable. A request that becomes observable (status `requested` or a Copilot review) takes the normal round routing. A push that only merges the base into the recorded head keeps the record when the `carry_verdict` predicate (`fixerEmitCarryAccepts`) accepts it. Any other push resets the record |
| <!-- term: state:waiting_for_ci --> `waiting_for_ci` | CI checks are in progress or no usable CI readiness signal exists yet; wait before proceeding |
| `blocked_needs_user_decision` | Unexpected failure (CI failure, bad request result); requires user decision |
| `done` | Canonical snapshot state; for a merged or closed PR, report completion without entering gates. This state is distinct from the handoff's `loopDisposition: "done"`, which can end only the Copilot sub-loop for an open PR |
| <!-- term: state:internal_tooling_direct_gate --> `internal_tooling_direct_gate` | Internal-tooling-only PR; Copilot external review is skipped and the loop proceeds to fresh gate coordination. Externally assigned by the routing layer, never derived from a snapshot by `interpretLoopState` — no snapshot field drives it |

The round-cap/low-signal heuristics in `copilot-loop-state.mts` (`NEXT_ACTIONS`/`isCopilotRoundCapReached`) own three more terminal states and their entry conditions: `low_signal_converged`, `round_cap_reached`, `round_cap_clean_fallback`.

A draft or ready PR that is assigned to Copilot gets no `draftStart` and no `readyStart` from startup, so the follow-up stops. When the coding agent has finished, the operator lets the session remove the assignment with `node <dev-loops-package-root>/scripts/github/edit-pr.mjs --repo <owner/name> --pr <number> --remove-assignee copilot-swe-agent`. Then `loop startup --pr <number> --claim` gives `draftStart` for a draft and `readyStart` for a ready PR.

## Required transitions

Terminal states with no outgoing transitions: `no_pr`, `review_request_unavailable`,
`blocked_needs_user_decision`, `done`, `low_signal_converged`, `round_cap_reached`,
`round_cap_clean_fallback`, `copilot_unavailable`.

- `pr_draft` -> `pr_ready_no_feedback`
  - move PR from draft to ready
- `pr_ready_no_feedback` -> `waiting_for_copilot_review`
  - request Copilot review
- `waiting_for_copilot_review` -> `unresolved_feedback_present`
  - Copilot reviewed; unresolved threads exist
- `waiting_for_copilot_review` -> `ready_to_rerequest_review`
  - Copilot reviewed; all threads resolved
- `waiting_for_copilot_review` -> `waiting_for_ci`
  - CI checks are running or have not materialized yet
- `unresolved_feedback_present` -> `already_fixed_needs_reply_resolve`
  - agent applied fix; threads still open on GitHub
- `unresolved_feedback_present` -> `unresolved_feedback_present`
  - iterative: address one thread at a time
- `already_fixed_needs_reply_resolve` -> `ready_to_rerequest_review`
  - all threads replied to and resolved
- `ready_to_rerequest_review` -> `waiting_for_copilot_review`
  - re-request another Copilot pass
- `ready_to_rerequest_review` -> `review_request_unavailable`
  - re-request failed with unavailable
- `ready_to_rerequest_review` -> `done`
  - agent decides the Copilot sub-loop is complete; an open PR reports this as `loopDisposition`, not canonical `done`
- `waiting_for_ci` -> `pr_ready_no_feedback`
  - CI passed; no review yet
- `waiting_for_ci` -> `ready_to_rerequest_review`
  - CI passed; Copilot has reviewed before
- `waiting_for_ci` -> `blocked_needs_user_decision`
  - CI failed
- `internal_tooling_direct_gate` -> `done`
  - internal-tooling PR skips Copilot review and proceeds to fresh gate coordination

## Snapshot Schema

| Field | Type | Description |
|---|---|---|
| `prExists` | `boolean` | Whether a PR was found |
| `prNumber` | `number \| null` | PR number if `prExists`, otherwise `null` |
| `prDraft` | `boolean` | Whether the PR is in draft state |
| `prMerged` | `boolean` | Whether the PR has been merged |
| `prClosed` | `boolean` | Whether the PR was closed without merge |
| `copilotReviewRequestStatus` | `"requested" \| "already-requested" \| "unavailable" \| "none" \| "failed"` | Current known Copilot review-request state |
| `copilotReviewPresent` | `boolean` | Whether at least one Copilot review exists on the PR |
| `copilotReviewOnCurrentHead` | `boolean` | Whether a submitted (non-PENDING) Copilot review exists for the current head commit; this proves review activity exists for the head, but an active `requested` / `already-requested` request still keeps the wait open until the request state settles |
| `unresolvedThreadCount` | `number` | Total unresolved review-thread count |
| `actionableThreadCount` | `number` | Unresolved threads with non-bot actionable comments |
| `copilotBodyFeedbackUnresolved` | `boolean` | Whether the latest current-head Copilot review carries an unresolved BODY-level finding (a `CHANGES_REQUESTED` review, or a `COMMENTED` review whose body signals "Changes recommended"), independent of inline threads. Unioned with `unresolvedThreadCount` so a body-only finding with zero inline threads still routes to unresolved feedback. A trusted disposition record for the current head clears it (`COPILOT-STATE-BODY-DISPOSITION-RECORD`) |
| `copilotPriorHeadBodyFeedbackUnresolved` | `boolean` | Whether the latest Copilot review sits on an earlier head and is a body-only changes-recommended or unrecognized review (no thread of its own) that no trusted disposition record names (`COPILOT-STATE-BODY-DISPOSITION-RECORD`). At the round cap it blocks `round_cap_clean_fallback` in `detect-copilot-loop-state.mjs`, `request-copilot-review.mjs` and `merge-pr.mjs`; gate coordination routes it to the judge instead (`GATE-EXEC-COPILOT-BODY-TO-JUDGE`). Below the cap, with a submitted current-head review, it routes to `blocked_needs_user_decision` (rule 9) |
| `copilotErrorReviewCountOnCurrentHead` | `number` | Copilot error reviews on the current head (`review_error`, ADR 0114). Callers pass `summarizeCopilotReviews(...).errorReviewCountOnCurrentHead`, which excludes reviews before a draft-gate reset. When a caller omits it, `buildSnapshotFromPrFacts` counts over the unfiltered `prData.reviews` |
| `copilotRequestNotObservable` | `boolean` | True when the per-head unobservable-request record reaches 2 unobservable requests on the current head (or on an earlier head that the current head only merges the base into, accepted by `fixerEmitCarryAccepts`); the interpreter reports `copilot_unavailable` only under the full predicate in rule 5 |
| `ciStatus` | `"success" \| "failure" \| "pending" \| "none"` | Current CI check rollup; `none` means no usable CI readiness signal yet and is not treated as green |
| `agentFixStatus` | `"applied" \| null` | Agent-provided: `"applied"` when code has been fixed |

### Review request status values

| Value | Meaning |
|---|---|
| `requested` | Copilot is currently in `requested_reviewers`, whether detected directly or immediately after a successful request; also set when a PENDING Copilot review for the current head commit is detected as observable in-progress evidence |
| `already-requested` | A caller with prior request-attempt context knows Copilot review was already observably in progress before or after that attempt (for example: `requested_reviewers`, a PENDING review for the current head commit, or post-failure verification after a rejected request) |
| `unavailable` | GitHub rejected the request (Copilot review not enabled, not a collaborator, etc.) **and** no observable in-progress review evidence was found |
| `none` | Copilot is not currently requested and there is no stronger request-attempt result to inject |
| `failed` | A prior request attempt failed unexpectedly |

### Agent judgment boundary

The `agentFixStatus` field is the only explicit agent input to the state machine.

The machine detects all other fields from observable GitHub/git facts. Agent decisions that are **not** encoded in the snapshot (and remain in the agent layer):

- Whether a comment should be accepted, deferred, or disagreed with
- Whether the code is already fixed (→ sets `agentFixStatus: "applied"`)
- What the narrowest valid fix is
- Whether another Copilot pass is actually desired (→ triggers re-request or selects `done`)

## Interpretation Rules (ordered)

The interpreter applies rules in priority order. The first matching rule wins.

1. `prExists === false` → `no_pr`
2. `prMerged || prClosed` → `done`
3. `prDraft` → `pr_draft`
4. `copilotReviewRequestStatus === "unavailable"` → `review_request_unavailable`
   *(only reached when no in-progress evidence was found; see [`unavailable` stops the loop only when no in-progress evidence exists](#unavailable-stops-the-loop-only-when-no-in-progress-evidence-exists))*
5. `copilotReviewRequestStatus === "failed"` → `blocked_needs_user_decision`
   `copilotRequestNotObservable && copilotReviewRequestStatus === "none" && !copilotReviewOnCurrentHead && unresolvedThreadCount === 0 && !copilotBodyFeedbackUnresolved && !copilotPriorHeadBodyFeedbackUnresolved` → `copilot_unavailable` (checked in the same chain, before rule 6)
6. `(unresolvedThreadCount > 0 || copilotBodyFeedbackUnresolved) && agentFixStatus === "applied"` → `already_fixed_needs_reply_resolve`
7. `unresolvedThreadCount > 0 || copilotBodyFeedbackUnresolved` → `unresolved_feedback_present`
   *(Unresolved feedback always takes priority over any wait/watch path. A body-only Copilot finding — `copilotBodyFeedbackUnresolved` true with zero inline threads — routes here too, and likewise keeps the round-cap `cleanThreads` check and `ready_to_rerequest_review` clean-convergence from treating the head as clean)*
8. `copilotReviewRequestStatus === "requested" || copilotReviewRequestStatus === "already-requested"` → `waiting_for_copilot_review`
   *(A current-head Copilot review request is still active or pending; the wait is not concluded until that request status settles, even when a submitted current-head review is already visible.)*
9. `copilotReviewPresent && (ciStatus === "failure" || (copilotReviewOnCurrentHead && copilotPriorHeadBodyFeedbackUnresolved))` → `blocked_needs_user_decision`
   *(The second clause: a later body-only finding on an earlier commit outranks a clean current-head review. A re-request stops at the same-head clean suppression, so the loop reports blocked. The operator clears it with the marker form in COPILOT-STATE-BODY-DISPOSITION-RECORD. Gate coordination reports the exact `markerLine` and the ask-dialog `question` in `copilotBodyDispositionRequired`. The CI opt-out below does not skip this clause.)*
10. `copilotReviewPresent && (ciStatus === "pending" || ciStatus === "none")` → `waiting_for_ci`
11. `copilotReviewPresent` → `ready_to_rerequest_review`
12. `ciStatus === "failure"` → `blocked_needs_user_decision`
13. `ciStatus === "pending" || ciStatus === "none"` → `waiting_for_ci`
14. Default → `pr_ready_no_feedback`

Copilot error review (ADR 0114). A `COMMENTED` Copilot review whose body has no `### ` disposition header and starts with `Copilot encountered an error` or `Copilot was unable to review this pull request` classifies as `review_error`. It is not a submitted Copilot review for the latest-review rule, the converged predicate (`COPILOT-STATE-CARRIED-CONVERGENCE`), the round count or the current-head facts. It still counts for `copilotReviewPresent`. Between rules 8 and 9, `!copilotReviewOnCurrentHead && copilotErrorReviewCountOnCurrentHead >= 2` routes to `blocked_needs_user_decision`. With one error review the normal routing applies, `sameHeadCleanConverged` stays false, and the request tool makes one same-head re-request.

> **Pre-approval CI opt-out (#1337).** Rules 9/10/12/13 above are gated by `refinementConfig.preApprovalRequireCi` (default `true`). When a repo sets `gates.preApproval.requireCi: false`, a non-draft PR (already past the draft gate) treats a `failure`/`pending`/`none` CI verdict as non-blocking. The opt-out skips only the CI clauses of these four rules, so routing falls through to `ready_to_rerequest_review` (rule 11) / `pr_ready_no_feedback` (rule 14). Rule 9's prior-head body-feedback clause is not a CI clause. It still applies under the opt-out and still routes to `blocked_needs_user_decision`. The draft-gate CI path is unaffected (a draft PR short-circuits to `pr_draft` before these rules).

When rule 11 yields `ready_to_rerequest_review`, the interpreter also emits two behavioral indicators:

- Automatic re-request eligibility — available only when a meaningful remediation event has occurred since the last Copilot review basis (deterministically: there is no submitted Copilot review on the current head).
- Clean convergence on current head — when the current head already has a clean submitted Copilot review and no unresolved threads remain, automatic same-head re-request is suppressed.

## Key Behavioral Guarantees

### Unresolved feedback always routes to fix/reply-resolve — never to wait

<!-- rule: COPILOT-STATE-UNRESOLVED-PRIORITY -->
`COPILOT-STATE-UNRESOLVED-PRIORITY`: Rules 6 and 7 MUST check `unresolvedThreadCount > 0` before checking review-request status (rule 8); even while Copilot is currently in `requested_reviewers`, unresolved threads from a prior review MUST take priority and route the loop into fix/reply-resolve work.

### Active current-head request state keeps the wait open

<!-- rule: COPILOT-STATE-ACTIVE-REQUEST-WAIT -->
`COPILOT-STATE-ACTIVE-REQUEST-WAIT`: Rule 8 MUST route to `waiting_for_copilot_review` whenever the effective request status is `requested` or `already-requested`. A submitted (non-PENDING) Copilot review on the current head is necessary evidence for clean convergence, but it is not sufficient while the request remains active. `resolveCopilotReviewRequestStatus` in `scripts/loop/_copilot-review-request-status.mjs` is the single derivation path for `copilotReviewRequestStatus` across `detect-copilot-loop-state.mjs`, `detect-pr-gate-coordination-state.mjs`, and `request-copilot-review.mjs` (issue #1588). When Copilot is listed in `requested_reviewers` AND a submitted current-head review exists with no PENDING review, it compares the latest `review_requested` timeline event with the latest submitted review: a newer request stays `requested`; an older request settles to `none`. When the timeline is unavailable, the derivation fails closed to `requested`. The loop falls through to rule 9+ only after the current-head request status settles to `none` or another non-active terminal status.

### Automatic same-head re-request suppression after clean convergence

When the current head already has a submitted Copilot review, the unresolved thread count is 0, and CI is not in a blocked wait/failure state, automatic re-request is suppressed for that head. It becomes eligible again only on a newer head without a submitted Copilot review. The direct request helper also suppresses same-head clean re-requests; `--force-rerequest-review` bypasses only the round cap and still requires new commits since the last Copilot review, below the cap as well as at it.

Clean convergence is the behavioral indicator `sameHeadCleanConverged`, emitted while the state remains `ready_to_rerequest_review`; it is not a transition. The gate-coordination layer consumes it, with the settled request status above, to grant `RUN_PRE_APPROVAL_GATE` (#1588).

### Carried convergence after a post-convergence head bump

<!-- rule: COPILOT-STATE-CARRIED-CONVERGENCE -->
`COPILOT-STATE-CARRIED-CONVERGENCE`: A head without its own Copilot review MUST carry the latest converged Copilot review forward only when all of these hold: no Copilot review request is outstanding; the latest submitted Copilot review is on an earlier head; zero review threads are unresolved; and that review is not a body-only changes-recommended or unrecognized review, unless it opened at least one thread of its own (attributed through the thread's root comment `pullRequestReview.id`; a thread without that attribution never counts) or a trusted disposition record (`COPILOT-STATE-BODY-DISPOSITION-RECORD`) names that review for the current head. A body-only `🔵` review carries without a record, as at the merge gate. A review without a disposition header carries without a record, unless its body states that Copilot reviewed no files (for example "wasn't able to review any files"). That review classifies as `unrecognized` (ADR 0237). On the current head, a zero-file review reads as unresolved body feedback (`unresolved_feedback_present`, no re-request) until an `operator` disposition record for that head or a new head clears it. The latest review always decides: an earlier converged review never holds against a later Copilot review. The rule is converged-once (ADR 0090): the delta since the latest review is not checked, and the loop MUST NOT open a new Copilot cycle on a carried head: `request-copilot-review.mjs` returns `suppressed_post_convergence` for a converged review, including at the cap and under `--force-rerequest-review`, and neither the detector nor `copilot-pr-handoff.mjs` reopens the cycle at the round cap. `request-copilot-review.mjs`, `detect-pr-gate-coordination-state.mjs`, `copilot-pr-handoff.mjs`, and `merge-pr.mjs` MUST decide this through the one shared predicate in `scripts/loop/_copilot-convergence-carry.mjs`. The request tool never re-requests on a head the detector reports as carried, and the detector never reports carried on a head where the request tool would re-request. The detector feeds the result to the evaluator as `postConvergenceReviewSuppressed` and emits it as `carriedConvergence` (`source` `converged_once` or `marker`, `sourceReviewId`, `sourceHeadSha`, `reason`, `bodyDisposition`; `null` when not carried). Any unresolved thread MUST re-open the Copilot round. The operator suppression marker written by `withdraw-copilot-review-request.mjs` MUST be honored only under the request-status, thread, docs-only or integrate-only delta, and body-only checks. `merge-pr.mjs` MUST grant `converged_once` through the same predicate, and its merge result names the carried review as `copilotCarriedConvergence` (`source`, `sourceReviewId`, `sourceHeadSha`, `bodyDisposition`).

<!-- rule: COPILOT-STATE-CONVERGED-BELOW-CAP -->
`COPILOT-STATE-CONVERGED-BELOW-CAP`: Under converged-once (ADR 0215, amends ADR 0090), while the round count is below the effective round cap and no `pre_approval_gate` marker exists on the PR for any head, a latest Copilot review with findings MUST NOT carry. A review has findings when its body is body-only changes-recommended or unrecognized, or when it opened a thread of its own, even a resolved one. The loop re-requests Copilot on the current head. Only two shapes carry below the cap: a review without findings, and a body-only review with no thread of its own that an `operator`-form disposition record names for the current head. A `fix`-form record does not carry below the cap and keeps its clearing role at the cap. At or above the cap, or once the Copilot gate has passed, the carry above applies unchanged. The count and the cap come from `copilotReviewRoundCount` and the effective cap (`resolveEffectiveCopilotRoundCap`, composed for a light-dispatched PR). The shared predicate `isBelowCopilotRoundCap` in `scripts/loop/_copilot-convergence-carry.mjs` applies the ADR 0208 round-cap rule, and all four consumers of `COPILOT-STATE-CARRIED-CONVERGENCE` pass the same inputs. When the read of the `pre_approval_gate` marker comments fails, the carry MUST refuse with a reason that starts with `copilot_reviews_unreadable`, distinct from the not-converged reason (ADR 0237). A review on the current head is out of scope here.

### Body-only Copilot feedback disposition record

<!-- rule: COPILOT-STATE-BODY-DISPOSITION-RECORD -->
`COPILOT-STATE-BODY-DISPOSITION-RECORD`: In `detect-copilot-loop-state.mjs`, `request-copilot-review.mjs` and `merge-pr.mjs`, a body-only Copilot finding (`copilotBodyFeedbackUnresolved` with no inline thread to reply to or resolve) MUST clear only through a PR issue comment that carries one of these markers:

```text
<!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex current head> fix=<40-hex commit> -->
<!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex current head> operator -->
<!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex current head> reject=<draft_gate|pre_approval_gate> -->
<!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex current head> defer=<draft_gate|pre_approval_gate> -->
```

`review` is the Copilot review's GraphQL node id as `view-pr.mjs --json reviews` reports it, compared case-sensitively. `head` MUST equal the current head. `fix` names the fixing commit, which MUST be strictly after the dispositioned review's commit (the compare from the review commit to the fix commit reports `ahead`) and MUST be the head or one of its ancestors. A `fix` record therefore never clears a finding on a review of the current head; only the `operator`, `reject=` and `defer=` forms can. The `operator` form is an operator-owned line (`OPERATOR-OWNED-LINE` in [Decision Record Contract](decision-record-contract.md)). Subagents, the fixer included, never post it and write only the `fix`, `reject=` and `defer=` forms. The orchestrator (main agent) posts it only through a sanctioned comment wrapper (`comment-issue.mjs` or `edit-comment.mjs`) with `--standing-authorization`, which asserts a recorded standing operator authorization; a per-instance operator ask is not one. For a per-instance decision under Claude Code, the orchestrator asks the `question` of `copilotBodyDispositionRequired` with the options `Yes` (description `Record the operator disposition`) and `No` (description `Do not record`), single select, alone (one question per `AskUserQuestion` call), and the PostToolUse ask hook posts the `operator` marker from an exact `Yes` (ADR 3300). The orchestrator posts no marker comment for that decision. When the decision changes the remedy of a finding, the focus file and `decision record` still apply. The human may always post it (operator decision, 2026-10-09). The `reject=<gate>` and `defer=<gate>` forms are agent-writable (they are not operator-owned lines; the operator wrap pattern matches the `operator` form only) and bind to the gate judge verdict: the record names the review id and the current head, from a trusted author, and clears a current-head review only (never an earlier-head review) and only when the findings ledger of the named gate at the current head holds a `copilot-body` finding stamped with that `reviewId`, every such finding has `judgeDisposition` `reject` (for `reject=`) or `defer` or `reject` (for `defer=`), and none has a missing, invalid, `high` or `critical` severity (legacy spellings normalize first, so `must-fix` is `high`). The ledger is read across every ledger checkout through the sealed reader: at least one copy must pass, and any copy that exists but is unreadable, fails its seal or holds a failing finding refuses. The ledger of the other gate at the same head is read the same way and refuses when it holds a failing finding for this `reviewId`, so a later contrary verdict (an `act` from the other gate) stops the record from clearing. A missing ledger, an unreadable copy, a ledger for another head or gate, a finding with no `reviewId` or another review's id, an `act` or missing disposition, a `high` or `critical` severity, or a foreign review id leaves the finding blocking (fail closed; a `high` finding needs a fix or the `operator` record). The judge rationale in the ledger is the recorded reason. The resolver does not read the Copilot round count: the record clears below the cap and at the cap alike, and at the cap it is the agent route to `round_cap_clean_fallback`. Every caller of the shared resolver inherits these forms. `merge-pr.mjs` reads the record through the same resolver, so a current-head finding cleared by a record also clears `copilot_convergence` at merge, and the merge result names the record as `copilotBodyDisposition`. `GATE-EXEC-COPILOT-BODY-TO-JUDGE` owns the judge-file rule for the cleared state. A marker inside a fenced code block, an inline code span, or a `>` quote line is never a record. The comment author MUST be a human with `OWNER`, `MEMBER`, or `COLLABORATOR` association; bot logins, Copilot included, are never trusted. A trusted record that names the current-head review which raised the finding clears `copilotBodyFeedbackUnresolved` in `detect-copilot-loop-state.mjs`, `detect-pr-gate-coordination-state.mjs`, and `request-copilot-review.mjs` (one shared resolver in `scripts/github/_copilot-body-disposition.mjs`) for that head only (gate entry no longer requires it: `GATE-EXEC-COPILOT-BODY-TO-JUDGE`), so `round_cap_clean_fallback` becomes reachable at the round cap. The same resolver covers an earlier-head finding: when the latest Copilot review sits on an earlier head and is body-only changes-recommended or unrecognized with no thread of its own, it sets `copilotPriorHeadBodyFeedbackUnresolved`, and at the round cap that blocks `round_cap_clean_fallback` in `detect-copilot-loop-state.mjs`, `request-copilot-review.mjs` and `merge-pr.mjs` until a trusted `fix` record (fix commit after that review's commit and in the head) or `operator` record names that review for the current head. Gate coordination does not block on it: it routes the earlier-head finding to the judge (`GATE-EXEC-COPILOT-BODY-TO-JUDGE`). Two or more tied latest reviews with a body finding have no single owner, so no record clears them. A trusted current-head record whose `review=` is a numeric id while the review id is a node id (`PRR_...`) is refused with `reasonCode: "review_id_mismatch"` naming both ids. The gate coordination output records the record used as `copilotBodyDisposition`. Only `detect-pr-gate-coordination-state.mjs` emits `copilotBodyDispositionRequired` (`reviewId`, `reviewCommitSha`, `reason`, optional `reasonCode`, `markerLine`, `question`; `markerLine` and `question` are `null` when `reviewId` is `null`), as a non-blocking advisory naming the review an optional operator record would name; it never affects convergence or `nextAction`. `reviewId` is `null` for a tie that no record clears, and the field is `null` when no body finding is routed to the judge. After a failed derived judge file write (`copilotBodyJudgeFileError`) on an uncleared finding the finding is not routed, so gate entry stays blocked (fail closed) and the field stays populated. No record, a record for another head, a different review id, an untrusted author, an unreachable fix commit, or an unreadable comment stream MUST leave the finding blocking in `detect-copilot-loop-state.mjs`, `request-copilot-review.mjs` and `merge-pr.mjs`; gate coordination routes it to the judge instead (`GATE-EXEC-COPILOT-BODY-TO-JUDGE`). No tool writes this record without an actor step; the fixer posts the `fix` form, agents post the `reject=` and `defer=` forms after the gate judge disposes the finding, and the `operator` form follows the actor policy above (the ask hook posts it only from the operator's `Yes`).

### `unavailable` stops the loop only when no in-progress evidence exists

`unavailable` in the snapshot means the request path failed **and** Copilot is observably not in progress. `request-copilot-review.mjs` returns `already-requested` when Copilot is in `requested_reviewers` or has a PENDING current-head review, both before the request and after a known unavailable/unrequestable failure (including the 422 collaborator error). The loop never drops to the approval gate while Copilot review is in progress.

### `failed` and plain `unavailable` stop the loop immediately

<!-- rule: COPILOT-STATE-TERMINAL-STOP -->
`COPILOT-STATE-TERMINAL-STOP`: Rules 4 and 5 MUST check for terminal review-request failures before any other non-closed state; the loop MUST NOT fall through to `waiting_for_copilot_review` or `waiting_for_ci` when the review request has definitively failed with no in-progress evidence.

### Incomplete review-thread detection blocks auto-detect

Auto-detect must fail closed when review-thread state cannot be captured or parsed. The detector must not synthesize `unresolvedThreadCount: 0` from a GitHub or parser failure.

### Reply/resolve must precede re-request

<!-- rule: COPILOT-STATE-REPLY-BEFORE-REREQUEST -->
`COPILOT-STATE-REPLY-BEFORE-REREQUEST`: `already_fixed_needs_reply_resolve` MUST transition only to `ready_to_rerequest_review`, never directly to `waiting_for_copilot_review`; the agent MUST explicitly resolve threads on GitHub (via `scripts/github/reply-resolve-review-thread.mjs`) before triggering the next Copilot pass. Exception: when the verdict poster reports `operatorClosedGateThreadsOnly` (every open thread is a gate thread of a fingerprint that the operator focus file defers or rejects), the Copilot re-request may precede the resolve, and the clean post replies to and resolves those threads (`GATE-EXEC-OPERATOR-FOCUS`). Exception: when every open thread is a stale gate thread (`staleGateRoundThreadsOnly`, `GATE-EXEC-THREAD-DISPOSITION`), no reply or resolve happens. Gate coordination holds on CI first when `gates.preApproval.requireCi` is on (pending CI waits, failed CI blocks), then requests a due Copilot round, then runs the next `pre_approval_gate` round. That round closes only the thread of a finding that it does not raise again (`GATE-EXEC-THREAD-DISPOSITION`).

### Green validation precondition before follow-up re-request

`COPILOT-FOLLOWUP-REREQUEST-GREEN-GATE` in the [follow-up skill](../copilot-pr-followup/SKILL.md) and the [Copilot CI Status Contract](./copilot-ci-status-contract.md) gate a follow-up re-request on the updated head being green or credibly green. In snapshot terms:

- run the smallest honest local validation for the accepted fix scope; known-red local validation or current-head CI for a fixable issue continues remediation
- after a fix push, previous-head CI evidence is stale; refresh current-head CI/check state before advancing, and only current-head results may satisfy a CI-dependent step
- `ciStatus: "pending"` and `ciStatus: "none"` for the current head are wait states, not green
- passing local validation alone does not satisfy a step that requires current-head GitHub CI/check readiness
- a wait that times out before current-head checks settle stays waiting/blocked

### `waiting_for_copilot_review` is a persistence boundary for explicit async loop entry

<!-- rule: COPILOT-STATE-WATCH-PERSISTENCE -->
`COPILOT-STATE-WATCH-PERSISTENCE`: When a user explicitly asks to enter or continue the async Copilot dev loop, landing on `waiting_for_copilot_review` MUST keep the loop in watch mode (the continuation-not-completion core is owned by [`STOP-COPILOT-REVIEW-001`](./stop-conditions.md), quiet observations by [`STOP-QUIET-WATCHER-001`](./stop-conditions.md)). This rule owns watch REATTACHMENT: after a quiet `timeout`/`idle`, refresh deterministic state and, if it remains `waiting_for_copilot_review` (or another non-terminal wait state), keep the async watcher attached; after a successful narrow follow-up fix / reply-resolve / re-request cycle that returns to `waiting_for_copilot_review`, resume watch mode instead of treating the re-request handoff as the end of the async run. Handoff-only behavior is a separate, narrower contract and MUST be explicitly requested.

## Normal request/watch routing contract

`scripts/loop/copilot-pr-handoff.mjs` owns the normal request/re-request/watch routing seam. Use its machine-readable output as the contract:

- top-level `action`, `nextAction`, `reviewRequestStatus`, `watchArgs`, `loopDisposition`, `terminal`
- `requestWatchContract.routingState` (`ready_state_needs_copilot_request`, `copilot_request_confirmed_waiting`, `draft_reset_requires_ready_state_reentry`, `non_ready_state`)
- `requestWatchContract.stopState` for explicit stop/blocked routing (`unavailable`, `blocked`, `draft_requires_ready_state_reentry`, `no_automatic_next_step`)

### Interpreting Copilot completion versus PR lifecycle completion

`action: "stop"`, `terminal: true` and empty `allowedTransitions` describe the Copilot sub-loop, not permission to run a lifecycle gate or merge. `loopDisposition` is separate from canonical `state`: a clean terminal handoff can report `loopDisposition: "done"` or `"clean_converged"` while an open PR still needs lifecycle work.

Consume fresh machine output in this order:

1. Honor user/envelope stops and genuine blocked/refusal conditions first, including harness/classifier and ADR/size or reconciliation refusals. Blocked Copilot states are also terminal; `terminal: true` alone MUST NOT authorize continuation.
2. For a closed/merged PR or canonical `state: "done"`, report completion without entering gates.
3. For an open PR with `loopDisposition: "direct_gate"` (`terminal: false`), or with `terminal: true` and `loopDisposition: "done"` or `"clean_converged"` (including `round_cap_clean_fallback` and suppressed post-convergence outcomes), end the Copilot sub-loop and consult fresh `node <dev-loops-package-root>/cli/index.mjs loop gate-coordination --repo <owner/name> --pr <number>` for the same PR/current head; its `nextAction` supersedes any `pre_approval_gate` hint in the handoff output, and `direct_gate` is emitted with `action: "fix"`. `roundCapCleanEligible` is not a prerequisite: a suppressed fallback can report it as false. Do not request another round merely because the Copilot sub-loop stopped.
4. The `action: "stop"` / `state: "pr_draft"` exception permits consultation only when fresh canonical startup carries `draftStart` for the same PR. Otherwise the draft stop remains a stop. The ready-PR exception permits consultation of an `action: "stop"` with `state` `ready_to_rerequest_review`, `low_signal_converged`, `waiting_for_ci`, `round_cap_reached` or `pr_ready_no_feedback` (gate coordination owns the review request step) only when fresh canonical startup carries `readyStart` for the same PR. Otherwise the ready stop remains a stop. Neither exception covers `blocked_needs_user_decision` or `review_request_unavailable`.
5. All other stops remain stops. Nonterminal watch/fix outcomes remain under their owning strategy and do not grant entry to later gates.

Gate coordination's fresh `nextAction`, `allowedNextActions` and `forbiddenActions` remain authoritative: missing draft evidence requires reconciliation; CI/thread work remains with its owning strategy; gates run only when permitted; blocked/refusal outcomes stop. Consultation does not infer pre-approval or merge readiness. Canonical draft/ready/request boundaries, current-head CI/pre-approval evidence, title markers, ADR/size, review requirements and human approval controls remain unchanged; no implicit merge is authorized. [PR Lifecycle Contract](./pr-lifecycle-contract.md) and [Stop Conditions](./stop-conditions.md) retain ownership of lifecycle gates and genuine stops.

One exception applies: a rerun at the current head that a `dispositionFailures` entry names as its recovery is permitted despite `forbiddenActions`, as the gate coordination `reason` text states ([ADR 4802](https://github.com/mfittko/dev-loops/blob/main/docs/decisions/4802-inline-round-records-checked-act-threads.md)). An act thread of an inline round stays open with no `dispositionFailures` entry only in these cases: the inline ledger verdict is not `clean`; `--operator-focus-file` defers or rejects every one of its findings; the earlier local ledgers of this gate do not record every finding of the thread as a judge `act` with no `remedyKind` at one head other than this head (an entry is missing or ambiguous, or has another disposition or a `remedyKind`); or the thread is recorded as `addressed` and either the newest trusted verdict comment of this gate at this head is not a clean inline one (a converged comment does not count) or no commit of the pull request follows the act head.

## Related Scripts

| Script | Purpose |
|---|---|
| `scripts/loop/detect-copilot-loop-state.mjs` | Current-state detection and snapshot interpretation (this machine) |
| `scripts/github/request-copilot-review.mjs` | Request or detect Copilot review; its `status` output maps to `copilotReviewRequestStatus` |
| `scripts/github/probe-copilot-review.mjs` | Watch for fresh Copilot review activity (use in `waiting_for_copilot_review`) |
| `scripts/github/capture-review-threads.mjs` | Capture and normalize review threads; provides `unresolvedThreadCount` / `actionableThreadCount` |
| `scripts/github/reply-resolve-review-thread.mjs` | Reply to and resolve a single review thread (use in `already_fixed_needs_reply_resolve`) |
