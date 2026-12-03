# 0343. An operator defer or reject sticks across rewordings

## Status

Accepted — 2026-11-30 ([issue 3577](https://github.com/mfittko/dev-loops/issues/3577)).

Amends [ADR 0205](./0205-operator-focus-work-order-field.md) and [ADR 0291](./0291-fixer-focus-items-carry-reply-disposition-and-thread-binding.md): an operator `reject:` closes an act item like `defer`, and both decisions bind a reworded repeat. Widens the `resurfaces` match of [ADR 0185](./0185-draft-gate-round-cap-and-post-convergence-no-code-commit.md) from the same defect to the same defect in other words. The records stay unedited.

Amended by [ADR 3749](./3749-contract-drift-since-v1012.md): the writer keeps `resurfaces` for an operator-decided fingerprint whatever file the rewording cites.

Amended by [ADR 3544](./3544-operator-focus-directive-channel.md): the fixer binds an operator focus item to any finding of the act list's round ledger, not only an escalated cap-ledger finding.

## Context

An operator decision is a fingerprint item of the operator focus file. The fingerprint hashes the summary text, so a reviewer who rewords a decided finding in the next round produces a new fingerprint. The judge marked the rewording `act` again. The operator decided it again in every round, and on PR 3689 the repeat ended in a `round_cap_reached` stop. A `reject` had no typed form and closed nothing.

## Decision

A fingerprint item whose trimmed `decision` starts with `reject:` (case-insensitive) closes its act item for routing, as `defer` does. The three readers of the closed set read `closedFingerprints`.

The judge emitter lists the deferred and the rejected fingerprints in the work order as `operatorDeferred` and `operatorRejected`. When a cluster repeats a `priorActItems` entry, also in other words, the judge sets `resurfaces`. `applyJudgeDispositions` turns an `act` whose `resurfaces` names such a fingerprint into `reject` or `defer`, before the low floor. A `high`, a `question` and an all-nit cluster keep the judge disposition on a prior defer. A reject has no such guard. `judge-pass.mjs` and `write-gate-findings-log.mjs` pass both lists from the plan, so the act list and the durable ledger agree. A deferral entry of a coerced defer uses the decided fingerprint, so a target that lists it gains no second entry.

The fixer emitter drops a closed fingerprint item that the act list lacks. Only a decision other than `defer` or `reject:` adds a withheld recurrence-escalated cap-ledger act finding to the fixer act list; a closed decision leaves it out. The verdict poster treats a non-act finding whose `resurfaces` names a posted fingerprint as suppressed.

## Consequences

The operator writes one focus file for the whole PR. A decided finding stays decided when reviewers reword it. The match depends on the judge setting `resurfaces`, so a rewording the judge does not link stays `act`.
