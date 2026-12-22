# 2149. The review gate runs a follow-up round at a new head

## Status

Accepted, 2026-12-16 ([issue 2149](https://github.com/mfittko/dev-loops/issues/2149)).

Builds on [ADR 0021](./0021-gate-fanout-build-once-seed-many.md) for the build-once bundle and on [ADR 0030](./0030-angle-carry-forward-fail-closed.md) for the carry rule of the lifecycle gates. Both stay in force.

Amended by [4162](./4162-review-follow-up-follows-a-posted-round.md): decision items 1, 3 and 4 now follow only a closed ledger that was posted, and a posted review shows the earlier item status as "addressed", "still open" or "not checked".

## Context

The operator reviews PRs of human authors with the standalone `review` gate. When the author pushes fix commits, the only sanctioned approve needed another full round: the union of the draft and pre-approval angle sets on the full PR diff, 35 angles with the shipped config. On 2026-12-15 a fix in one test file and one README took 37 angles. On 2026-12-16 four PRs with docs-only fixes took 15 to 30 minutes each.

The `review` gate had no carry-forward, because `resolve-angle-carry-forward.mjs` knows only the lifecycle gates. No reviewer was told to check the operator's earlier comments either.

## Decision

1. A `review` round at head B follows the latest closed `review` ledger of another head (head A) as a follow-up round. The bundle holds the PR-own change since A, built with the scoped-round diff. The context records `scope.followUpRound`. It never sets `scope.closureRound`, which the judge work order reads as a lifecycle cap round.
2. The round dispatches the angles that the dynamic resolution of both lifecycle gates selects for that change (mandatory and always-run angles included), the angles with a finding at A, and `pr-comments` when an earlier item exists. Every other angle carries from A. A rebuild at the same commit after a PR body edit also dispatches the angles that read the PR body (`GATE-EXEC-BODY-ONLY-RERUN`). The context writes the carry plan, and fan-in and the ledger list the carried angles with A.
3. The round is a full round on the full PR diff, with the reason in `scope.fullRoundReason`, when no closed ledger of another head exists, the PR-own change cannot be computed or is empty, or a `review` angle is absent from the ledger of A (a carried angle counts as present).
4. The earlier items are the review threads that the authenticated user opened and the open findings and not-addressed `priorItems` of the ledger of A that no such thread covers. Only `pr-comments` answers them, in `priorItems`. Fan-in records `addressed`, `not_addressed` or `not_checked`. No `priorItems` content refuses a round. The posted review lists each item with its status and names A.
5. The `review` gate selects by the dynamic resolution where the lifecycle gates use the carry rule of ADR 0030. The carry rule re-runs every angle without a declared surface and every angle that shares a base unit with one, so a docs-only delta re-runs 22 of 35 angles and a test-and-docs delta re-runs all 35. The dynamic selection reads the delta itself. The `review` gate also has no judge and no verdict chain that a wrongly carried angle could hide in, since the operator decides after the preview.

Rejected: a carry resolver for `review` (it dispatches the same units as the triage fix and touches the resolver, the emitter, the fan-in and the runbook); a fan-in refusal for a missing `priorItems` answer (the replacement pass treats the finished unit as complete, so the round would stop without a ledger); deriving `addressed` from the absence of a repeated finding (a reviewer that skips an item would count as proof); rebuilding the previous round from the posted GitHub review (the body holds no verified per-angle verdict).

## Consequences

With the shipped config, a docs-only follow-up of a PR with a linked issue dispatches 9 angles on a small diff, and 10 with `pr-comments`, where a full round of the same PR dispatches 35. The operator sees every earlier item that is not addressed in the submit question. A lost local ledger loses the cheap path and keeps the answers for GitHub threads. Revert by reverting the change: a ledger with the new fields still reads, because the older reader ignores them.
