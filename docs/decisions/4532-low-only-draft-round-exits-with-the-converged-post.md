# 4532. A low-only draft round with a delivered fix exits with the converged post

## Status

Accepted, 2026-12-25 ([issue 4532](https://github.com/mfittko/dev-loops/issues/4532), operator decision of 2026-12-25).

Amends [ADR 0339](./0339-low-floors-at-reject-from-draft-round-2.md), [ADR 4083](./4083-judge-kept-low-reaches-the-fixer.md), [ADR 0337](./0337-gate-fix-pass-pushes-in-the-full-phase-no-delta-review.md) and [ADR 3852](./3852-fixed-act-close-accepts-carried-clean-angle.md) for this case only.

## Context

A `draft_gate` round whose accepted findings were all low or nit led to another full draft round after the fix. In the v1.3.0 window this happened 68 times. 49 of those rounds had nothing to act on, 15 found low problems and 4 found a medium one.

## Decision

1. A judged `draft_gate` round posted `findings_present`, whose accepted findings are all low or nit, with a delivered fix, takes the converged post `{ fixerCommit }` in place of another draft round, at every round number. `GATE-EXEC-NO-DEAD-END` states the conditions.
2. The fix is delivered when the handoff of the act-list `draft_gate` fixer order of the reviewed head names another head that the current head contains. No other commit counts, and a pending handoff (`ciState`, ADR 4326) delivers no fix, also when CI turns green later.
3. The post records `clean` with the `**Converged:**` line. This `clean` means the draft exit and is no proof that a reviewer checked the fix.
4. The close resolves a gate thread when every marker on it is an accepted low or nit code finding of the converged round, without a later review round (the ADR 3852 condition does not apply).

Rejected: any PR commit after the reviewed head as proof, a site coverage record per finding, and a `findings_present` draft verdict that the ready check accepts.

## Consequences

A medium problem that the skipped round would have found, also one that the fix adds, is left to `pre_approval_gate`, which reviews the fixed head in full. In the v1.3.0 window 4 of 68 such rounds found one. The operator accepts this loss. A fixer that skips one finding without a decline still has its thread closed, and a `pre_approval_gate` reviewer can raise the finding again.
