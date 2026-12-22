# 4202. A posted clean verdict makes a closed round clean for the base-merge round

## Status

Accepted, 2026-12-21 ([issue 4202](https://github.com/mfittko/dev-loops/issues/4202)).

Amends [ADR 0197](./0197-closure-round-survives-a-base-only-merge.md) and [ADR 3793](./3793-one-round-ceiling-replaces-the-cap-clear-machinery.md): the clean-round test of the base-merge closure round also reads the posted verdict.

## Context

A clean posted verdict can stand beside a ledger that holds `findings_present`, because an operator decision or a coordinator decline closes an act item without a ledger write. After a base-only merge, gate coordination asked for a new round and `write-gate-context.mjs` refused it with `closure_delta_no_pr_own_change`, because it read only the ledger. When the merge was not a `carry_verdict`, the verdict did not carry either, and the PR had no route to merge.

## Decision

1. A closed round is clean when its ledger is clean, or when the newest visible verdict of that gate is `clean` and its head matches the round head. The head differs from the current head.
2. `write-gate-context.mjs` takes the posted verdict from the coordination context it already loads. When that context is not available, the ledger alone decides.
3. Both `closure_delta_no_pr_own_change` refusals carry a `recovery`.

Rejected alternatives: carrying the whole verdict on `partial_carry` (ADR 0303), rewriting the ledger at the clean post, repeating the poster's closure rules in the context writer, and dropping the clean-round test.

## Consequences

A base-only merge after a posted clean verdict gets a round over the whole PR-own diff. A `findings_present` round without a clean posted verdict still goes to the fixer.
