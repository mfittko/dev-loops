# 3544. The operator focus carries an operator directive to every round

## Status

Accepted — 2026-12-03 ([issue 3544](https://github.com/mfittko/dev-loops/issues/3544)).

Amends [ADR 0205](./0205-operator-focus-work-order-field.md) for the bounds. Amends [ADR 0291](./0291-fixer-focus-items-carry-reply-disposition-and-thread-binding.md) and ADR 0205: an operator focus item may override a judge `reject` and put that finding on the fixer act list, so the judge and the act list no longer keep sole ownership of the disposition. Amends [ADR 0320](./0320-cap-exit-from-the-posted-cap-review.md) and [ADR 0343](./0343-operator-decision-sticks.md) for the binding.

## Context

A consumer used 498 of the 500 characters of the focus `round`. A fixer focus item must bind to an act-list fingerprint, so the operator could not add a one-word fix that the gate had rejected, and could not ask reviewers to check report numbers. A focus file over the bound and an unbound item each cost an extra dispatch, because the first reader refused only after the coordinator ran. On PR 3733 the judge proposed three times to reverse an operator decision that the `round` text did not carry. A round with more than 20 act fingerprints had no focus file that decided every item.

## Decision

1. The bounds rise to 2000 characters per string and 200 items. Every reader keeps its sanitizing and its other refusals.
2. A fixer focus item whose `decision` is neither `defer` nor `reject:` and whose fingerprint is not on the act list binds any finding of the act list's round ledger, at any round and with any judge disposition, `reject` included. At a cap round a cap-round blocker (`GATE-EXEC-SOFT-CAP`, such as a judge-rejected `high`) refuses `round_cap_reached` before the binding runs, so the item binds there only after the blocker clears. The emitter reads that ledger once and adds the finding to the fixer act list through the `act-list-focus.json` copy. The cap-round, escalated-only condition and `capLedgerActs` are deleted. A fingerprint in no finding of that ledger still refuses. The emitter sets the added finding's `judgeDisposition` to `act`, and an operator-bound finding is exempt from the low floor (`GATE-EXEC-LOW-ROUND-FLOOR`): the operator decides. The orchestrator writes the focus file from the operator's answer, as before.
3. The judge sees an operator decision through the focus `round`, which the judge prompt already renders. An operator decision that is not a `defer` or `reject:` of one fingerprint goes in `round`.
4. `dev-loops gate check-operator-focus --operator-focus-file <path>` runs the reader and prints `{ "ok": true }`, or exits 1 with the refusal and a recovery line. The orchestrator runs it after the focus file is written and before it dispatches the coordinator. The act-list binding check stays in the fixer emitter.

[ADR 0295](./0295-operator-decision-recorder.md) does not change: no gate reads a decision record.

## Consequences

An operator can add any ledger finding to the fixer act list in the round it appears, and can carry a free-form directive to the judge in `round`. A bad focus file fails before the coordinator starts. A judge `reject` is no longer final when the operator decides otherwise.
