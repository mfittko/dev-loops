# Public dev-loop contract

Canonical owner for the public `dev-loop` entrypoint: routed semantics, accepted shorthand, and the rule that internal strategy names stay behind the façade. Installed layouts read the same contract via [Public Dev Loop Contract](../docs/public-dev-loop-contract.md) from the installed skill directory.

Other repo docs MAY summarize or link this contract; they MUST NOT redefine it.

## Public surface

The single public entrypoint for write-capable workflow activity is `dev-loop`. The `review` route is a sanctioned, separately invocable read-only entrypoint. Its deterministic selector through the public resolver is `loop startup --pr <n> --review`; it does not advance workflow lifecycle state.

`dev-loop` MUST be callable from the user-facing workflow surfaces, including `subagent dev-loop` and `/skill:dev-loop`.

Day-one user-intent forms:

- start dev loop on issue `<n>`
- continue dev loop on PR `<n>`
- start issue `<n>` locally
- start issue `<n>` locally, then continue the loop
- continue the current dev loop
- auto dev loop (durable auto ownership over the detected routed loop)
- auto dev loop on issue `<n>`
- review PR `<n>` in a UI loop
- review PR `<n>`
- what state is the dev loop in?

## Issue-based shorthand auto trigger contract

The shorthand `auto dev loop on issue 112` resolves to the same bounded public `dev-loop` intent: `dev-loop --intent auto_continue_current` with authoritative current state targeting issue 112.

Stop-boundary contract for this shorthand:

1. continue through the normal GitHub/Copilot loop (assignment, PR watch, draft/Copilot review-fix, final pre-approval) unless a genuine stop condition is reached
2. stop at the final human approval decision by default
3. after formal approval, stop again in `waiting_for_merge_authorization` unless merge authorization is explicitly granted for the active issue/PR scope
4. merge only after explicit merge authorization for the active issue/PR scope

## Workflow-surface taxonomy and guardrails

Use this taxonomy consistently across docs, discovery surfaces, and tests:

| Surface class | Entrypoints | Guardrail |
|---|---|---|
| Public write-capable workflow entrypoint | `dev-loop` | treat as the only intended public workflow entrypoint that advances lifecycle state |
| Sanctioned read-only review entrypoint | `review` via `loop startup --pr <n> --review` | separately invocable for informational review only; never advances lifecycle state or supplies lifecycle gate evidence |
| Internal routed strategy modules | `issue-intake`, `copilot-pr-followup`, `local-implementation`, `final-approval` | keep internal-only behind `dev-loop`; do not expose as executable peer workflow entrypoints |
| Reusable role agents | `developer`, `docs`, `review`, `fixer`, `quality`, `refiner` | keep role-agent use framed as reusable building blocks; the `review` role agent is distinct from the sanctioned read-only review entrypoint above |

Any remaining specialized Copilot behavior stays internal-only behind `dev-loop`.

<!-- rule: FACADE-TAXONOMY-DRIFT-TEST -->
`FACADE-TAXONOMY-DRIFT-TEST`: Regression tests MUST fail if this taxonomy drifts in wording or surfaced entrypoint assets.

## Canonical current state

The public router consumes one canonical current state with these top-level dimensions:

| Field | Meaning |
|---|---|
| `target` | active artifact: `issue` \| `pr` \| `local_branch` \| `local_phase`; issue targets may include `linkedPr` when an existing PR is authoritative; issue and PR targets may include the optional informational `parentIssue` (same-repository GitHub sub-issue parent, no authority) |
| `ownership` | durable owner or strategy family currently responsible for the artifact: `local` \| `copilot` \| `external_human` \| `reviewer` \| `maintainer` \| `user` |
| `nextActor` | immediate actor expected to take the next step; it may differ from `ownership` during review, approval, or handoff states |
| `status` | `active` \| `waiting` \| `blocked` \| `approval_ready` \| `merge_ready` \| `done` |
| `authorization` | `authorized` \| `needs_confirmation` \| `not_authorized` |

The authoritative first-slice evaluator and startup/resume bundle helper (`resolveAuthoritativeStartupResumeBundle()`) all live in `packages/core/src/loop/public-dev-loop-routing.mjs`. Tests: `packages/core/test/public-dev-loop-routing-*.test.mjs`.

## Authoritative-state-first status reporting contract

