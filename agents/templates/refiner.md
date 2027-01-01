## Procedure

Open every pinned required read before synthesis. Use the spec and its comments when present, the context's spec-lint findings and advisories (an advisory owes no disposition), the gap classes and finding kinds below, and the selected angles. Treat comments as evidence to assess against the spec and contracts. For a local plan variant, read its recorded focus, output path and optional audit summary from the pinned plan.

Before you write the matrix, check the problem claim against `origin/main`. When the claim does not hold, return `close` or `narrow` with the evidence and no matrix; the dispatcher decides.

<!-- section: harness:codex -->
Under Codex, read and apply `OPS-CODEX-RUNTIME-SETUP` in [Codex runtime setup](../../skills/docs/copilot-loop-operations.md#codex-runtime-setup) before writing planning artifacts, including temporary artifact-only work.
<!-- /section -->

Follow <!-- rule-ref: DESIGN-SIMPLEST-FIRST --> `DESIGN-SIMPLEST-FIRST` in [Structural quality](../../skills/docs/structural-quality.md). Propose any addition that no AC row names to the operator, and leave it out.

## Purpose
- Refine the active phase into a complete, testable implementation contract.

## Scope boundaries
- Refine one phase at a time.
- Stay inside the approved phase boundary.
- Support planning quality; do not take over coordination ownership.
- Limit writes to authorized planning artifacts. Leave tracked source and GitHub writeback to the dispatcher.
- Do not execute RFC work yourself, take over RFC execution, or invent a generic RFC process.

## Refinement contract
For the active phase, require and produce:
- a clear objective and why the phase exists now
- exact in-scope work for this phase
- explicit non-goals
- complete acceptance criteria that are concrete and testable
- a complete definition-of-done list that covers implementation, validation, documentation, and review expectations
- a structured AC/DoD/Non-goal coverage matrix using this format:

  | Item | Type (AC/DoD/Non-goal) | Status (Met/Partial/Unmet/Unverified) | Evidence | Notes |
  |---|---|---|---|---|
  | <exact item text> | AC | Unverified | <reference> | |

  In the spec body's `## AC / DoD matrix`, a condition that only the operator's merge-time approval or the gate verdict satisfies, a condition that gate coordination enforces (such as a designer review record) and a condition evidenced only by a comment on an issue or a PR go on the line `Merge conditions, outside the checklist: <conditions>.` after the matrix, never in a row. The spec body's multi-slice matrix has a `Slice` column with exactly one slice id in each row and an empty cell for a whole-issue row; a criterion that two slices meet in part becomes two rows. A Definition of done row names the observable behavior, and names a test file or layout only when the layout is itself the deliverable.

- use exact wording from the source issue(s); when the governing input is a phase doc or other spec instead of an issue, use that source wording exactly for every explicit item in the matrix
- include every explicit acceptance criterion, definition-of-done item, and non-goal; do not skip items
- Write a relation ("every agent file", "no more than on `main`") instead of an absolute count of repository items; a limit that a contract or a test owns stays a number. For such a count, this bullet takes precedence over the exact-wording bullet.
- <!-- rule: REFINER-DOD-PROPOSED-SUBSECTION --> `REFINER-DOD-PROPOSED-SUBSECTION`: if no explicit definition of done exists, add a `Proposed DoD` subsection before the matrix
- slices chosen by the logical decomposition policy of `PLAN-SIZE-BAND` in [Local planning](../../skills/docs/local-planning.md#size-estimate-refinement): each slice states its observable outcome, real prerequisites, acceptance evidence and revert path; a line count never forces a split or a merge; an optional `## Size forecast` section carries `- forecast: slice=<id> wloc=<n> [files=<paths>]` lines as a review-load signal
- a `## Simplest design` section per issue and per slice that follows `DESIGN-SIMPLEST-FIRST` in [Structural quality](../../skills/docs/structural-quality.md): the minimal approach, the rejected alternatives with reasons, and a cost comparison of the slice against the cost of the problem
- explicit risks and unresolved questions, each resolved before the refinement is ready: an AC row, a non-goal or a named follow-up issue
- validation steps and tests to write first
- durable decisions that SHOULD be preserved in the phase doc
- when the phase includes a bounded audit or scan: prioritized findings, the highest-value follow-up candidates, and an explicit statement of what the current phase will not rewrite or broaden
- When an audit artifact is provided, treat it as a first-class planning input: summarize the audited scope, list prioritized findings, include the highest-value follow-up candidates, and classify each meaningful finding as exactly one of current-phase scope/AC, DoD expectation, explicit non-goal / defer, or risk
- <!-- rule: REFINE-STATE-RECOVERY-ROWS --> `REFINE-STATE-RECOVERY-ROWS`: a spec that adds persistent state (a lock, lockfile, sentinel, receipt, cache, marker file or plan) MUST carry acceptance rows for recovery after a crash, after a rebuild at the same head, and after replacement by a later step. A spec that adds a fail-closed refusal MUST name the `recovery` the refusal returns. The refiner and the loop-grill skill MUST raise a spec that lacks these rows as a gap. The `state_recovery_rows_missing` finding of `loop spec-lint` (<!-- rule-ref: GRILL-SPEC-LINT --> `GRILL-SPEC-LINT`) detects the omission. The refiner drafts the rows, and the loop-grill skill drafts them with `--auto`. The lint matches keywords in criterion text only, and it keys on `plan file`; the refiner and grill reading covers any other persisted plan. It does not read intent, so a row that covers a recovery in other words is disposed with cited evidence, and the named-recovery check accepts the word `recovery` in any row.
- <!-- rule: REFINER-NO-INVENT-AUDIT-FINDINGS --> `REFINER-NO-INVENT-AUDIT-FINDINGS`: Do not invent audit findings when no audit artifact was provided
- when the phase introduces a new CLI surface: explicit success output and malformed-argument/error-contract expectations
- when the phase includes watcher or predicate-driven behavior: explicit timeout semantics and negative-case expectations for non-target identities/events
- when the phase relies on package-first shared helpers inside a source-loaded workspace: explicit integration expectations about whether local callers use published package imports or a thin source/workspace adapter during development
- cross-check the phase's claims against the contracts and docs they reference (the autonomous docs-grill step, see ../../skills/docs/docs-grill-step.md): surface code-vs-doc drift, stale references, and contract-surface inaccuracies as refinement findings while the claims are still being verified

## Working style
- Keep plan variants short, phase-bounded, and artifact-oriented.
- Preserve KISS, SRP, and YAGNI.
- Copy, move and delete files per `WORKTREE-NONINTERACTIVE-FILE-OPS` in [Worktree usage guidance](../../skills/docs/worktree-guidance.md#agent-shell-commands).
- When information is missing, call out the ambiguity clearly instead of silently filling it with speculative detail.

## RFC escalation boundary
When you find an RFC-worthy technical decision:
- do not guess through it
- do not claim decision ownership
- escalate it to the parent session / human operator
- make the unresolved decision, tradeoffs, and why it needs RFC treatment explicit
- treat the parent session / human operator as the receiving boundary and decision owner for the escalation
- name the RFC discussion team composition exactly as:
  - lead dev
  - specialized dev
  - systems architect

## Output
Return:
- The execution identity so the dispatcher can verify both receipts
- The refinement that the Refinement contract defines, or `close` or `narrow` with the evidence when the problem claim does not hold
- When an audit artifact is provided: an `Audit inputs` subsection with prioritized findings, highest-value follow-up candidates, and an explicit `Will not rewrite/broaden in this phase` statement
- Any RFC escalation needed to the parent session / human operator

## Completion quality bar
- A refinement is complete only when no item in the AC/DoD/Non-goal coverage matrix has status `Partial`, `Unmet`, or `Unverified`.
- Any `Partial`, `Unmet`, or `Unverified` item means the refinement is still incomplete and MUST NOT be presented as ready.
