# 0261. A sealed delta record is taken over or protected, never deleted

## Status

Superseded by [0337](0337-gate-fix-pass-pushes-in-the-full-phase-no-delta-review.md) — 2026-11-30 ([issue 2937](https://github.com/mfittko/dev-loops/issues/2937)).

Amends decisions 6, 7 and 9 of [ADR 0255](./0255-code-range-delta-without-fixer-plan.md). Every other decision of that record stays in force.

Amends decision 2 of [ADR 0218](./0218-slice-a-cap-round-chain-and-single-child-join.md): `no_cap_round` is the one non-failure condition below the cap, and `cap_round_unresolved` is reported only for a cap reached with an unprovable ledger or a throw.

Superseded by ADR 0324 (issue 3461), slice 2, for the chain and reviewer-only clauses: the code of those clauses is deleted.

## Context

PR 3138 stopped at the "Remaining" row of ADR 0255 that named `rm -f <record> <record>.seal` for a sealed non-clearing record with another ref set or an off-history candidate. The operator deleted a round 4 record. That destroyed valid clearing evidence and changed nothing.

## Decision

- Rule: the reviewer-only run takes over a sealed non-clearing record (`needs_fix`) at the baseline whatever its ref set or candidate, because such a record is never clearing evidence. The takeover continues the prior record's invocation count, so the bound of 3 holds, and a record at invocation 3 refuses `bounded_out`, `restart_on_replacement_pr`.
- A sealed `locally_clear` record of another act set stays protected. Its refusal names the chain-end command when its refs equal the derived refs and its candidate is on the head's history, and otherwise the replacement-PR restart. A record that carries an extension stays protected as before.
- `resolveCapRoundFixed` reports `no_cap_round` below the cap and `cap_round_unresolved` only for a cap reached with an unprovable ledger or a throw. This amends decision 2 of ADR 0218, which named `cap_round_unresolved` for every null return. `no_cap_round` is the one non-failure condition and has no `CAP_ROUND_REFUSAL` entry.
- No refusal for a sealed record names `rm` or any other record deletion.
- An unsealed record keeps the rule of decisions 6 and 7: it is taken over only when it is non-clearing over the same refs with no extension and a candidate on the head's history. Any other unsealed record refuses `unsealed_record` with the remedy `rm -f <record> <record>.seal` and a rerun, which restarts the invocation count.
- ADR 0261 replaces the sealed-record clause of the last "Remaining" row of ADR 0255: the sealed non-clearing case is closed by the take-over, and a sealed `locally_clear` record of another act set with another ref set names the replacement-PR restart.

## Consequences

A sealed record is never deleted by a remedy, so clearing evidence survives a handoff. A crash that leaves an unsealed pair costs one invocation restart. The gate-review contract rule `GATE-EXEC-ROUND-CAP-CHAIN-EXTEND` states the behavior, and `test/loop/check-pre-push-delta.test.mjs` and `test/loop/cap-round-no-dead-end.test.mjs` prove it.