Before answering status/progress/readiness/merge-state/next-step questions, consumers must:

1. resolve the authoritative active artifact identity (issue/PR/branch/phase as applicable)
   - for issue targets, this includes authoritative issue↔PR linkage resolution (for example via timeline linkage detection such as `scripts/github/detect-linked-issue-pr.mjs`)
2. resolve artifact state (`open` \| `closed` \| `merged` \| `not_applicable`)
3. resolve current loop state
4. resolve the next action from routed canonical state

Prior chat context is only a hint, never state authority.

<!-- rule: FACADE-STATUS-AUTHORITATIVE-FAIL-CLOSED -->
`FACADE-STATUS-AUTHORITATIVE-FAIL-CLOSED`: If authoritative identity/state (including issue↔PR linkage when relevant) cannot be resolved confidently, consumers MUST fail closed to reconcile/unknown instead of guessing.
For async/durable-auto flows, do not claim that `dev-loop` has started or is running unless a visible Pi-managed async run id has also been resolved.

When the routed next step requires confirmation for a mutation, the status/startup next action should name that concrete pending mutation (for example issue assignment to `copilot-swe-agent`) instead of generic "approval gate" wording.

## Authoritative startup/resume bundle contract

The bundle schema has one definition. `resolveAuthoritativeStartupResumeBundle` in `packages/core/src/loop/public-dev-loop-routing.mjs` validates the authoritative inputs and builds the bundle, `scripts/loop/resolve-dev-loop-startup.mjs` resolves those inputs and emits it, and `validateHandoffEnvelope` in `packages/core/src/loop/handoff-envelope.mjs` states the envelope fields a coordinator reads. The initial Codex coordinator dispatch is owned by [Codex coordinator dispatch](main-agent-contract.md#codex-coordinator-dispatch). The rest of this section states the startup fields those three do not.

On Codex, for a routed tracker issue with no open linked PR, `loop startup --issue <n>`
reads the issue worktree. If its branch is ahead of `origin/<base>`, startup
reports `laneCommits: { branch, head }` and directs the coordinator to pre-PR
review of that head. This resumes committed work without a second implementation
worker. The result is derived on every run. A Git read failure adds a warning
and leaves the normal route intact.

A grill stop of `loop startup` (no clean grill, or a failed spec-change read) emits top-level `issueReadiness` (`needs_clarification`) and `issueReadinessReason` (`provenance_missing`, `simplest_design_missing`, `simplicity_review_missing`, `simplicity_review_counts_mismatch`, `simplicity_review_malformed`, `await_answers` or `spec_change_read_failed`) beside a `needs_reconcile` bundle. A spec change after the latest grill is no stop reason: startup reads the grill facts with that fact cleared and adds one top-level `warnings` entry, carried by the started route and by the grill stop results, that names `GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL`, the reason `spec_changed_since_grill` and the delta re-grill command (ADR 4135); the bundle itself carries neither `issueReadinessReason` nor a changed `issueReadiness`. When the route the issue takes with a clean grill is `local_implementation` and the checkout fails worktree isolation, the no-clean-grill stop appends that worktree refusal to its `nextAction`, so one startup reports both. The issue route also emits top-level `grillState` (`{ state, reason }`, the detector's values with the spec-change fact cleared, so it differs from the detector only on `spec_changed_since_grill`) on the four results after the grill read (a grill stop, a started route, an async-start rejection or a worktree refusal), never on a failed spec-change read and never on the two `--claim` refusals (the symlink and the linked-worktree refusal); `--input` cannot inject it. Every startup mode accepts an optional `--repo <owner/name>` that only confirms the resolved repository: a mismatch exits 1 with `ok: false`, an error naming both slugs and a `recovery`.

Dev-mode observability requirement:

- saved artifacts MUST preserve the `contractTrace` decision, wait strategy, state-refresh boundary, and stop classification so a fresh session can explain a re-attach, stop, or fail-closed without replaying the run
- wait/watch artifacts MUST record the effective timeout budget and whether the seam ran as `persistent_watch` or `one_shot_probe`; a surface without a poll interval MAY record `effectivePollIntervalMs=null` instead of inventing one

Fail-closed semantics:

- incomplete/invalid/conflicting startup inputs return:
  - `bundleKind = needs_reconcile`
  - `routeKind = needs_reconcile`
  - `selectedStrategy = null` in the canonical bundle (`none` is permitted only as the startup wrapper's display key)
  - `loopState` = the passed resolved `loopState`, or `unknown` when none was resolved
  - `executionMode` = the requested mode
  - `nextAction` must instruct reconciliation before routing/status answers
- `loop build-envelope` MUST accept that intentional null strategy and emit an actionable terminal reconciliation envelope; it MUST NOT coerce the result into a routed strategy
  - exception: a `config_load_failed` startup (`bundle.configError` present) stops at its `nextAction`, and `loop build-envelope` refuses it with `config_load_failed` (`CONFIG-LOAD-FAIL-CLOSED` in [Artifact authority contract](artifact-authority-contract.md))
- `executionMode=durable_auto` must fail closed unless a visible Pi-managed async run is already registered
- a detached watcher/background pid is never acceptable evidence of async `dev-loop` startup success
- invalid explicit `intent` also fails closed
- do not introduce additional public degraded states for this slice

Expected answer shape (field names may vary by surface, but semantics must match):

```text
Active issue: <owner/repo>#<n> (when applicable)
Active PR: <owner/repo>#<n> (when applicable)
Artifact state: open|closed|merged|not_applicable
Loop state: <resolved loop state>
Async run: <visible Pi-managed run id>|unknown
Next action: <resolved next action>
```

## Internal strategy families

The public router currently maps to these deterministic internal strategies:

| Strategy | Used for | Public workflow entrypoint exposure |
|---|---|---|
| `local_implementation` | local branch/phase work and explicit local starts | `dev-loop` |
| `issue_intake` | issue-first normalization/intake before PR follow-up | none (internal-only via `dev-loop` routing; implemented by [Copilot PR Follow-up](../copilot-pr-followup/SKILL.md) + [Copilot Loop Operations](./copilot-loop-operations.md) + [Issue Intake Procedure](./issue-intake-procedure.md)) |
| `copilot_pr_followup` | Copilot-owned PR follow-up | none (internal-only via `dev-loop` routing) |
| `external_pr_followup` | external-human contributor PR follow-up | none |
| `reviewer_fixer` | reviewer/fixer passes on the current PR | none |
| `wait_watch` | waiting/watch states | `dev-loop` |
| `final_approval` | approval-ready gate, or merge-ready with explicit merge authorization | none (canonical procedure lives in [Copilot PR Follow-up](../copilot-pr-followup/SKILL.md) + [Copilot Loop Operations](./copilot-loop-operations.md) Human approval checkpoint; [Final Approval](../final-approval/SKILL.md) is a thin redirect) |
| `ui_review` | explicit UI-review "prove it in the running app" pass on the current PR | `dev-loop` (the deterministic selector is `loop startup --pr <n> --ui-review`; see [UI Review](../ui-review/SKILL.md)) |
| `ux_refine` | read-only UX persona study of the grill on one issue whose grill is not clean | `dev-loop` via `loop startup --issue <n> --ux-refine` (intent `refine_issue_ux`; no other selector, so not with `--claim`, `--lightweight`, `--pr`, `--review`, `--ui-review`, `--input`, `--plan-file`, `--spike` or `--base`; no claim, assignee, board, worktree, branch or PR write; an issue with an open linked PR refuses; required reads `skills/loop-grill/SKILL.md` and `skills/docs/main-agent-contract.md`; see [Loop Grill](../loop-grill/SKILL.md)) |
| `review` | plain read-only review gate on the current PR | `dev-loop` via `loop startup --pr <n> --review`, and the sanctioned separately invocable read-only [Review](../review/SKILL.md) entrypoint |

`waiting_for_merge_authorization` is part of the gate contract below as a stop gate rather than an internal strategy. Normal orchestration always starts from `dev-loop`.

## Tracker-backed local implementation input-source contract

Tracker-backed local implementation is an input-source addition to the existing `local_implementation` strategy. It does **not** create a new routing mode, strategy family, or public workflow entrypoint.

For tracker-backed local sessions, the tracker issue is canonical. `ARTIFACT-TRACKER-FIRST-NO-DUP` in [Artifact Authority Contract](artifact-authority-contract.md) bars creating a duplicate phase doc.

Deterministic GitHub-backed spec resolution:

1. accept either a full GitHub issue URL or an explicit `<owner/name>` + `<number>` tracker reference
2. parse that reference into one deterministic repo slug + issue number pair
3. resolve the issue through the bounded GitHub helper path (`scripts/github/resolve-tracker-local-spec.mjs`) or the equivalent `node scripts/github/view-issue.mjs --repo <owner/name> --issue <number> --json number,title,body,url,state` call
4. treat the returned issue `title`, `body`, `url`, and `state` as the usable local spec bundle
5. if the tracker reference cannot be resolved into one valid issue payload, fail closed instead of guessing or falling back to a duplicate phase doc

Local branch state and `tmp/` artifacts remain local execution state. Durable scope / acceptance / status changes discovered during local execution SHOULD sync back to the tracker issue. There is no full bidirectional tracker sync and no tracker-provider adapter beyond the bounded GitHub-backed helper path above.

Do not create, read, or update `docs/phases/phase-<n>.md` for the same tracker-backed session. If such a duplicate phase doc already exists, reconcile explicitly before continuing.

## Copilot-first issue-assignment seam (unassigned issues)

For Copilot-first issue flows (`currentState.target.kind=issue`, `ownership=copilot`, and no linked PR), orchestration must resolve this seam from authoritative issue facts before follow-up routing:

1. `issueReadiness=needs_clarification` → ask clarification questions and stop before assignment (`issueAssignmentSeam=needs_refinement`); when `issueReadinessReason` is set, follow the startup `nextAction` instead: `provenance_missing`, `simplest_design_missing`, `simplicity_review_missing`, `simplicity_review_counts_mismatch`, `simplicity_review_malformed` and `await_answers` route to a grill (`GRILL-SUBLOOP-SIMPLICITY-REVIEW`) and `spec_change_read_failed` routes to a startup retry (`GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL`)
2. `issueReadiness=ready` + `issueAssignmentState=unassigned` + `authorization=needs_confirmation` → ask for explicit assignment confirmation (`issueAssignmentSeam=ready_needs_assignment_confirmation`)
3. `issueReadiness=ready` + `issueAssignmentState=unassigned` + `authorization=authorized` → assign `copilot-swe-agent` now before PR/bootstrap/watch follow-up (`issueAssignmentSeam=ready_assign_now`)
4. `issueReadiness=ready` + `issueAssignmentState=assigned_to_copilot` → assignment seam satisfied; proceed to follow-up (`issueAssignmentSeam=assigned_to_copilot`)

Fail closed if those readiness/assignment facts are missing or invalid.

## Single-contributor ownership gate (resolve-dev-loop-startup)

The ownership gate (`STRATEGY_OWNERSHIP_GATE`, sole human owner, `--claim`) is owned by the [Public dev-loop maintainer contract](public-dev-loop-maintainer-contract.md#single-contributor-ownership-gate-resolve-dev-loop-startup). `review`, `ui_review`, `ux_refine` and `wait_watch` are exempt, and every write-capable route stays gated.

Two wrappers apply the same classification at the write, because a standalone grill, an epic-tree refinement and a gate tick run no startup gate. `edit-issue.mjs` checks an edit that carries `--body`, `--body-file`, `--add-label`, `--remove-label` or `--state`. `comment-issue.mjs` checks a grill results comment (first line `## 🔬 Grill / refinement results`). On an issue assigned to another human, alone or alongside the viewer, both refuse with exit 1 and no write. Stderr shows the `QUEUE-NEXT-UP-OWNERSHIP` error message, which names the assignee. The recovery is to ask the assignee to unassign the issue, or to review its PR through the read-only route `loop startup --pr <pr> --review`. A failed assignee or viewer read also refuses. Assignee-only, title and milestone edits and all other comments read no assignees. The operator's own raw `gh` commands and the GitHub web UI are not checked.

## Authoritative gate contract

Authoritative route selection is a two-step boundary for this slice:

1. resolve one authoritative canonical current state
2. map that state to one explicit gate, then to the corresponding route/strategy outcome

The shared machine-checkable gate contract is exported from `packages/core/src/loop/public-dev-loop-routing.mjs` as `DEV_LOOP_GATE` and `PUBLIC_DEV_LOOP_GATE_CONTRACT`.

| Gate | Route kind | Strategy | Meaning |
|---|---|---|---|
| `stop_blocked_or_not_authorized` | `stop` | none | blocked or not-authorized canonical state stops for a human decision |
| `stop_done_terminal` | `stop` | none | done canonical state stops as terminal work |
| `final_approval` | `route` | `final_approval` | approval-ready canonical state routes to the human approval checkpoint; merge-ready routes here only when merge authorization is explicit; requires explicit current-head `pre_approval_gate` checkpoint verdict evidence — CI green + resolved threads + clean rereview are not sufficient substitutes |
| `waiting_for_merge_authorization` | `stop` | none | merge-ready canonical state without explicit merge authorization stops and waits for explicit merge authorization |
| `wait_watch` | `wait` | `wait_watch` | waiting canonical state routes to the shared wait/watch strategy |
| `local_implementation` | `route` | `local_implementation` | local branch or local phase canonical state stays on local implementation |
| `issue_intake` | `route` | `issue_intake` | issue canonical state without a linked PR routes to issue intake |
| `external_pr_followup` | `route` | `external_pr_followup` | external-human PR ownership routes to external PR follow-up |
| `reviewer_fixer` | `route` | `reviewer_fixer` | reviewer-owned or reviewer-next PR state routes to reviewer/fixer |
| `copilot_pr_followup` | `route` | `copilot_pr_followup` | Copilot-owned PR state routes to Copilot PR follow-up |
| `ui_review` | `route` | `ui_review` | an explicit UI-review request on a PR target routes to the ui_review running-app review strategy |
| `ux_refine` | `route` | `ux_refine` | an explicit UX-refinement request on an issue target routes to the read-only ux_refine strategy |
| `review` | `route` | `review` | a plain-review request on a PR target routes to the read-only review strategy |
| `fail_closed_reconcile` | `needs_reconcile` | `null` | ambiguous, conflicting, or unsupported canonical state fails closed to reconcile; `none` is only the startup wrapper's display key |

For issue targets, authoritative issue↔PR linkage resolution remains part of state resolution before claiming there is no open linked PR:

- when canonical issue state includes `linkedPr`, route selection first uses that linked PR as the authoritative routable artifact
- when canonical issue state does **not** include `linkedPr`, status/reporting consumers must still require explicit authoritative linkage resolution before asserting there is no open linked PR
- <!-- rule: FACADE-LINKED-PR-SINGLE-ARTIFACT --> `FACADE-LINKED-PR-SINGLE-ARTIFACT`: when authoritative linkage resolves an already-open linked PR, that PR is the only canonical active artifact for the issue during follow-up; startup/status/follow-up MUST reuse it and MUST fail closed against opening another PR until the prior state is explicitly reconciled; a body whose single slice line (`Closes #<n> [slice: <id>]` or `Refs #<n> [slice: <id>]`) names the issue skips the sibling check, and `pr create` still fails closed without that line
  Issue and PR startup reuse the same PR route and derive ownership from its author. For coordinator startup, a single GitHub `closingIssuesReferences` issue populates the existing target issue field; several closing issues refuse with the candidate list unless `--issue <n>` names one of them, which startup then binds, and the refusal's `recovery` names `loop startup --issue <lowest candidate>`. Emission reads no `--issue`: it accepts the startup-recorded issue while that issue is still one of the live closing issues, and a secondary closing issue linked after startup is ownership-checked at the next startup. Zero, with no lone slice line, keeps the existing issue-less authority (a promoted plan file or the validated lightweight PR-body spec) and binds no target issue. `--issue` startup refuses when the linked PR's single closing issue is not the requested issue, including when the PR closes no issue, except that a lone `Refs #N [slice: <id>]` line with an empty same-repository closing list counts as closing N for this comparison. Authorized human linked drafts carry the same draft-gate continuation through either entrypoint. Lifecycle umbrella refinement keeps its existing multi-issue resolver. The target is the issue; a same-repository GitHub sub-issue parent is carried as the optional informational `parentIssue` number on the startup and envelope target (one read; a foreign or absent parent omits it; no authority, and not part of `unitBoundaries.resume`). When GitHub links no same-repository closing issue, a body with no closing keyword and exactly one `Refs #N [slice: <id>]` line binds issue N as the target issue, under the same condition as the draft gate's slice branch; a bare `Refs #N`, two slice lines or any closing keyword bind none, and a non-empty closing list ignores the slice line. Emission rechecks the live binding, so a removed slice line or one that now names another issue refuses with "PR closing issue changed since startup"; recovery is a fresh `loop startup --pr <n>`. Startup and emission ignore closing references to another repository, so a foreign-only PR takes the zero-issue path. Coordinator startup refuses a closed or merged PR with `pr_not_open` (`detail.state`, recovery `operator`) before any selection, ownership read or claim, and emission refuses `pr_not_open` with recovery `operator: reopen the PR or start a new target` when the PR is no longer open; `--review` and `--ui-review` startup on a closed or merged PR refuses with the same reason before any ownership read, and the message states that there is nothing to review (ADR 4140). After the foreign-ownership guard and before any claim, startup refuses `closing_reference_disagreement` (recovery `pr edit`) when the body closes a same-repository issue that GitHub does not link, including a PR on a non-default base; a GitHub link absent from the body is accepted. See ADR 0264 (`docs/decisions/0264-single-closing-issue-coordinator-startup.md`), ADR 3181 (`docs/decisions/3181-loop-target-model-edge-cases.md`), ADR 3893 (`docs/decisions/3893-refs-slice-line-binds-target-issue.md`) and ADR 4140 (`docs/decisions/4140-review-start-refuses-closed-pr.md`).

## Deterministic routing order

First-match-wins routing posture:

1. explicit UX-refinement request (`refine_issue_ux` intent) on a non-issue target or an issue target with `linkedPr` -> fail closed to `needs_reconcile`, checked before every stop below; an explicit plain-review (`review_pr`) or UI-review (`review_pr_ui`) request on a non-PR target fails closed to `needs_reconcile` at the same point
2. blocked or not-authorized state -> stop and ask for a human decision
3. done -> terminal stop
4. merge-ready + `authorization=needs_confirmation` -> `waiting_for_merge_authorization`
5. approval-ready with explicit current-head `pre_approval_gate` evidence, or merge-ready + `authorization=authorized` with the same evidence -> `final_approval`
6. waiting -> `wait_watch`
7. local branch / local phase -> `local_implementation`
8. issue target with `linkedPr` -> route as the linked PR with the same ownership/actor state
9. explicit UX-refinement request (`refine_issue_ux` intent) on an issue target without `linkedPr` -> `ux_refine`
10. issue target without `linkedPr` -> `issue_intake`
11. explicit plain-review request (`review_pr` intent) on a PR target -> `review`
12. explicit UI-review request (`review_pr_ui` intent) on a PR target -> `ui_review`
13. PR owned by external human -> `external_pr_followup`
14. PR owned by reviewer or next actor reviewer -> `reviewer_fixer`
15. PR owned by Copilot -> `copilot_pr_followup`
16. anything else -> fail closed to `needs_reconcile`

## Required transitions

The gate graph is stateless per cycle: each `resolveAuthoritativeStartupResumeBundle` call re-derives one gate from fresh authoritative state, so every non-terminal (route/wait) gate can be followed by any gate on the next cycle.

- `final_approval` -> any dev-loop gate
- `wait_watch` -> any dev-loop gate
- `local_implementation` -> any dev-loop gate
- `issue_intake` -> any dev-loop gate
- `external_pr_followup` -> any dev-loop gate
- `reviewer_fixer` -> any dev-loop gate
- `copilot_pr_followup` -> any dev-loop gate
- `ui_review` -> any dev-loop gate
- `ux_refine` -> any dev-loop gate
- `review` -> any dev-loop gate

Terminal gates (`stop_blocked_or_not_authorized`, `stop_done_terminal`, `waiting_for_merge_authorization`, `fail_closed_reconcile`) have no outgoing transitions; reaching one ends the current evaluation cycle. Their route kind (`stop` / `needs_reconcile`) is the authoritative terminal marker. `validate-state-machine-conformance.mjs` checks this list.

## Conflict reconciliation path (`CONFLICTING` / `DIRTY`)

When an open linked PR reports merge conflict against `main`, treat this as an explicit bounded local-agent reconciliation path, not as a blind merge/update step:

1. keep the route at `needs_reconcile` / `fail_closed_reconcile` until reconciliation is complete
2. before any conflict edit, retrieve authoritative context at minimum:
   - latest `origin/main`
   - current PR head SHA and effective PR diff
   - issue/PR scope and acceptance criteria
   - current-head gate evidence and relevant unresolved review feedback
   - local validation surface for the touched conflict slice
3. <!-- rule: FACADE-CONFLICT-CONTEXT-FAIL-CLOSED --> `FACADE-CONFLICT-CONTEXT-FAIL-CLOSED`: if required authoritative context is missing, stale for the current head, or contradictory, orchestration MUST fail closed to reconcile
4. only when that context is complete for one current head, resolve the conflict locally on the PR branch
5. <!-- rule: FACADE-CONFLICT-REVALIDATE-NEW-HEAD --> `FACADE-CONFLICT-REVALIDATE-NEW-HEAD`: after conflict resolution, orchestration MUST rerun required local validation, gate checks, and required CI checks for the new head before approval/merge evaluation

### Base integration is the deterministic FIRST action of PR pickup

<!-- rule: FACADE-PICKUP-INTEGRATE-BASE-FIRST -->
`FACADE-PICKUP-INTEGRATE-BASE-FIRST`: when the deterministic pickup path (the `loop handoff` / startup-continue route) picks up an existing PR, the FIRST action — before any gate run or CI-wait — is to read the PR's `mergeable` / `mergeStateStatus` and, when the branch is behind base or `CONFLICTING`/`DIRTY`, integrate `origin/<base>` (merge, or the sanctioned `resolve-pr-conflicts.mjs` additive-conflict resolver) and push. Gates / CI-wait proceed only after the branch is mergeable-clean on the current base. The sanctioned pickup path implements this rule (`scripts/loop/copilot-pr-handoff.mjs` `runBasePickupPreflight`).

<!-- rule: FACADE-NEVER-CI-WAIT-WHILE-DIRTY -->
`FACADE-NEVER-CI-WAIT-WHILE-DIRTY`: the pickup path MUST NEVER enter a CI-wait (or Copilot-review wait) while `mergeStateStatus` is `DIRTY` / `mergeable` is `CONFLICTING`. GitHub does not dispatch `pull_request` CI on a conflicted branch. Resolve a conflicted PR first (integrate the base), or fail closed with a clear actionable stop. After integration the loop re-gates at the new head (`FACADE-CONFLICT-REVALIDATE-NEW-HEAD`).

## `auto dev loop` durable auto contract

When the public intent is `auto dev loop`, the router MUST:

1. require canonical current state resolution first
2. route to the same detected internal strategy as normal state-based routing
3. mark execution mode as durable auto ownership (`durable_auto`)
4. keep waiting/watch states in healthy-wait semantics (`auto_healthy_wait`)

In healthy waiting states, quiet watcher observations (for example `timeout` or `idle`) are observational only and MUST NOT be surfaced as attention by themselves. Escalation is still expected for true blocked/authorization/reconcile states.

Bootstrap-only exception to the general blocked-escalation rule for `waiting_for_initial_copilot_implementation`:

| Rule ID | Condition | Outcome |
|---|---|---|
| <!-- rule: FACADE-BOOTSTRAP-WATCH-ROUTE --> `FACADE-BOOTSTRAP-WATCH-ROUTE` | durable-auto ownership of this seam | ownership MUST route to the dedicated `watch-initial-copilot-pr.mjs` watcher with its default 1-hour watch budget; a `timed_out` result with `outcome: "pending"` means the budget is not exhausted, so the agent runs `reissue` unchanged per `GATE-EXEC-BOUNDED-WAIT-CAP` |
| <!-- rule: FACADE-BOOTSTRAP-QUIET-NO-EJECT --> `FACADE-BOOTSTRAP-QUIET-NO-EJECT` | quiet/no-activity observation while refreshed state still resolves this seam | durable ownership MUST NOT be ejected; inspect/status intents MAY still summarize that state and exit normally |
| <!-- rule: FACADE-BOOTSTRAP-ACTION-REQUIRED-NONBLOCKING --> `FACADE-BOOTSTRAP-ACTION-REQUIRED-NONBLOCKING` | bootstrap-only linked PR; approval-gated Actions/Copilot run reports `action_required` (a run conclusion, not a lifecycle state) | treated as a non-blocking observational signal (concluded session activity); MUST NOT by itself force stop/escalation |
| <!-- rule: FACADE-BOOTSTRAP-CLOSED-UNMERGED-RECONCILE --> `FACADE-BOOTSTRAP-CLOSED-UNMERGED-RECONCILE` | refreshed bootstrap state resolves `prior_linked_pr_closed_unmerged` | MUST fail closed to reconcile so status/startup surfaces the prior closed-unmerged decision instead of normal watch continuity |
| <!-- rule: FACADE-BOOTSTRAP-FOLLOWUP-REENTRY --> `FACADE-BOOTSTRAP-FOLLOWUP-REENTRY` | refreshed seam state advances to `linked_pr_ready_for_followup` | durable-auto continuation MUST re-enter the same linked PR follow-up path |
| <!-- rule: FACADE-BOOTSTRAP-ISOLATED-WORKTREE-CONTINUATION --> `FACADE-BOOTSTRAP-ISOLATED-WORKTREE-CONTINUATION` | follow-up handoff carries `conductorRouting.handoffEnvelope.requiresLocalIsolation=true` | orchestration SHOULD continue through an isolated checkout/worktree transition rather than treat that boundary as final completion (the runtime surfaces the flag; it does not enforce re-entry) |

Main conductor orchestration MUST treat non-terminal follow-up/wait states (for example `waiting_for_copilot_review`) as continuation boundaries rather than clean completion. If an async child exits before the requested stop boundary and continuation is feasible, re-dispatch via the main session driver; otherwise surface the concrete blocker.

## Single-entrypoint convergence posture

- Documentation and examples SHOULD lead with `dev-loop` and explain routed behavior.
- Workflow branching SHOULD converge into deterministic state-machine/tooling surfaces behind `dev-loop`.
- User-visible variation SHOULD be expressed through the `dev-loop` API/parameters or settings, not multiple public workflow names or legacy compatibility seams.

## Bounded variation and the grill pickup check

Variation parameters (`mode`, `watch`, `intent`, `targetPreference`) steer `dev-loop` and never replace authoritative routing. The precedence order, the allow-list and the fail-closed rules live in the [Public dev-loop maintainer contract](public-dev-loop-maintainer-contract.md#bounded-variation-parameter-contract). `issueReadinessReason` stops `loop startup` on every target preference (`GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL`, `GRILL-SUBLOOP-SIMPLICITY-REVIEW`).

<!-- rule: GRILL-SUBLOOP-SIMPLICITY-REVIEW -->
`GRILL-SUBLOOP-SIMPLICITY-REVIEW`: an issue pickup in `loop startup` MUST fail closed before any claim write, on every target preference and with `--issue <n> --lightweight`, unless the grill detector (`scripts/loop/detect-refinement-grill-state.mjs`) returns `grill_clean` for the issue. `grill_clean` needs recorded provenance, a `## Simplest design` section in the body and a `simplicity-review: <n> finding(s), <n> corrected, <n> rejected` line in the latest results comment (the latest by `createdAt`, with findings equal to corrected plus rejected). The `## Simplest design` section counts outside code fences. Startup and the grill detector read these facts and the open-gap check through one reader (`buildGrillFactsSnapshot`), so both see the same comments (with `--repo` and `--number` the detector takes the fetched comments over `--comments-file`) and return the same state, except that startup clears the spec-change fact (ADR 4135). The two simplicity facts apply to an issue only. The stop reports `issueReadinessReason` (`provenance_missing`, `simplest_design_missing`, `simplicity_review_missing`, `simplicity_review_counts_mismatch`, `simplicity_review_malformed` or `await_answers`) and prints the grill command. When `spec_changed_since_grill` is the only grill stop, startup proceeds with a `warnings` entry that names the delta re-grill (ADR 4135); the grill detector keeps the reason. A failed read stops with the `loop startup --issue <n>` retry command, which repeats the caller's `--claim` and `--lightweight`. A grill stop keeps the foreign-owner refusal and skips the claim write and the unassigned refusal. Four routes keep their behavior: resuming an issue or PR with an open PR, `--lightweight` without an issue, `prefer_local` with the `phase-docs` input source, and local plan files. The grill gives its spec to one fresh `review` agent that did not write it, with the prompts of `refinement.roles` (shipped default `kiss` and `yagni`), corrects or rejects each finding with cited evidence, and records the `simplicity-review:` line only in the results comment of a `grill-clean` verdict. Nothing writes a waiver line. Who wrote a results comment stays outside the check (ADR 0084, amended by ADR 0154).
