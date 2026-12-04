# 3531. A spec-decision stop re-runs only the judge on the same fan-in ledger

## Status

Accepted — 2026-12-04 ([issue 3531](https://github.com/mfittko/dev-loops/issues/3531)).

Amends [0333](./0333-spec-decision-stop-retires-automatically.md) decisions 1 and 3 for the unchanged-prefix branch: a proven spec-decision stop no longer retires the round when the briefing prefix bytes are unchanged. The rest of that record stays unedited.

## Context

ADR 0333 retires a stopped round automatically after the operator amends the spec, and ADR 0336 keeps its unchanged-bytes trigger. The retirement makes every review unit re-run at the same head and with the same diff, although only the spec text changed. The judge was the only phase that read the changed spec. On the issue 3460 implementation this cost a full review fan-out twice.

## Decision

1. `retireStaleRound` with `specDecisionOnly` (the unchanged-prefix call in `write-gate-context.mjs`) retires nothing. For a proven stop (no findings log at the head, a `spec_cannot_decide` decision in the newest judge plan's spec-authority verdict, and a plan-pinned `specDigest` that differs from every spec digest the builder loaded) it returns `{ retiredRound: null, rejudge: { pinnedDigest } }`. The builder keeps the sentinels, dispatch records, per-angle artifacts and fan-in ledger, and reports `rejudge` in its output.
2. Runbook step 3 reads `rejudge`. The coordinator runs step 4 (the new spec and identity), skips steps 5 to 10 and continues at step 11 with the existing `$F/ledger.json`. The existing emit, judge, `gate judge-pass` and `gate write-findings-log` steps bind the result to the new `specDigest`.
3. The spec-digest refusal in `judge-pass.mjs` names the recovery: re-run the round from runbook step 3 at this head.
4. A prefix-byte change, a head change or a findings log at the head keeps the behavior of ADR 0333 and `GATE-EXEC-ROUND-RETIREMENT`: the round retires or refuses and every unit re-runs.
5. The runbook length cap in `test/loop/gate-runbook.test.mjs` rises from 16,000 to 16,300 characters for the added step 3 sentence.

## Consequences

A spec amendment after a spec-decision stop re-runs one judge. No new state, flag or script exists. After a coordinator crash between the judge re-emission and the findings log, the newest judge plan pins the new digest, so re-entry finds no stop and the full round runs. A second `spec_cannot_decide` followed by another spec edit reports `rejudge` again on the same ledger. Revert by restoring the early return of the `stopped` branch to the retirement in `retireStaleRound` and removing the runbook sentence.
