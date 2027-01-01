# Gate coordinator rules

The gate coordinator owns these rules for one gate round, and the core [gate review sub-loop contract](gate-review-sub-loop-contract.md) indexes them.

### Round owner: the gate coordinator

<!-- rule: GATE-EXEC-GATE-COORDINATOR -->
`GATE-EXEC-GATE-COORDINATOR`: Every `draft_gate` and `pre_approval_gate` review round MUST run
in a dedicated, fresh-context **gate coordinator**, dispatched as the `gate-coordinator` agent
(ADR 0112). This is the only sanctioned round shape. It needs subagent nesting depth 3:
dev-loop coordinator → gate coordinator → reviewers. A two-level variant is not sanctioned.
The dispatch guard ignores leading and trailing whitespace within the dispatch-pointer byte cap when it matches an emitted dispatch pointer. The gate coordinator is the "gate-round capsule" of ADR 0081. It owns exactly one round
for one gate at one head and runs every in-round step from its role template. A light-mode
`inline_single_agent` round also runs inside the gate coordinator. Inside a round, "conductor" in
this contract means the gate coordinator. The dev-loop coordinator dispatches the gate
coordinator with the pointer that `scripts/loop/emit-gate-coordinator-work-order.mjs` emits for the round's arguments (repo, PR, gate, head SHA and the operator focus file path, no prior heads), and the pull line of that pointer is the gate coordinator's only brief: its execution context, then its role template, the context's first required read.
The dev-loop coordinator awaits it with a blocking join (`END-TURN-AND-AWAIT-WAKE` in
[Anti-patterns](./anti-patterns.md)). The dev-loop coordinator never runs the round's steps in its own context. The dev-loop
coordinator keeps its pre-PR full review dispatch, with the agent type
the [Pre-PR review contract](./pre-pr-review-contract.md) names per harness; these are not
gate-round units, are briefed in prose and never carry a `pull-work-order` invocation, so the
hook allows them even when dispatched as a `review` agent (ADR 0116). The gate
coordinator returns only the round's typed result: the verdict, the execution mode
(`fanout_fanin` or `inline_single_agent`, plus the inline reason and findings summary when the
round resolves to `inline_single_agent`), the severity counts, the fan-in output path, the
durable findings-log path, the act-list path, the spec-authority identity path, and the judge
summary. On a zero-finding skip (`GATE-EXEC-JUDGE-PHASE`) the result carries the emitter's `judgeSkipped` and
`scopeDrift` in place of the judge summary and omits the act-list path. The result also carries the optional `overridden` list that `judge-pass` returned and the optional `questions[]` (`{ fingerprint, summary }` for each question finding the round disposes `defer`, ADR 0345), and the optional `secondModelError` (the `error` of a second-model exit 2 at `draft_gate`). The dev-loop coordinator reports each `questions[]` entry in its hand-back as an operator decision (`defer` or `reject:` by fingerprint in the operator focus file) and does not stop the lane for it. It also reports a `secondModelError` in its hand-back and does not stop the lane for it. Reviewer and judge outputs stay in the gate coordinator's context and never propagate
to the dev-loop coordinator. The gate coordinator never posts the verdict comment, flips ready, pushes, or
merges; these reserved lifecycle writes stay with the dev-loop coordinator. A clean cap-round result is not complete until the dev-loop coordinator has posted its `draft_gate` verdict at the current head: `ready-for-review.mjs` refuses without it. On a head change, a
dispatch failure that `GATE-EXEC-DISPATCH-RETRY-BACKOFF` does not recover, or a fan-in failure,
the gate coordinator stops and returns a typed observation instead of choosing the next step. If
the Phase 3.5 judge rerun at the current head also fails, the gate coordinator stops and returns
a typed observation. The Phase 4 fixer and each Phase 5 repeat
are dispatched by the dev-loop coordinator, and each repeat round runs in a new gate coordinator.
If a harness cannot fan out at the gate coordinator's depth, the round fails closed with
`FANOUT_UNAVAILABLE_MESSAGE` ([below](gate-coordinator-fanout-contract.md#fail-closed-fan-out-unavailable--route-to-conductor))
and never degrades to inline review. On Claude Code the gate coordinator MUST run at a depth that keeps the
`Agent` tool, so the agent that acts as the dev-loop coordinator dispatches the gate coordinator
as its direct child and never routes the round through a further nested driver.
The standalone `review` gate is outside this rule's scope, with one exception. On the dev-loop
`--review` route, a `gate-coordinator` agent runs the review round's Phases 1 to 3 through fan-in
and the ledger write. The gate-coordinator runs no judge phase, so the typed result omits the act-list path,
the spec-authority identity path and the judge summary. The dev-loop
coordinator then runs Phase 3.5 (`REVIEW-GATE-JUDGE-PHASE`) before it posts the verdict (`--submit pending`, or
`--submit comment --auto` on an `--auto` run) and, on an interactive run, hands back the review URL, the opener path and the submit command with `nextAction: phase4_submit_choice`.
The interactive submit choice stays with the main session, which dispatched the coordinator. `skills/review/SKILL.md` states the mechanics.

Outside any gate round, the dev-loop coordinator dispatches the thread-mode judge (`EXTERNAL-REVIEW-JUDGE-BEFORE-FIX`) and the triage judge of an issue (`ARTIFACT-TRIAGE-START-ORDER`). The agent guard allows a `judge` dispatch from the dev-loop coordinator only for an emitted pointer whose work-order ref names `review`, `external_threads` or `issue_triage`.

A PR that edits the rule block of a rule ID that `agents/templates/gate-coordinator.md` names reviews, in the same PR, every template step that cites that ID and updates the steps the edit makes stale (parent: `GATE-EXEC-GATE-COORDINATOR`, ADR 2482).

<!-- rule: GATE-EXEC-GATE-COORDINATOR-ROUND -->
`GATE-EXEC-GATE-COORDINATOR-ROUND`: The gate coordinator runs every in-round step of `GATE-EXEC-GATE-COORDINATOR` itself: the step 0 dispatch-tool check, gate validation, the Phase 1 context,
Phase 1.2 carry-forward, the Phase 2 wave dispatch of `review` agents, the
Phase 3 fan-in, the Phase 3.5 judge, `judge-pass`, and the durable ledger write. The gate coordinator derives the prior heads with `gate prior-heads`
(the distinct heads of the closed-round ledgers, oldest first) and reads the prior rounds' ledgers
and prior-approvals record for this gate from their deterministic on-disk paths,
keyed by those prior heads. The judge emitter derives the prior judge verdicts from the closed
prior-round ledgers (see Phase 3.5 Dispatch), so
`GATE-EXEC-JUDGE-NOT-FRESH` inputs and `judge-pass`'s `--prior-approvals` survive the fresh
context. It materializes and binds the round's evidence
through the context builder's `requiredReads` and emits compact work orders; it never relays bulk
evidence into a reviewer's task. Step 0 of the round checks the gate coordinator's own tool
surface for the dispatch tool (`Agent` on Claude Code, `subagent` on Pi), before
`gate resolve-validation`, `write-gate-context.mjs`, the carry-forward resolver and
`emit-fanout-dispatch.mjs`. When the dispatch tool is absent, the gate coordinator returns the
`FANOUT_UNAVAILABLE_MESSAGE` result at once: no validation, no context, no carry-forward, no
emitter call, no round id. Immediately before the Phase 2 fan-out on `pre_approval_gate` the gate coordinator MUST re-read current-head CI with `wait-pr-checks.mjs --timeout 0` (the rate-limit-aware wait), and it MUST pass that result to `emit-fanout-dispatch.mjs --ci-file`, so the emitter stops with the typed observation `ci_not_green` (`nextAction` `wait_for_ci` for pending CI, `fix_ci_failure` for red CI) when CI is no longer settled green. On `draft_gate` the emitter reads current-head CI itself with the same command, unless `gates.draft.requireCi` is false, and `--ci-file` is an optional override; a CI read of the emitter that times out or prints no JSON counts as `ciStatus` `unknown` and routes `wait_for_ci`. A round that fans out on unsettled CI loses its verdict, because `gate upsert-verdict` refuses to post on red current-head CI. A dispatch cites rules by rule ID, never by copied text, and it cites each rule only to the roles that
need it:

- agents that dispatch children: `GATE-EXEC-HARNESS-JOIN`, and `GATE-EXEC-WAVE-JOIN` for the gate coordinator;
- editing workers (developer, docs, quality): `WORKTREE-NONINTERACTIVE-FILE-OPS` and
  `OPS-NO-INLINE-INTERPRETER` (a fixer, reviewer and judge all get both through their role template);
- editing workers and fixers: `OPS-EDITOR-TOOL-WRITES`, through the role template;
- script runners (any role that runs repo scripts; a reviewer, judge or fixer gets it through its role template):
  `WORKTREE-SCRIPT-LAUNCHER-CWD`.

### Base refresh before a gate round

<!-- rule: GATE-EXEC-BASE-REFRESH -->
`GATE-EXEC-BASE-REFRESH`: Before the dev-loop coordinator dispatches a `pre_approval_gate`
round, it fetches the base branch. A `draft_gate` round needs no refresh: it reviews the
merge-base diff (`git diff origin/<base>...HEAD`, the PR's own changes) and runs at a stale head,
and the `pre_approval_gate` reviews the final head in full. When `origin/<base>` is not an ancestor
of the PR head, it MUST integrate the current base into the PR branch, so the round runs the
current gate tooling. The gate coordinator emitter and `write-gate-context` refuse a `pre_approval_gate` round at such a head with `base_stale_integrate_first` and a `recovery`. The dev-loop coordinator integrates through the sanctioned `scripts/loop/resolve-pr-conflicts.mjs`,
the same tool that ADR 0066 uses at PR pickup (`FACADE-PICKUP-INTEGRATE-BASE-FIRST`). That tool
runs `git merge --no-edit origin/<base>`, so the merge commit carries git's default merge
subject. It auto-resolves only additive CHANGELOG conflicts and root lockfile conflicts (it regenerates the lockfile from the base side), and otherwise fails closed. On a
fail-closed result the coordinator stops and reports, and it dispatches no round. The base
refresh runs after the full-phase push. The
coordinator MUST push the merge before it dispatches the round, so the round reviews the pushed
head. On a ready PR, the `pre_approval_gate` re-runs on the new head per
`GATE-EXEC-REGATE-MANDATORY`. An integrate-only base move keeps carry-forward eligibility per `GATE-EXEC-ANGLE-CARRY-FORWARD` (`deltaComplete`). When the base moves during a round whose same-head gate context recorded `baseFreshness.status` `base_current` for the PR base, `upsert-verdict` posts the clean verdict with a visible `**Base freshness:** stale` line instead of refusing, and `GATE-EXEC-BASE-MERGE-VERDICT-CARRY` decides whether it stands at the merged head; with no such context the refusal stands (ADR 0299). That refusal and line apply to the `pre_approval_gate` only; a clean `draft_gate` verdict records at a stale head with no stale line. Only a context in the reviewed worktree counts as that proof. Coordination also routes a stale head to `resolve_merge_conflicts` before `await_final_human_approval`. Only lanes that consult `loop gate-coordination` get that routing; `ready-for-review` runs no base freshness check of its own, and `merge-pr` refuses with `base_not_integrated` (`merge-preconditions.md` item 13). ADR 0096 records this rule, and ADR 0326 scopes the refresh to the `pre_approval_gate` and amends it. `loop gate-coordination` returns `resolve_merge_conflicts` with `base_stale_integrate_first` (`baseFreshness.status`; the reason starts with that token) before a `pre_approval_gate` run and `await_final_human_approval` at a stale head; a `draft_gate` run and `mark_ready_for_review` keep their action. That status follows the `GATE-EXEC-BASE-REFRESH` integration through `resolve-pr-conflicts.mjs` with no operator-authorization step, even though its `gateBoundary` is `conflict_resolution`. At a stale head, `gate resolve-validation` (for a gate other than `draft_gate`) and `loop validation-record` return an incomplete result, and `upsert-verdict` refuses a clean `pre_approval_gate` verdict unless the same-head context proof above holds, each with a reason that starts with `base_stale_integrate_first`. `pr reconcile-draft` runs no base check. `gate resolve-validation` checks the `--base` branch, or without the flag the default branch that `origin/HEAD` names; `loop validation-record` always checks the default branch; `upsert-verdict` checks the PR base.

<!-- rule: GATE-EXEC-BASE-MERGE-VERDICT-CARRY -->
`GATE-EXEC-BASE-MERGE-VERDICT-CARRY`: A head advance that only integrated the base branch keeps
the verdict posted at the origin head (the head of the latest clean verdict) when `scripts/github/classify-base-merge-carry.mjs`
records `carry_verdict`. `merge-pr`, gate coordination and the server-side `gate-evidence` check
recompute the carry from GitHub-visible state: the posted clean verdict at the origin head (same author and marker checks as any verdict) plus git facts from a full-history checkout. No local `tmp/` record is read or trusted.
The durable record is a hidden-marker PR comment (`dev-loops:carried-heads:v1`) that lists, per gate, the origin head and each carried head with its classification evidence and holds no credential. Gate coordination upserts the entry when it carries; every other reader carries only when the entry for the current head exists and equals the recomputed evidence. A missing or differing entry is a full re-gate. A carried verdict is current only while CI is green at the new head. A
scope change (any commit after the clean verdict that changes the mode or blob of a PR path, or adds or removes a PR path) still invalidates the whole-verdict `carry_verdict`; it runs the full gate round, except for the two angle-level decisions below, which `GATE-EXEC-ANGLE-CARRY-FORWARD` applies. The `carry_verdict` needs the same mode and
blob object id for every PR path at both heads (raw `git diff-tree` tree entries, no rendered diff),
an empty intersection of the PR diff paths and the base delta
paths, and no conflict-resolution hunks
in any merge commit on the PR branch line (first-parent) between the two heads. A base change to a
PR path that leaves the PR's own `-U0` hunk bodies equal at both heads (a same-file line shift; the digest is a sha256 of hunk bodies without line numbers, read from a scratch bare repo with no attributes or config, never `git patch-id`) records `partial_carry` and lists the files in `rerunPaths`, together with any base-overlapped PR path whose blob is unchanged. A merge with conflict-resolution hunks records `resolution_delta`, with the resolution files, any changed file whose hunk digest differs, any same-file shifted file and any base-overlapped unchanged-blob path in `rerunPaths`. For both decisions `resolve-angle-carry-forward.mjs` recomputes the evidence (`computeBaseMergeCarry`), validates it, and plans against `rerunPaths` with the delta complete: only the angles whose surface meets `rerunPaths` re-run (the always-run angles and the rename rule still apply) and the other angles carry. For `resolution_delta` the plan output also lists `resolutionDeltaPaths`, the resolution files whose resolution hunks the re-run angles review (a resolution file that a PR-own non-merge first-parent commit in `prevHead..headSha` also edited is not listed here), `resolutionDeltaMerges`, the resolving merge commits whose `git diff-tree --cc` shows those hunks, and `resolutionDeltaFullPaths`, the other `rerunPaths` files (a PR-own edit, a resolution file with a PR-own edit, a shifted file, a kept-overlap file). `emit-fanout-dispatch.mjs` reads those lists from the keyed plan and adds a `Resolution scope` line to each re-run reviewer's angle suffix. The line names the resolution files and the `--cc` command, limits the out-of-scope rule to the resolution files, and tells the reviewer to review the PR hunks of the `resolutionDeltaFullPaths` files in full. A changed path that is not ASCII yields no digest and is a full re-gate, also on a merge with conflict-resolution hunks. Neither decision carries the whole verdict, so `merge-pr` and the `gate-evidence` check still need the full round or the angle-level plan. A changed file without a digest (binary content) is a full re-gate on every merge. Without conflict-resolution hunks a PR hunk that moved is also a full re-gate; with them such a file joins `rerunPaths` (issue 3284).
A converged `draft_gate` record carries from its `converged.fixerCommit` as the origin head, not from the reviewed head; every other marker carries from its own head (ADR 0294).
`full_regate` and `fallback_full` (any detection failure,
including an origin head that the classifier finds is not an ancestor of the current head) require the full round. The
evidence record (source head, new head, the PR blob lists at both heads, the PR diff paths, the base delta
paths, the conflict-resolution flag, path intersection, decision, reason, and, when nonempty, `resolutionPaths`, `resolutionMerges`, `prHunkDigests` and `rerunPaths`)
is validated by `validateBaseMergeCarryEvidence`, which recomputes the decision and every
derived field and can bind the record to the expected heads; a malformed or internally
inconsistent record is a full re-gate. The validator never re-derives blob facts or paths from
git, so a consumer re-runs `computeBaseMergeCarry` for the bound heads and compares before
trusting the recorded facts. ADR 0156 and ADR 0186 record this rule. A base delta that touches gate tooling or config forces no re-gate: a carried verdict judged the same PR bytes, and the `pre_approval_gate` still refreshes the base before every round that runs (ADR 4195 removes the gate-tooling rule of ADR 0156 and ADR 0296). A carried-heads entry recorded before that change holds the old evidence shape, differs from the recomputation and runs one full round.

<!-- rule: GATE-REVIEW-SIBLING-SWEEP -->
`GATE-REVIEW-SIBLING-SWEEP`: After a finding in a function, check the opposite direction, concurrent invocation and alternate input forms for that function, and check that a fix covers every call site. The review role template inlines this clause, so every reviewer reads it from its pulled template (ADR 0221, ADR 2482).

<!-- rule: GATE-EXEC-OPERATOR-FOCUS -->
`GATE-EXEC-OPERATOR-FOCUS`: Operator context for a gate round reaches the reviewer, the judge and the fixer through one typed carrier. Only the orchestrator writes the JSON file `{ round?: string, items?: [{ fingerprint, decision }] }` from a relayed operator decision. An operator decision is the operator's answer to the question tool or the operator's own message in the session. The orchestrator never presents its own call as an operator decision, in a focus file or a lane brief. Every operator decision that changes a finding's remedy goes into the focus file, which reaches the fixer, and the orchestrator records it through `decision record` (`OPERATOR-DECISION-RECORDER`): `--kind defer` for a `defer`, `--kind accept` for a `reject:` or another remedy choice. A remedy-changing decision that arrives as the operator's own message is confirmed with one question-tool ask before the record. Where the recorder refuses the harness, its refusal names the hand-posted route. A lane, coordinator or worker that needs a decision hands it back and writes no focus file. Coordinators and receiving roles use it read-only. The coordinators pass the same file as `--operator-focus-file` at every step that takes operator input: `write-gate-context.mjs` (step 3), `emit-fanout-dispatch.mjs` (step 7), `emit-judge-work-order.mjs` (step 11), `emit-fixer-work-order.mjs`, `upsert-checkpoint-verdict.mjs` (the `draft_gate` and `pre_approval_gate` posts) and `loop gate-coordination`. `emit-fanout-dispatch.mjs` and `emit-judge-work-order.mjs` store only `round` under `operatorFocus` (rendered in every reviewer unit prompt, and in the judge prompt); a file with items and no `round` adds no `operatorFocus` key. `emit-judge-work-order.mjs` also reads the items for the lists below. `emit-fixer-work-order.mjs` uses `round` and `items`. `merge-pr.mjs` reads `items` only, through its `--operator-focus-file` option, and drops each rejected bullet from the deferral release-issue comment. It passes the same file to `detect-checkpoint-evidence.mjs`, whose judge act-list check (the merge check) reads the `reject:` set only and drops each rejected act item; it reads neither a `defer` nor the decline set. `write-gate-context.mjs`, `upsert-checkpoint-verdict.mjs` and `loop gate-coordination` use `items` only: fingerprint items with a `decision` clear a stop per `GATE-EXEC-CAP-BRAKES` (the direct file is the only clear: an issued fixer plan clears nothing, and one clear raises the round ceiling by one round; `write-gate-context.mjs` clears `round_cap_reached`, `upsert-checkpoint-verdict.mjs` clears `round_cap_reached` on both `draft_gate` and `pre_approval_gate` posts, also uses the file to close deferred and rejected items, and refuses it on the `review` gate, and `loop gate-coordination` clears every operator stop: `round_cap_reached`, `growth_past_forecast` and `growth_unread`). `write-gate-context.mjs`, `emit-fanout-dispatch.mjs` and `loop gate-coordination` also read the deferred and rejected items to select the body-only rerun after a PR-body edit (`GATE-EXEC-BODY-ONLY-RERUN`). The round arguments carry operator focus only as that file's path, passed unchanged: the gate-coordinator context pins that file as its `operator-focus` required read, and the gate-coordinator role template derives the one file `FOCUS` from it for steps 3, 7 and 11, and there is no round-only copy and no round text argument. The coordinator never copies or rewrites the operator file; the one sanctioned copy is the normalized copy that `emit-coordinator-work-order.mjs` writes next to the unit (`operatorFocus.path` in the coordinator order), and the coordinator passes that copy unchanged. Every reader sanitizes every string (control and format characters become spaces, `<`, `>` and backticks drop, spaces collapse) and refuses a string over 2000 characters, more than 200 items, an unknown field, an empty string after sanitizing and a duplicate item. The three emitters store the result in the work order JSON under `operatorFocus` (the fanout and judge emitters store only `round`; each stored fixer item also carries `summary`, the sanitized act-item summary, omitted when it sanitizes to nothing, and it renders on its own quoted line labeled reviewer-authored and never as an operator decision; so the work-order digest pins it) and renders it once as `## Operator focus`: judge and fixer prompts place it before `## Required reads`, and reviewer prompts render it in the unit suffix after the briefing prefix. An absent focus adds no key and renders nothing. A fixer item binds by `fingerprint` to an act item on an `--act-list-file` source and carries a `decision`. For an external review thread (`EXTERNAL-REVIEW-JUDGE-BEFORE-FIX`), the item's `fingerprint` is the thread id and its `decision` is `act`, `defer` or `reject:<reason>`. Thread mode of `emit-judge-work-order.mjs` pins the focus file as a required read, and `apply-thread-judge.mjs` applies those decisions. A `--threads-file` source takes a `round` and items that name its thread ids: the fixer emitter drops those items and refuses any other item. An item key other than `fingerprint` and `decision` (a `threadId`, `replyDisposition` or `replyNote`) refuses as an unknown field, and an unknown fingerprint or items on any other source refuse; no work order or plan is written. A decision picks among remedies the act item offers, and for a bound finding that was not an act item the decision is its remedy; only a `defer` or `reject:` decision closes the item. An operator focus item with a `decision` other than `defer` or `reject:` that binds by `fingerprint` any finding of the act list's round ledger (any round, any judge disposition, `reject` included; at a cap round a cap-round blocker of `GATE-EXEC-SOFT-CAP`, such as a judge-rejected `high`, refuses `round_cap_reached` before the binding runs) that is not on the act list adds that finding to the act list with `judgeDisposition` set to `act` and exempt from the low floor (`GATE-EXEC-LOW-ROUND-FLOOR`), because the operator decides (a `defer` or `reject:` decision closes the item and leaves the finding out). The exception is a finding with an open `pendingHumanDecision` mark: it refuses `human_decision_pending` (`SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT`), and an empty act list with no such bound finding refuses. An item binds to the round of the act list only. The orchestrator describes a finding of an earlier round that is still open in `round`, so the reviewers and the judge of the next gate round read it. An operator decision that is not a `defer` or `reject:` of one fingerprint goes in `round`: the judge prompt renders `round`, not the items, so `round` is the judge's carrier for that decision. Before the coordinator is dispatched, the orchestrator runs `node <dev-loops-package-root>/cli/index.mjs gate check-operator-focus --operator-focus-file <path>` on the focus file, which runs the reader's bounds and shape checks and exits 1 with the refusal and a recovery line when the file fails (the fixer emitter keeps the act-list binding check). A fingerprint item whose trimmed `decision` equals `defer` (case-insensitive), or starts with `reject:` (case-insensitive; the text after the colon is the reason), closes that act item for routing: `loop gate-coordination` and `upsert-checkpoint-verdict.mjs` drop it from the open act count, and a decision that only starts with the word defer, a bare `reject` and a decision that holds `reject:` later close nothing. The decision sticks across rewordings: `emit-judge-work-order.mjs` lists the sorted deferred and rejected fingerprints in the judge work order as `operatorDeferred` and `operatorRejected` (an empty list adds no key), and the judge sets `resurfaces` on a cluster that repeats a `priorActItems` entry, also in other words. `applyJudgeDispositions` then turns an `act` whose `resurfaces` names a rejected fingerprint into `reject` (reason `operator_reject (the operator rejected this finding in an earlier round): <fingerprint>`) and one that names a deferred fingerprint into `defer` (reason `operator_defer (the operator deferred this finding in an earlier round): <fingerprint>`, a `followUpDraft` from the judge title and detail), before the low floor; a cluster that holds a `high`, or is all-nit, keeps the judge disposition on a prior defer. `judge-pass.mjs` and `write-gate-findings-log.mjs` pass both lists from the plan's work order, and the verdict poster opens no new thread for a non-act finding whose `resurfaces` names a posted fingerprint. The emitter for the fixer drops a closed fingerprint item that the act list lacks, and refuses every other unknown fingerprint. An act item the coordinator declined (`GATE-EXEC-THREAD-DISPOSITION`) counts as closed the same way: `loop gate-coordination` and `upsert-checkpoint-verdict.mjs` read one shared set (`declineClosedActFps`), the act items whose gate-authored thread (root comment author is the authenticated gate login) is resolved with a reply posted after the current head's round ledger was logged. A thread closed in an earlier round, by another login or still open closes nothing. The tick exclusion of the clean post reads that same decline set. A declined evidence-only act item is not in the decline set and still holds back its row. When every open act item of a posted round (a `draft_gate` round on a draft PR, a `pre_approval_gate` round on a ready PR) is deferred or rejected, or declined by the coordinator, and no gate thread other than those of the closed findings is open, the coordinator names the clean-verdict post (`upsert-checkpoint-verdict.mjs`, with `--operator-focus-file` only when an operator decision closed an item) and never the fixer or another gate round, and the ready flip follows once the clean marker exists. The clean post resolves that step: after the marker posts, `upsert-checkpoint-verdict.mjs` replies to the gate thread of each closed fingerprint with a note naming the operator decision to defer or reject and resolves it, and the operator-focus close leaves every other gate thread to the in-process close of `GATE-EXEC-THREAD-DISPOSITION`. On a ready PR whose PR body was edited since a posted round whose every open act item is a PR-body item, the coordinator names the gate round instead (`GATE-EXEC-BODY-ONLY-RERUN`). That gate round follows once the gate threads of the PR-body items that the operator did not close are resolved. While one is open, `loop gate-coordination` returns `address_review_feedback` (`reply_resolve_review_threads` in `already_fixed_needs_reply_resolve`), and `close-gate-findings.mjs` closes the PR-body threads first, except when the only body edit is the deferral release (ADR 3892), which closes no thread: the coordinator then applies the item's PR-body edit with `edit-pr.mjs` and reruns `close-gate-findings.mjs`. The gate threads of operator-closed items may stay open for this rerun, and the clean post resolves them. The post's entry check honors the same file: on a ready PR, `upsert-checkpoint-verdict.mjs` reads the review threads once before it evaluates entry, and it admits the round while those threads are open when at least one is open and every open thread is a gate-authored thread of a fingerprint that the file defers or rejects (`operatorClosedGateThreadsOnly`). Any other open thread, a gate thread of an unclosed fingerprint, a missing focus file and a failed thread or login read keep the refusal that the lifecycle state returns (`address_review_feedback` in `unresolved_feedback_present`, `reply_resolve_review_threads` in `already_fixed_needs_reply_resolve`). The one exception: when every open thread is a stale gate thread (`staleGateRoundThreadsOnly`), the entry check admits the post without an operator file, in `already_fixed_needs_reply_resolve` after the same required-CI hold and Copilot re-request check (`COPILOT-STATE-REPLY-BEFORE-REREQUEST`). The same admission applies at the Copilot round cap (`round_cap_reached`), where `GATE-EXEC-ROUND-CAP-THREAD-ROUTE` leaves the admitted threads out of the cap thread count and any other open thread keeps the thread route. The admission in `already_fixed_needs_reply_resolve` also keeps the required-CI hold and the Copilot re-request check of `ready_to_rerequest_review`, which is the stated exception to `COPILOT-STATE-REPLY-BEFORE-REREQUEST` in [Copilot Loop State Graph](./copilot-loop-state-graph.md). An act item that the file defers or rejects, or that the coordinator declined, also names no checklist row for the automatic tick (see [Acceptance criteria verification](acceptance-criteria-verification.md)). The orchestrator hands the file to the coordinator with `emit-coordinator-work-order.mjs --operator-focus-file <path>` (every entry): the emitter stores a normalized copy and `operatorFocus: { path, round?, items? }` in the coordinator order, and the coordinator passes `operatorFocus.path` unchanged to each step above and reads `round` as the operator decision for the lane (ADR 4045). Free-text additions to an emitted `dispatchPrompt` remain unsanctioned. ADR 0205 and ADR 0291 record this rule, and ADR 0343 amends both. ADR 3651 amends ADR 0291. ADR 3544 amends ADR 0205, ADR 0291, ADR 0320 and ADR 0343 for the bounds, the round-ledger binding and the check command. ADR 3793 narrows the clear of a cap stop to the direct focus file: a `growth_past_forecast` stop also exits by a raise of the forecast line of the linked issue, by the orchestrator under the forecast raise rule (ADR 4579) or with the operator's approval (`GATE-EXEC-CAP-BRAKES`).

<!-- rule: GATE-EXEC-FIXER-CYCLE-BOUND -->
`GATE-EXEC-FIXER-CYCLE-BOUND` (parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`): No contract, agent brief or orchestrator brief sets a fixed fixer-cycle cap. When a fixer cycle ends, the orchestrator dispatches another fixer cycle unless a new `high` finding of the security floor past round N (`GATE-EXEC-CAP-BRAKES`), size-band growth past the forecast (#2756) or the `draft_gate` round cap stops it. The cap round of `GATE-EXEC-ROUND-CAP` still runs the fixer on judge-specified remedies, and rounds N+1 and N+2 are the scoped rounds of `GATE-EXEC-CAP-BRAKES` (ADR 3793). ADR 0188 records this rule. `GATE-EXEC-CAP-BRAKES` (ADR 3793) amends this rule: the growth stop is the `growth_past_forecast` brake, and the round cap of both gates (`draft_gate` and `pre_approval_gate`) stops the fixer cycle too.

### Phase 1 — Preamble: context-builder

Before fanning out reviewers, run a preamble pass that produces review handoff context
in the PR's actual worktree/head — the same checkout the reviewers will run in — so the
gitignored, worktree-local `tmp/gate-context` bundle it writes is present for them:

- the context-builder runs in fresh context and emits a NEUTRAL artifact; that artifact (never the parent session's chat history or state) is what each downstream reviewer subagent is later seeded with. **Mandatory:** every gate-review subagent must run `dev-loops-run scripts/github/verify-fresh-review-context.mjs --scope <gate>-<angle> --context-path <path> --prefix-hash <sha256>` (or `--prefix-file <path>`) at startup and refuse to proceed on contamination or a missing gate-context artifact. Use a gate-prefixed `--scope <gate>-<angle>` (e.g. `draft-gate-coverage`) so each reviewer writes its own sentinel (see [Sentinel lifecycle](gate-coordinator-fanout-contract.md#sentinel-lifecycle)), pass `--context-path`, and record the invariant prefix hash (`GATE-EXEC-BRIEFING-PREFIX`).
- **Worktree isolation is PROHIBITED for per-angle gate reviewers.** A fresh worktree is checked out from `main`, not the PR head, and lacks the gitignored, worktree-local `tmp/gate-context` bundle this phase writes (#1135). Reviewers run in the PR's actual worktree/head, the same checkout the preamble ran in.
- Resolve the gate's angle set from `gates.<gate>.angles` (names/objects).
  Entries merge BY NAME across config layers: add/override/disable only the named
  entry, without copying the array. Duplicate names appear once and retain their
  mandatory/prunable status. `enabled: false` excludes an entry, including a
  mandatory one, and is a hard ceiling against later additions, except the
  security-sensitive-seam override and the `mustRerun` entry for `threat-model` below, and a
  `mustRerun` angle with an open act item. A disabled entry that
  the resolved set omits is recorded as `dropped` with reason `config_disabled`.
  - `dynamic.subtractive` defaults ON: retain relevant angles and record each
    dropped angle's rationale. Enabled `mandatory: true` entries always survive.
    When explicitly off, use the static pool unchanged. Without a diff, also
    use the static pool.
  - `gate:full` forces the full untriered set but retains grouped dispatch.
    To restore the full static per-angle fan-out, disable subtractive selection AND
    set `gates.fanout.mode: per-angle`; `gate:full` alone never selects per-angle dispatch.
  - `dynamic.additive` defaults OFF. When enabled, add recommended catalog angles
    absent from the configured pool, except disabled entries. The catalog is the
    explicit non-empty `gates.anglePool`, otherwise the union of built-in personas
    and configured draft/preApproval/spike angles. Record each addition as
    `action: "added"` with its triggering category or always-include reason.
- **Security-sensitive-seam trigger (`threat-model`).** When the change categories include
  `SECURITY_SENSITIVE_SEAM` — a **code** file's diff (config/doc/markdown lines that merely
  name a primitive are file-gated out) touches browser automation, `child_process`/shell
  execution, untrusted network fetch, or destructive filesystem / local-file-upload ops — the
  resolver selects the `threat-model` angle (recommended when configured; added from the pool in
  additive mode). It is never dropped for such a diff, regardless of change size: the resolver
  runs it past `enabled: false` in a `draft_gate` round, or in a `pre_approval_gate` round at a
  head where no `draft_gate` round ran `threat-model`, and records it as an added angle, whether
  or not the gate's pool lists it. The draft and `pre_approval` contract pools always admit it, so a seam-added record is never foreign.
  Pool admission alone never selects it: when the gate's config does not enable `threat-model`, only this override, a `mustRerun` entry of the round's carry-forward plan (which runs it past `enabled: false`) or an explicit `--angles` set runs it, and the override does not re-run it in a `pre_approval_gate` round after a `draft_gate` round that ran `threat-model` at the same head. Its prompt returns an exhaustive trust-boundary checklist, not a spot-check. `input-validation` is likewise part of the core `LOGIC_CHANGE` subset, not pool-only.
- the preamble produces one or more review handoff artifacts (branch, head SHA, PR/issue
  scope, acceptance criteria, touched files, validation posture). The resolved angle set
  and its rationale are written as a deterministic handoff artifact under
  `tmp/gate-context/<repo-slug>/pr-<N>/<gate>-<headSha>.json`.
- the preamble ALSO builds the deterministic **neutral context bundle** ONCE: the full
  diff (`scope.diffPath`) plus an adjacent-file index (`adjacentCode`) listing each
  changed file and its 1-hop import in/out-edges (callers/callees/imports) as `path`, `role`, `relatedTo` and `bytes` (no file contents; a reviewer reads a file by its path), with strip
  guards (skip lockfiles/generated/binary/minified) recorded in a `stripped`/`missing`
  manifest for observability (`adjacentCode.truncated` is an always-empty manifest kept for shape stability). The review role template's `Optional read fields` item names the fields of each optional read.
  `adjacentCode.files` also holds `role: "references"` entries: tracked files outside the diff that still name a `def` name, symbol literal or bracket string key that the diff removes from a non-JS, non-prose file and does not re-add there (`git grep`; prose hits are skipped; a failed grep drops `adjacentCode` with a warning).
  The bundle also carries `adjacentCode.expansion` (`files` and `dropped`): for a changed exported function, state writer or guard it adds the importers and sibling functions, a touched local export-list entry counts as a change to the function it lists (an `export { a } from "m"` re-export does not), a removed state writer or guard declaration adds the file's siblings and importers, and a removed export declaration or export-list entry adds the file's importers with no siblings entry, bounded per round by `gates.contextExpansion` (`maxFiles` 6, `maxBytes` 98304; 0 disables), and the briefing lists the dropped files. The `references` entries share these caps and fill what the expansion entries left; an over-cap reference goes to `adjacentCode.stripped` with reason `cap`.
  - **`scope.diffSource` posture (CLI `--base`).** With `--base <ref>` the CLI captures the diff itself (`git diff <ref>...HEAD`, run with color/pager/external-diff config isolated so the persisted bytes are environment-independent) and stamps `scope.diffSource: "base"`: the full build-once bundle (`scope.diffPath` + `scope.changedFiles` + `adjacentCode`). Without `--base` it warns and stamps `scope.diffSource: "none"`, an explicit **thin briefing** (`scope.diffPath: null`, `scope.changedFiles: []`, no `adjacentCode`) that reviewers detect and fall back from (re-derive via `git diff`). A `--base` that fails to resolve (its `git diff --name-status` fails) fails closed (non-zero exit, no artifact). Every run, with or without `--base` and whatever its value (branch, SHA, revision expression, remote ref), reads the PR's base branch (`baseRefName`), runs a bounded, prompt-free `git fetch origin` for it and refuses, for `pre_approval_gate` with `base_stale_integrate_first` (the reviewed `--head-sha`, not the checkout HEAD, lacks commits on `origin/<base>`), `base_fetch_failed` or `base_head_unresolved` (the reviewed `--head-sha` is not a local commit), and for `draft_gate` with `base_fetch_failed` or `base_head_unresolved` only (after a failed fetch the diff would use a stale local `origin/<base>`, ADR 0326), writing no artifact; an unreadable PR base (`base_unresolved`) refuses on every gate. A `--base` naming the PR base branch diffs against the fetched `origin/<base>` and any other `--base` value is used as given. A `draft_gate` context at count cap+1 is refused with `round_cap_reached` (`GATE-EXEC-ROUND-CAP`, ADR 0208) and writes no artifact. The artifact records `baseFreshness: {status, base}` on every path: `base_current` when fresh and, for the `draft_gate` (stale head only) and `review` gates, the non-current status (for example `base_stale_integrate_first`) with the run continuing (see `WORKTREE-STALE-BASE-REMEDY`). Programmatic `writeGateContext` callers omit `scope.diffSource` entirely.
  - **Partial `"base"`.** `scope.diffSource: "base"` can co-occur with `scope.diffPath: null`: the required `git diff --name-status` succeeded (so `scope.changedFiles` + `adjacentCode` are present) but the best-effort FULL-diff capture degraded (output exceeded the buffer, a render error), so no `.diff` was written. Reviewers MUST key their diff fallback on `scope.diffPath` (null: re-derive via `git diff`), never on `scope.diffSource`.
  - **Spec resolution (`scope.acceptanceCriteriaSource`, CLI only).**
    With `--pr-body`/`--issue-body`/`--acceptance-criteria` omitted,
    `write-gate-context.mjs` resolves the live PR body, closing references and ALL
    closed issue bodies. Any failed PR/issue read fails closed with a named error
    and no artifact; failed resolution never means absent description/criteria.
    Explicit `--acceptance-criteria` suppresses automatic issue-body fetching;
    additionally pass `--issue-body` to retain issue text in the prefix.
    `--prefix-file` skips live resolution entirely because those fields cannot
    alter caller-supplied prefix bytes.

    | Source value | Meaning |
    | --- | --- |
    | `provided` | Explicit criteria, whether or not an issue body was supplied. |
    | `linked-issue` | At least one resolved issue contains the full AC checklist + DoD checklist + explicit Non-goals matrix. |
    | `linked-issue-unrefined` | Issues resolved, but none contains that full refinement matrix. |
    | `none` | The PR closes no issue. |

    Programmatic `writeGateContext` callers omit this field:
    null criteria without it means unresolved, not proven absent/unrefined.

    A conductor MUST NOT rebuild context while reviewers for that head run. The builder refuses a changed-byte same-head prefix rebuild when a verdict is posted at that head or a live sentinel exists (a sentinel with no valid newer findings artifact for its unit; exit 1, no writes), and otherwise retires the undispatched or finished round and proceeds. It refuses a rewrite of a known-findings, prior-dispositions or scoped-variant file at an unchanged prefix while any sentinel of that gate+head exists, finished or not (exit 1, no writes), naming their files and recorded hash. Sentinel-scan errors other than missing tmp/ also refuse; only an unreadable EXISTING prefix remains advisory because a difference cannot be proven. Retired rounds without live sentinels are unaffected. Follow `GATE-EXEC-ROUND-RETIREMENT`: retire THEN rebuild, never use retirement as permission to rebuild mid-flight.
- reference the pi-subagents `parallel context-build` technique when applicable: run parallel `context-builder` agents from fresh context with distinct output paths and synthesize their outputs into the review handoff artifacts

#### Request-plan artifact and harness capability

`write-gate-context.mjs` writes two siblings beside the briefing prefix: deterministic `<gate>-<headSha>.dispatch-plan.json` and timestamped `<gate>-<headSha>.briefing-volatile.txt`. `@dev-loops/core/loop/review-dispatch-plan` owns the plan schema, grouping/fingerprinting rules and capability vocabulary (`buildReviewDispatchPlan`, `buildAngleRequestGroups`, `normalizeHarnessCapabilities`, `fingerprintRequestPrefix`). A fingerprint proves observable request-SHAPE identity, never a provider cache hit. The writer owns pending-angle selection, model resolution (`resolveRoleModel(...)`, not the bare `resolveReviewerRole(...).model` override), prefix hashing, capability-derived TTL defaults and write ordering. Shipped limits: the CLI selects the active Codex, Claude Code, or Pi harness by default and accepts `--harness`, and the context marker, the request plan and reviewer dispatch record the same harness. Codex has no concrete model mapping, so its model inherits and dispatch passes no override; Pi and Claude model settings never supply a Codex model. The plan records the requested model, not the observed one. Every group retains `cacheBoundary: "after_shared_prefix"`; under `GATE-EXEC-BRIEFING-PREFIX`, scoped companions follow the full shared prefix and never replace it.

The volatile tail follows that boundary and holds only values the stable renderer does not consume (besides its repeated `gate`/`head` header): `validationPosture` (no embedded newlines; the evidence file receives only `validationResultsPath`) and the per-write `loggedAt`. `acceptanceCriteria` is never volatile: it feeds the stable linked-issue heading and is recorded in `scope.acceptanceCriteria`. Volatile-only changes leave prefix bytes and hash unchanged.

**Write ordering.** The writer renders the evidence file and scoped briefings in memory, refuses a rebuild with live sentinels that would change the prefix or any hash-bound read outside it, and validates the plan/volatile tail before overwriting any referenced file; refusal preserves the prior set's bytes. Before changing a prefix, evidence file, scoped briefing or full diff, the writer MUST invalidate the previous JSON marker, then persist the stable files, volatile tail and dispatch plan, writing the JSON completion marker LAST. The prefix binds the evidence file and the full diff by sha256. A rerun with unchanged stable bytes retains the marker in place. A failed required write MUST remove the marker even when prefix bytes are unchanged; an optional diff/variant write failure keeps its fallback (rebuild pointers/hash/plan without the failed diff, or downgrade failed variants to the full briefing) only after invalidation. If cleanup also fails, report both errors and MUST NOT report success. `readGateContext`, dispatch emission and reviewer `--context-path` checks use the marker; after a failed write, repair the failure and rebuild the complete set before dispatching.

### First-wave release

<!-- rule: GATE-EXEC-FIRST-WAVE-RELEASE -->
`GATE-EXEC-FIRST-WAVE-RELEASE`: After Phase 1 builds and validates the round context and the emitter writes the bounded work orders, the gate coordinator MUST release the first reviewer wave immediately, bounded only by `resolveFanoutEffectiveConcurrency` (Phase 2). No primer spawn, lead reviewer, or other cache-warming step precedes that wave. Reviewer 1 is never required to complete, or to emit output, before the other slots of the first wave are released. Correctness, successful dispatch, fan-in, and the gate verdict MUST NOT depend on a provider cache hit or on any priming evidence; the shared prefix stays compact and is never inflated for cache economics.

Cache priming is an optional, non-semantic execution optimization. A harness or execution adapter MAY prime internally only when its capability and measured economics justify it. Priming MUST NOT change review semantics or evidence, reduce reviewer independence, serialize a completion-only lead reviewer before the wave, or become a fan-in or verdict precondition. Where cache telemetry is exposed, a round MAY record creation and read events at `<gate>-<headSha>.cache-telemetry.json` (`@dev-loops/core/loop/cache-telemetry-evidence`); `GATE-EXEC-CACHE-TELEMETRY` validates a recorded artifact. Opaque or unavailable telemetry records `cacheReuseVerified: false` with a reason: it is never described as verified reuse, and missing telemetry never fails the gate. These workflows use Pi/Claude Code agent harnesses, not a raw-API path: the conductor cannot set `prompt_cache_key` or explicit breakpoints, so do not add a verification pass or invent a cache pin. The prefix-hash, required-read hash, sentinel, same-head rebuild/retirement, and fan-in provenance checks stay load-bearing and unchanged.

<!-- rule: GATE-EXEC-VALIDATION-RESOLUTION -->
`GATE-EXEC-VALIDATION-RESOLUTION`: The preamble MUST resolve the round's validation set exactly
once, before any reviewer is dispatched, via `node <dev-loops-package-root>/cli/index.mjs gate resolve-validation`
with `--profile auto`, `--base <PR base branch>` and no `--suite`: the resolver reads the changed paths from `git diff origin/<base>...<head>` (`origin/HEAD` without `--base`),
matches them against the default branch's `validation.paths` with `resolveTargetedValidation` from
`@dev-loops/core/loop/validation-classify`, and selects the targeted `gateSuites` or, when a changed path is deleted
(the diff runs with `--no-renames`, so a rename counts as a deleted path), matches no targeted rule, the selection has an
empty `gateSuites` or the diff cannot be resolved after the trusted base configuration loads (for example no merge base), the full-repository
profile, in every mode (ADR 0165). The stale-base check of a non-`draft_gate` run uses the `--base` branch, or the default branch without the flag. An unset `origin/HEAD` is a prerequisite failure: `readBaseValidation()` refuses the trusted-base lookup and `resolveValidation()` returns typed `incomplete` before selection, so no validation runs. The coordinator derives nothing, and `--profile auto` with a `--suite` is refused at
parse time. A complete, failed or `not_configured` artifact records the selected profile; an incomplete artifact of an auto request records `auto`.
An explicit `--profile targeted --suite <name>` or `--profile full-repository` keeps its behavior. The preamble MUST persist
the result as `<gate>-<headSha>.validation.json` beside the gate-context artifact. When
that artifact exists, the briefing prefix MUST point every reviewer at it
(`write-gate-context.mjs --validation-results <path>`), and a reviewer MUST consume it
rather than executing any suite it records. A missing full result remains typed incomplete; it does not authorize a reviewer or worker to run the full suite directly. The `.devloops` `validation.mode` (ADR 0137) selects the full-profile authority: in `ci-only` mode (the consumer default) the resolver runs no local suite and writes `status: "complete"` with `authority: "ci-authoritative"` when current-head CI is green (a reviewer treats it as satisfied and raises no gate-evidence finding), `failed` when it is red, and typed `incomplete` when it is pending, missing, on another head or has no SUCCESS check ("current-head CI ran no checks"), for every profile. When the default branch declares no `validation` key (no `.devloops` file, no key, or an empty block) and the head has no CI check beyond the loop-derived ones, it writes `status: "not_configured"` with `allPassed: false` and a `warning` that starts "validation not performed": the outcome is nonblocking, never a pass, and a reviewer reports the warning once as a note and raises no gate-evidence finding (ADR 2758). An explicit `mode: ci-only` keeps typed `incomplete` for an empty rollup. In `local` mode it runs the declared `validation.fullCommand`, else the `package.json` `verify` script. When the `package.json` verify path runs, at `draft_gate` and `pre_approval_gate`, a complete passing artifact from the other lifecycle gate with the same repo, PR, head, profile, toolchain, suite list and PR title (the suites consume the title) is reused and stamped `reusedFrom: <gate>` (ADR 0163), so its suites ran at that gate; the declared `validation.fullCommand` path, `ci-only` mode and the review gate never reuse, and an unreadable PR title or any mismatch runs the suites. In `local` mode, a repo without `package.json` serves a targeted request with the declared `validation.fullCommand`, and the artifact records one suite named `full`. In `local` mode at `pre_approval_gate`, the resolver also reads CI at the PR head and records `currentHeadCi: "success"` only when the PR head is the requested head, the CI status is `success` and at least one check beyond the loop-derived ones is `SUCCESS`; in every other case, including a read that fails twice, the field is absent. The field always comes from the present call, never from a reused artifact, and it changes neither the local result nor the exit code. A same-gate, same-head rerun with an unchanged complete, failed or `not_configured` outcome keeps the existing validation file unchanged (the comparison covers every field except `generatedAt`, including suite output such as `outputTail`), so a body-only rerun keeps the briefing prefix. The mode and command come from the default branch's `.devloops` (`origin/HEAD`, never the checkout's `workflow.baseBranch`); a default branch with no `.devloops` file means the `ci-only` default. An `incomplete` resolution of a request whose arguments parsed
writes a typed incomplete artifact at the same path, stamped with the requested head, with
`status: "incomplete"`, `allPassed: false`, the `reason`, and no suites. It is incomplete
evidence, never a pass. A request that fails argument parsing, runs in a worktree
whose HEAD is not the requested head before or after the suites or after the artifact
write, or cannot confirm the worktree HEAD, removes the artifact and writes none, so the
verdict writer refuses the post as absent. The argument-parsing cleanup deletes only an
artifact inside the checkout: a parse failure under a `--tmp-root` that resolves outside
the checkout leaves that root's prior artifact in place. An exception writes the typed incomplete artifact only when a head
check at that point confirms the requested head. A failed trusted-base fetch gives a `reason` that starts with `trusted_base_fetch_failed` and a `recovery`; once `git fetch origin <branch>` succeeds, a re-run of the `recovery` command in the gate worktree at the same head replaces the incomplete artifact with the complete, failed or `not_configured` outcome. The stop applies at `pre_approval_gate` only: the coordinator re-runs step 2 once and then stops before dispatch, so that round resumes at step 2 at the same head with no commit, because no reviewer was dispatched and no verdict was posted. A round that already posted a verdict over the incomplete artifact keeps the posted-round route of `GATE-EXEC-ROUND-RETIREMENT`. A reviewer that finds the artifact absent, unreadable, incomplete,
or stamped with a different head SHA MUST report a gate-evidence finding, except that on the `review` gate no dispatched reviewer reports it, because the standalone review does not dispatch the `gate-evidence` angle; it
MUST NOT silently run the suite itself and MUST NOT treat the gap as clean. The verdict writer
enforces this rule: `upsert-checkpoint-verdict.mjs` refuses a `fanout_fanin` verdict post when
the head's `<gate>-<headSha>.validation.json` is absent, unreadable, or stamped with a different
head SHA. A typed incomplete artifact satisfies this check. The verdict writer checks only the
artifact's presence, readability and head stamp. On `draft_gate` and `pre_approval_gate` the reviewer gate-evidence finding path, not the verdict
writer, prevents a `clean` verdict over an incomplete artifact. The refusal names the artifact and `run-gate-validation.mjs`. It applies under the
same `gates.requireFanoutEvidence` condition as the durable-ledger refusal. When the round resolved its validation under an explicit `--tmp-root`, pass that same path as `upsert-checkpoint-verdict.mjs --context-tmp-root <path>` (default `tmp`).

### Phase 3 — Consolidation: fan-in synthesis and disposition ledger

`consolidate-fanin.mjs --head-sha <sha>` runs the prefix and emitted-prompt layout checks before consolidation. Missing/divergent hashes, insufficient reviewer sentinels, or a recorded prompt that does not match its inline-aligned emitted unit fail closed; stop the pass on failure. The checks and their limits are owned by `GATE-EXEC-BRIEFING-PREFIX` in [Briefing composition](gate-coordinator-fanout-contract.md#briefing-composition-invariant-prefix-first).

With `--emit-plan`, fan-in also refuses a unit artifact that its execution did not stamp (`GATE-EXEC-ARTIFACT-HEAD-STAMP`) and an artifact whose angle no plan unit lists (carried and `blocked` artifacts are exempt; the recovery is a full emission). With `--emit-plan`, `--ledger-out` and the keyed fan-in ledger record `artifactDigests`, one `sha256:<hex>` per consumed angle artifact (carried angles omitted); a re-run at the same head writes a new map from the current bytes. `write-gate-findings-log.mjs` recomputes each digest from the canonical artifact path and refuses a changed or missing file before it writes the findings log. The recovery is a full `emit-fanout-dispatch.mjs` emission, which retires the unposted round (`GATE-EXEC-ROUND-RETIREMENT`). Do not re-run fan-in or the judge on the changed artifacts: that accepts the overwritten bytes.

Pass `--expected-dispatch-units <n>` using the number of units Phase 2 actually dispatched from the successful emitter result (`count` / `units.length`). Reconcile that result with the collected reviewers. Neither `fanout.pendingGroups.length`, `fanout.wavePlan.length`, nor the per-angle artifact count is authoritative: `fanout.groups` is unsplit, the emitter may split units, and one reviewer may produce several angle artifacts. Omit the flag when no reviewer was dispatched; it accepts positive integers, not `0`.

The preflight's `pendingGroups` excludes fully completed/carried units only when the context was built with those inputs. `pendingGroups` holds cap-split units with carried angles stripped; a partial carry strips an angle without changing the unit count, and only a fully carried or completed unit lowers it. The emitter result stays the authoritative count. Do not derive a count by subtracting groups by hand. Rebuilding and carry proof remain governed by [Angle carry-forward](gate-review-sub-loop-contract.md#angle-carry-forward-fail-closed).

These checks have different coverage: the request-plan records floor and the supplied dispatch count prove that expected reviewer records exist (a shrunken caller-supplied count cannot itself detect under-dispatch); `checkFanoutAngleCoverage` in the ledger, verdict and merge-evidence consumers covers configured mandatory angles and pool membership (it does not add hardcoded `ALWAYS_INCLUDE` angles or prove every non-mandatory resolved angle ran); `consolidate-fanin --resolved-angles <json>` requires, on a computed `clean` result, that each named resolved angle has an artifact or proven carry (optional, inactive when the flag is omitted).

The conductor remains responsible for dispatching the complete resolved-minus-proven-carried set. Do not describe mandatory-only coverage or self-reported counts as proof of complete review; `checkResolvedAngleEvidence` is the optional backstop, not a default-on guarantee.

<!-- rule: GATE-EXEC-RESOLVED-ANGLE-EVIDENCE -->
`GATE-EXEC-RESOLVED-ANGLE-EVIDENCE`: when `consolidate-fanin.mjs` is invoked
with `--resolved-angles <json>` (the round's full resolved angle-name list,
e.g. `write-gate-context.mjs`'s own context artifact `resolvedAngles`
field) and the round's computed overall verdict is `clean`, every named
resolved angle MUST have either a real per-angle artifact in `--findings-dir`
or a proven carry (a name also present in `--carried-angles`, itself only
ever populated after its own carry-forward plan proof check). A resolved
angle with neither FAILS CLOSED (exit 1), naming the missing angle(s).

<!-- rule: GATE-EXEC-CACHE-TELEMETRY -->
`GATE-EXEC-CACHE-TELEMETRY`: when a round records optional cache-telemetry evidence
(`GATE-EXEC-FIRST-WAVE-RELEASE`, `<gate>-<headSha>.cache-telemetry.json`) it MUST be validated
via `@dev-loops/core/loop/cache-telemetry-evidence` `validateCacheTelemetryEvidence`
and fail closed — refusing to proceed to consolidation — when the artifact is
missing/malformed, when verified provider reuse is claimed for a harness whose usage
telemetry is unavailable/opaque (`opaque_veracity`), when verified reuse lacks a
measured create-then-read sequence (`measured_sequence`), or when the aggregate
/token report contradicts the recorded events (`aggregate_consistency` /
`token_aggregate`) or the capability record is missing
(`capability_record`). Recording telemetry is progressive/optional: a round that
never records an artifact (for example one run with `--cache-telemetry` omitted) is not newly blocked — the fail-closed path engages ONLY when the artifact
is supplied (the `--cache-telemetry` flag), so a supplied-but-invalid artifact never
passes.

<!-- rule: GATE-EXEC-EXECUTION-RECORD -->
`GATE-EXEC-EXECUTION-RECORD`: a compact per-execution-unit telemetry record
(`@dev-loops/core/loop/execution-record` `buildExecutionUnitRecord`, covering
`coordinator_phase`/`reviewer_unit`/`judge_round`/`fixer_pass`/`watch_cycle`)
MUST be validated via `validateExecutionUnitRecord` and FAILS CLOSED —
`enforceExecutionUnitRecord` throws — when the record is missing/malformed,
when a provider-token dimension (input/output/cache-read tokens) is claimed
`available:true` for a harness whose telemetry-capability profile marks it
unavailable, or when the record's own `hasUnavailableProviderMetric`
convenience flag contradicts the re-derived per-dimension availability. This is progressive/optional telemetry, not yet a mandatory fan-in input: a cycle/round that records no artifact is not
newly blocked.

<!-- rule: GATE-EXEC-EMIT-PLAN-KEY -->
`GATE-EXEC-EMIT-PLAN-KEY`: when `consolidate-fanin.mjs` is invoked with the
`--emit-plan <path>` (required once the head has dispatch-prompt records, else fan-in fails closed; the keyed `<gate>-<headSha>.emit-plan.json`
artifact from `GATE-EXEC-FANOUT-DISPATCH-EMIT` in [Gate coordinator fan-out rules](gate-coordinator-fanout-contract.md)), the plan's embedded
round key (`gate`, `headSha`) MUST match the round being consolidated — checked
with `GATE-EXEC-ARTIFACT-HEAD-STAMP`'s own trim+lowercase head compare — and a
mismatch, a missing/malformed key field, an unreadable/non-JSON plan, or a plan
given without `--gate`/`--head-sha` FAILS CLOSED (exit 1, "cannot verify
emit-plan key" / "is stamped for ... but this round consolidates ...") before any
`--out`/`--ledger-out` write. A rejected invocation writes no new output and
preserves pre-existing caller-owned files at those paths; callers MUST honor the
non-zero exit and MUST NOT infer success from path existence. The
plan is not a findings source. With it, the ledger gains a `provenance` derived
from the head-stamped artifacts, the plan units and the carry-forward plan (`--carry-forward-plan-file`); the
same ledger is also written to the keyed `<gate>-<headSha>.fanin-ledger.json`
(`buildGateFaninLedgerPath`) under `--tmp-root` (the root the plan was emitted under; a stale keyed file is removed once the emit-plan key is verified and the path is the canonical emit-plan path, before any later refusal or write; a run refused by either guard leaves a prior keyed file in place), and a plan with a fresh unit but zero dispatch-prompt
records of its gate at the head FAILS CLOSED. Fan-in refuses (exit 1, no write) an `--emit-plan` that is not the canonical emit-plan path (`buildGateEmitPlanPath`) for the resolved `--tmp-root`, and a verified `--emit-plan` lifts the over-budget `--ledger-out` requirement because the keyed ledger is the durable record. The gate-context bundle's
`fanout.groups` stays authoritative. The plan names the freshly dispatched
units whose pull receipts fan-in requires. On the sanctioned fan-out
path, `write-gate-findings-log.mjs` resolves the keyed emit plan and the keyed fan-in ledger under `--context-tmp-root` (default `tmp`) and needs no manual provenance step. With the emit plan present, an omitted `--execution-mode` records `fanout_fanin`, an explicit `inline_single_agent` is refused, and a missing fan-in ledger is refused (the refusal names `buildGateFaninLedgerPath`). With only the per-angle findings dir present, an omitted `--execution-mode` and `inline_single_agent` are both refused. In `fanout_fanin` mode, when the keyed fan-in ledger exists, the writer takes `provenance`, `verifiedItems` and `overallVerdict` from it, never from `--findings-file`. The writer applies the correspondence guard of `GATE-EXEC-EMIT-PLAN-KEY` to the keyed plan: the full round key (`repo`, `pr`, `gate`, `headSha`), the same angle set and group per angle, one reviewer identity per emitted
unit, and no under-reported `distinctReviewers` count. Carried rows are outside
the fresh emit plan and remain governed by the carry-forward proof. The keyed fan-in ledger is the only provenance source: the writer ignores a `provenance` field in the findings input, and without the ledger the log carries no provenance. The plan is a guard only: it never supplies findings.

Merge the parallel reviewer findings into one consolidated fix plan with the
sanctioned fan-in CLI:

```
node <dev-loops-package-root>/cli/index.mjs gate consolidate-fanin --repo <owner/name> --pr <n> --findings-dir <dir> --head-sha <sha> \
  --gate <draft_gate|pre_approval_gate> --expected-dispatch-units <n> \
  --out <path> --ledger-out <path> --spec-authority <identity-path> \
  --emit-plan <path> \
  --jq '.severityCounts' \
  [--carried-angles <json> --carry-forward-plan-file <carryForwardPlanPath>]
```

(`scripts/loop/consolidate-fanin.mjs`), a thin wrapper over the pure `consolidateFanin` pass from `@dev-loops/core/loop/gate-fanin`, never manual concatenation and never an inline interpreter over the artifacts. Pass `--head-sha <sha>` (the round's reviewed head) on every round (the fail-closed stamp rule is `GATE-EXEC-ARTIFACT-HEAD-STAMP`); `--gate` applies that gate's `blockCleanOnFindingSeverities` to the overall verdict (omitted: the shipped `["high"]` default). This ONE invocation reads the per-angle artifacts directory and emits `findingsJson` (`--out <path>`, the nested per-angle shape `upsert-checkpoint-verdict.mjs --findings-json` accepts, clean angles included) and the `{ overallVerdict, overallVerdictBasis, findings, verifiedItems?, artifactDigests?, priorItems?, followUpFromHead?, provenance? }` wrapper (`--ledger-out <path>`; `artifactDigests?` and `provenance?` are present only with `--emit-plan`; `priorItems?` and `followUpFromHead?` are present only on `review`), the exact `--findings-file` input `write-gate-findings-log.mjs` and `post-gate-findings.mjs` accept (the former threads `overallVerdict` into the durable ledger, #1616; the latter ignores it). It upserts the mandatory `pr-checklist` entry when asked (`--pr-checklist clean`, the fan-in bookkeeping entry; the pre-approval unchecked-box block of #1877 enforces completeness, see [Acceptance Criteria Verification](acceptance-criteria-verification.md)). Its stdout result carries `overallVerdict`, `severityCounts` (the true, unbudgeted totals) and the `out`/`ledgerOut` paths; narrow it with `--jq '.severityCounts'` (as above). It FAILS CLOSED (exit 1, naming the offending angles) when any per-angle artifact is malformed or itself blocked, so fix or re-run the offending reviewer first.

`--carried-angles <json>` (a JSON array of angle-name strings, Phase 1.2's `plan.carried[].angle` values) upserts a clean entry with no findings and `carriedFromHead: <A>` for every named angle with no Phase 2 artifact, so a carried angle stays visible to `findingsJson`, the mandatory-angle coverage check and the posted verdict comment (an angle whose artifact was never written and is NOT named here is invisible to the CLI). `--carried-angles` is PAIR-REQUIRED with both `--gate` and `--carry-forward-plan-file <absolute path>` (the keyed plan file of Phase 1.2, the one carry-forward input); the plan is the proof, checked against the SAME `angleReviewSurface` predicate `resolve-angle-carry-forward.mjs` uses, so the two can never drift. Given without its pair, or given a name that predicate refuses (a configured mandatory angle, a hardcoded `ALWAYS_INCLUDE` angle (`gate-evidence`/`renderer-security`/`pr-description`), or an unmapped/unknown angle) or absent from the plan's own `carried` list, the CLI FAILS CLOSED (exit 1) rather than mint a fabricated clean entry. On the `review` gate (ADR 2149) only an always-run angle is refused: the follow-up round carries by the dynamic selection, so an angle without a declared review surface carries when the plan lists it. The emitted `carriedFromHead` field marks ONLY an angle this flag declares (an upserted entry, or an existing artifact whose own headSha is not the current head), so `--out`'s own shape, not just the ledger's `provenance.perAngle`, distinguishes carried from fresh. Only a clean angle carries; the CLI refuses a declared angle whose prior-head artifact is not clean (a verdict other than `clean` or any finding), so re-run that angle, and refuses a plan entry with a `prevVerdict` other than `clean` or with findings (ADR 3959).

`--out`/`--ledger-out` are also rejected at
parse time (exit 1) when they resolve to the same path as each other, or when
either resolves to a direct top-level sibling of the artifacts inside
`--findings-dir` (a subdirectory of `--findings-dir` is fine — artifact
discovery is top-level-only).

The render budget limits the visible-comment shape (`--out`), never the complete `--ledger-out`. The CLI measures fit through `upsert-checkpoint-verdict.mjs`'s renderer. It halves each finding's summary cap down to 16 characters, retaining real finding text, angles and verdicts. Never replace findings with synthetic omitted-count or local-ledger-pointer markers: a runner-local ledger is not visible to GitHub readers.

| Render result | Consolidation output |
| --- | --- |
| Fits, including after truncation | Per-angle findings in `--out` if requested; `commentBudgetExceeded` absent. |
| Still too large at the 16-character floor; `--ledger-out` supplied | Exit 0, `commentBudgetExceeded: true`, `findingsJson: []`; withhold `--out` and remove any stale file at that path. The full ledger remains available. |
| Still too large; no `--ledger-out` | Fail closed (exit 1): stdout alone is not a durable record for the sanctioned ledger/post path. |

After successful consolidation, the [Gate comment command](../copilot-pr-followup/SKILL.md#mandatory-gate-comment-command-contract) caller MUST check that `--out` exists before passing `--findings-json <path>`; an absent path fails closed with ENOENT. For a withheld round, omit `--findings-json` and pass the durable `--findings-ledger`. Omitting `--findings-json` does not remove the `--findings-severity-counts` requirement: a `clean` verdict under a gate with `blockCleanOnFindingSeverities` configured still requires it, regardless of execution mode, unless a clean `--findings-ledger` is passed: the counts then derive from the ledger, and an explicit `--findings-severity-counts` still wins.

Coverage follows `GATE-EXEC-ANGLE-COVERAGE` through shared `checkFanoutAngleCoverage`:
the verdict writer checks `--findings-json`, or, when absent, the matching
`--findings-ledger`'s `provenance.perAngle`. This applies to every `fanout_fanin` post
without structured findings, not only budget-withheld rounds. Missing mandatory angles
or invalid provenance fail closed when the gate requires mandatory angles; foreign
angles fail unless `gates.rejectForeignAngles: false` explicitly selects warning mode.
A gate with no mandatory angles does not require either proof artifact, but valid
supplied provenance still undergoes angle-name and pool checks. Every check uses the
gate's resolved pool; the independent merge-evidence read remains a backstop.

A withheld round MUST write the complete log with `write-gate-findings-log.mjs`
(provenance is derived from the keyed fan-in ledger) and pass `--findings-ledger` to the verdict post. Independently of
`gates.requireFanoutProvenance` (default `false`), gates with mandatory angles have these guards:

- `upsert-checkpoint-verdict.mjs` refuses a `fanout_fanin` post lacking BOTH
  `--findings-json` and `--findings-ledger`, naming the missing proof flags.
- `write-gate-findings-log.mjs` refuses a `fanout_fanin` write when the keyed fan-in
  ledger supplies no provenance, writes no ledger, and names the mandatory angles.
  Its default `inline_single_agent` mode (applies only when neither an emit plan nor a
  reviews dir exists at the head) is exempt from that absence guard. Coverage is checked
  whenever the keyed fan-in ledger supplies provenance.
- `detect-checkpoint-evidence.mjs` rejects absent/invalid mandatory-angle provenance
  by default. Only the CI verifier uses `--skip-fanout-ledger-check`; sanctioned
  pre-merge checks MUST NOT use that flag.

`commentBudgetExceeded: true` exactly means `--out` was withheld. On withheld rounds,
`findingsJson: []` is a rendering result, not zero findings: pass the consolidation's
true `severityCounts` through `--findings-severity-counts` (when absent, a clean `--findings-ledger` supplies them; an explicit value still wins) so the posted
`**Findings summary:**` digest retains real totals. The complete ledger always does.

Consolidation:

- collate findings from all review angles
- classify each finding: `high`, `medium`, `low` (defects), or `question`/`nit` (non-defects). Severity is the reviewer's advisory weight only; deferral is a DISPOSITION that only the judge sets (fan-in leaves every finding `unjudged`) and that gate close applies per thread (`GATE-EXEC-THREAD-DISPOSITION`), so no severity is spelled "defer", and a severity/round eligibility rule is never sufficient merit for closure. Calibrate severity to CONSEQUENCE, not diff size: a defect that breaks correctness on a reachable path, or opens a fail-open / security / fail-closed gap, is at least `medium` — never `low` — no matter how small the change; `low` is reserved for a real defect with no operator-visible consequence. Under-labeling such a defect as `low` is a calibration defect: the internal gate must rate it comparably to an external reviewer. Every resolve-without-fix reply for a low, medium, or nit MUST include an `Examined on merits:` rationale identifying the finding and its scope, acceptance-criteria, fix-window, or filing-bar basis; a severity-only dismissal is non-conforming. The pre-rename spellings (`must-fix`, `worth-fixing-now`, `nice-to-have`, `defer`) are normalized to their canonical replacement on read. A `question` never blocks (ADR 0345): a judge `act` on an all-`question` cluster stands as `defer`. `GATE-EXEC-THREAD-DISPOSITION` owns the question, reject-close and nit semantics, and `GATE-EXEC-DEFERRAL-RECORD` owns body-filed deferral.
- write the disposition ledger: every finding receives a severity classification and a
  disposition (unjudged, accepted-for-fix, deferred, needs-answer, disputed, or operator_acknowledged) —
  fan-in leaves every finding unjudged and only the judge disposes it
- produce a merged findings artifact
- determine the overall gate verdict. The ledger keeps the consolidator's severity
  `overallVerdict` for a round that is not fully judged. A judged round is one in which every
  finding carries a judge disposition; a partly judged ledger keeps the fan-in verdict and the
  severity floor. The posted review verdict of a judged round
  depends only on the judge act list (ADR 0089 as amended, `GATE-COMMENT-VERDICT-VALUES`):
  - `clean`: the judge act list is empty, whatever the severities (except
    the `GATE-EXEC-NO-DEAD-END` body-only post (ADR 0271) clears medium, low or nit PR-body act items that are not fail-open and not from a security angle at any round, ADR 0332, and except the low-only draft exit of `GATE-EXEC-NO-DEAD-END`)
  - `findings_present`: the judge act list is not empty
  - `blocked`: the gate could not complete or a hard blocker prevented a verdict

Ledger content and write-before-comment sequencing are owned by
`GATE-EXEC-DISPOSITION-LEDGER` in [Gate fixer rules](gate-fixer-contract.md#disposition-ledger-and-durable-logging).

<!-- rule: GATE-EXEC-POST-BEFORE-FIX -->
`GATE-EXEC-POST-BEFORE-FIX`: The round's findings MUST be visible on the PR **before** the
fix cycle in Phase 4 begins, so they are auditable and Copilot/humans are aware of them.
Fixes MUST NOT be applied until that trail exists. The trail is the round's own verdict
review (`GATE-COMMENT-SINGLE-SURFACE`): its inline finding comments plus the body-filed
findings under the verdict fields, posted by `upsert-checkpoint-verdict.mjs --findings-ledger
--spec-authority <identity-path>` (the same identity artifact from the Spec-context seam in [Gate judge rules](gate-judge-contract.md),
threaded onto the posted verdict record by default — issue 2008 / ADR 0061 AC1) in one call, so
the findings and the verdict land together and no separate post step can be
skipped or reordered. The disposition ledger is written before that post
(`GATE-EXEC-DISPOSITION-LEDGER`) and regardless of it. `emit-fixer-work-order` enforces this order: it refuses an act-list work order with `verdict_not_posted` until the verdict review for that gate and head is posted on the PR. Two exceptions. First, the red-CI carried act list (ADR 0311): when `gate upsert-verdict` refuses the post for red current-head CI, an `--act-list-file` accompanying `--ci-file` is fixed without a posted verdict, and the `stale_act_list` binding of each item to the head's round ledger replaces the posted-verdict trail. Second (ADR 0282, issue 2752 slice 4): a verdict posted at the latest earlier ledger head of the gate stands for the PR head when that head is an ancestor, every PR blob is identical at both heads with no conflict-resolution hunks, the PR head has no findings ledger of its own, the base delta touches no PR path and the merge base is unique. That seam (`fixerEmitCarryAccepts`) applies the `carry_verdict` predicate of `GATE-EXEC-BASE-MERGE-VERDICT-CARRY`, records nothing and returns no verdict marker.

`post-gate-findings.mjs` renders the same findings a SECOND time, as a consolidated marker-tagged PR issue comment grouped by severity. It is governed by `gates.postFindingsComments` (resolved via `resolveGatePostFindingsComments(config)`, default false / opt-in) and no-ops with a `skipped` result unless a repo explicitly turns it on; nothing in the gate flow requires it, and a repo that opts in accepts duplicated finding text on a second surface. The comment is bounded by GitHub's per-comment character limit: a large round drops individual findings, least-urgent first (across every less-urgent severity before touching a more-urgent one), never posts an over-limit body, names what was omitted in the posted comment and points at the disposition ledger; a round that cannot fit even with every finding dropped, nor with only its single most-urgent finding kept, fails the post closed rather than reporting success. The ledger (always complete, never bounded) is the one surface that guarantees every finding of a large round.

Because the findings ride the verdict review itself, they occupy the same post-verdict, pre-fix slot relative to Phase 4: unresolved threads exist on the PR before any fix is attempted. On `pre_approval_gate`, an unresolved review thread forbids the gate's own next actions, which is why that slot matters there; `draft_gate` keeps the same slot for uniformity.
