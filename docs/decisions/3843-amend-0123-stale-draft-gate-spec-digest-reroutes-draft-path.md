# 3843. Amend ADR 0123 and ADR 0314 so a stale draft_gate spec digest reroutes the draft path and retires the posted round

## Status

Accepted, 2026-12-06 ([PR 3845](https://github.com/mfittko/dev-loops/pull/3845), [issue 3843](https://github.com/mfittko/dev-loops/issues/3843)).

Amended by [3782](./3782-tripwire-drops-contract-doc-trigger-and-standing-waiver.md): decisions 1 to 4 (the stale `draft_gate` spec digest reroute) are removed. Decision 5 (a same-head whole-round rebuild retires a posted round whose recorded spec digest differs) stays in force.

Amends [ADR 0123](./0123-adr-tripwire-early-surface.md) for decision bullet 4 only. [ADR 0252](./0252-waiver-reads-the-converged-source-ledger.md), [ADR 0301](./0301-matrix-path-only-spec-change-keeps-waiver-proof.md) and [ADR 3828](./3828-amend-0252-carried-pre-approval-gate-waiver-source.md) stay in force unchanged.

Also amends [ADR 0314](./0314-gate-rebuild-retires-the-stale-round.md) decision line 20 ("A round with a posted verdict at that head ... is never retired automatically") for the stale-spec case only.

## Context

ADR 0123 bullet 4 gives `resolve_adr_tripwire` for a tripwire block with clean current-head `draft_gate` evidence. `loop gate-coordination` did not compare the verdict's recorded `specDigest` with the issue's current spec. `pr waive-adr-tripwire` does, and it refuses `spec_digest_mismatch` when the issue body changed beyond the ADR 0301 tolerance.

A re-grill that adds a matrix row for a contract doc and also edits other spec content then has no exit. Gate-coordination routes only `resolve_adr_tripwire`, and the waiver refuses. This happened on [PR 3842](https://github.com/mfittko/dev-loops/pull/3842), where the lane trimmed the issue body by hand to escape.

The Copilot finding on [PR 3845](https://github.com/mfittko/dev-loops/pull/3845) showed that the routed same-head round was refused by `retireStaleRound`, so the new route still ended in a refusal.

Source: [issue 3843](https://github.com/mfittko/dev-loops/issues/3843).

## Decision

1. On a draft PR with a tripwire block and exactly one linked issue, `loop gate-coordination` reads the recorded `draft_gate` `specDigest` at the head whose sealed ledger holds it (`draftGateLedgerHead`) and compares it with the issue's current spec (`specDigestCurrency`).
2. A digest that differs beyond the ADR 0301 tolerance, or that has no prior issue body revision, makes the verdict stale. A stale verdict is not ready evidence. The existing draft path applies: `run_draft_gate`, or that path's CI and refused-round stops. `mark_ready_for_review` is never allowed.
3. An equal digest, a missing ledger digest or a failed history read keeps `resolve_adr_tripwire`.
4. The waiver writer and `gate-coordination` share both helpers. The waiver refusals and their texts are unchanged.
5. On a same-head context rebuild with a prefix change (a whole-round call), `retireStaleRound` retires a posted round whose sealed findings log records a `specAuthority.specDigest` that differs from the loaded spec digests. The ledger is kept as a retained round, and every unit reruns, including the spec-reading angles. An equal digest, a missing digest or a call that is not a whole-round call keeps the refusal. The match is exact digest inequality. A tolerated ADR 0301 edit takes the `resolve_adr_tripwire` route, so it never reaches a same-head re-gate.

This replaces ADR 0123 bullet 4 only for the stale case. A fresh same-head round rewrites the ledger with the current `specDigest`, and the waiver then accepts it.

## Rejected alternatives

- Widen the waiver tolerance to accept any edit. It drops the spec-currency proof the waiver relies on.
- Check spec currency at every route. It adds ledger and history reads to every run, and it widens the routing change beyond the deadlock.
- A second routing branch in `applyEarlySurfaceGuard`. It duplicates the refused-round route and skips its act-blocker and body-only cases.
- A history- and tolerance-aware retirement check. It needs GitHub reads in the context builder for a case that never reaches it.

## Consequences

A PR whose re-grill changed the spec beyond the tolerance gets a fresh `draft_gate` round instead of a dead end, and no hand-trimmed issue body is needed. The common case (equal digest or a tolerated matrix-path edit) routes as before. Draft coordination now reads one ledger and one issue body history on a draft PR with a tripwire block.
