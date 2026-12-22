# 4138. The judge emitter derives the prior verdicts from the closed prior-round ledgers

## Status

Accepted, 2026-12-16 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r34).

No earlier record owns `--prior-verdict`. `GATE-EXEC-JUDGE-NOT-FRESH` keeps its meaning: the judge sees the round history through hash-bound prior verdicts.

The record is numbered by its PR, because issue 3906 already owns a record.

## Context

`emit-judge-work-order.mjs` pinned a prior verdict only when the caller passed `--prior-verdict <path>`. A prior head's path carries the random `<roundId>` of an emission, so the gate coordinator read each path from the head's `judge-emit-plan.json`. Observed in the retro records: judge runs without prior-round context and failed lookups on a wrong path (L95, L173, L309, L317). Estimated cost: one lookup per prior head per round and a failed call per wrong path.

## Decision

1. Without `--prior-verdict`, the emitter reads the closed prior-round ledgers with `readClosedPriorRoundLogs` under the options of `gate prior-heads`: every `clean` or `findings_present` ledger of the gate at a head other than `--head-sha`, retained rounds included, oldest first.
2. For each ledger whose `roundIdentity.judgeExecution` is a `j<ms>-<hex>` id, the emitter pins `gate-judge/<repo-slug>/pr-<N>/<gate>-<ledger head>/<judgeExecution>/judge-verdict.json` from the first checkout in `resolveLedgerCheckouts` order whose `tmp` holds it, plus the sibling `spec-authority-verdict.json` as before. A ledger with a `null` `judgeExecution` pins nothing. The first round pins no prior read and does not refuse.
3. An unreadable prior ledger refuses with the emitter `Refusal` that names each unreadable file, carries an `operator:` `recovery` that names the ledger directory, deletes or edits nothing, and offers `quarantine-gate-findings-log.mjs --prev-head <head>` for a live ledger with invalid JSON or `--prior-verdict` as below, and writes no plan. A stamped execution whose verdict no listed checkout holds refuses with `prior_verdict_unresolvable`, writes no plan, names the ledger and carries an `operator:` `recovery`: `--prior-verdict` replaces the whole derivation, so the operator passes one per prior ledger that stamps a `judgeExecution`, with the `gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/judge-verdict.json` path under the `tmp` of the checkout that holds it, or the ledger file itself when that verdict no longer exists. For an unreadable ledger that quarantine does not move, the operator passes the first file that exists: a `judge-verdict.json` under `gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/`, the ledger file itself when it is valid JSON, or `gate-fanin/<repo-slug>/pr-<N>/<gate>-<head>/ledger.json`. Both `operator:` recoveries end with the carrier: the orchestrator writes the approved `--prior-verdict` paths into the `round` text of the operator focus file together with the `--gate` and `--head-sha` of the refused run, and the gate coordinator passes exactly those paths only when both values equal those of its run. A seal failure keeps its throw.
4. Any `--prior-verdict` replaces the derivation completely. An explicit `--prior-verdict` is validated before the zero-finding skip; the derivation runs after it, so a round with no findings and no pinned Copilot body skips even when a prior ledger or verdict is missing or unreadable.

## Rejected alternatives

- A verdict index file. It adds persisted state.
- Reading each prior head's `judge-emit-plan.json`. The plan names the latest emission at that head, which can be a superseded or unjudged execution, while the ledger names the verdict the round consumed.
- Pinning only the latest prior round. `GATE-EXEC-JUDGE-NOT-FRESH` gives the judge the round history.

## Consequences

The coordinator passes no `--prior-verdict` unless the operator focus `round` text names paths with the `--gate` and `--head-sha` of the run, and the paths apply to that run only. A verdict that lives outside the listed checkouts refuses, and each later round of that gate with findings needs a new, complete path list while the verdict is missing.

Revert: `git revert` of the slice PR. The trigger is a `prior_verdict_unresolvable` refusal in a retro record for a verdict that a listed checkout held.
