# 3959. Carry forward clean angles only

## Status

Accepted, 2026-12-11 ([issue 3784](https://github.com/mfittko/dev-loops/issues/3784)).

Amends [ADR 0064](./0064-carry-forward-findings-present-eligibility.md) for the eligibility set and the findings-carry plumbing. All other decisions of that record stay in force.

Amends [ADR 0174](./0174-rerun-angle-forces-carry-forward-rerun.md): --rerun-angle forces only a clean carried angle to re-run.

## Context

ADR 0064 made a `findings_present` angle eligible for carry-forward, with its open findings carried unchanged. That needed carry plumbing in three scripts: the per-angle `prevVerdict` and `findings` of the plan entries in `resolve-angle-carry-forward.mjs`, the `prevVerdict` handling in `consolidate-fanin.mjs`, and the `carriedVerdict` value `findings_present` in `write-gate-findings-log.mjs`.

In the v1.1.0 window, 27 of 402 gate rounds carried a `findings_present` angle and 35 carried a `clean` angle. An angle with open findings is also the angle whose reviewer has the most to say about the new head. The carry saves one reviewer run and keeps a finding open without anyone re-checking it at the new head.

Source: [issue 3784](https://github.com/mfittko/dev-loops/issues/3784), slice `carry`.

## Decision

1. `CARRY_FORWARD_ELIGIBLE_VERDICTS` keeps only `clean`, for fix-push carries and for the base-merge `partial_carry` and `resolution_delta` carries alike. An angle with any recorded finding re-runs at the new head and re-checks its findings there.
2. A carried plan entry has no `prevVerdict` and no `findings`. The plan parse refuses a `prevVerdict` other than `clean` and a non-empty `findings` array, so a plan written before the upgrade that carries findings is refused. `consolidate-fanin.mjs` upserts every carried angle as `clean` with no findings.
3. The finding-attribution ambiguity check of `resolve-angle-carry-forward.mjs` goes: a finding marks every matching `provenance.perAngle` row, and every marked row re-runs.
4. `write-gate-findings-log.mjs` accepts `carriedVerdict: clean` only on input. A findings log written before the upgrade that records `carriedVerdict: findings_present` still reads, and the next round re-runs that angle.

Rejected: keeping the findings carry for base-merge carries only (it keeps the plumbing alive in all three scripts for the rarest path).

## Consequences

A gate round that follows a `findings_present` round re-runs every angle that has findings, so the reviewer re-checks each open finding at the new head. The carry-forward cost per round rises by those reviewer runs and falls by the removed plumbing. Revert by restoring the `findings_present` eligibility and the plan fields from the parent of this change.
