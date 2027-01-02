# 4624. Both ledgers record the verdict of the judged round

## Status

Accepted — 2027-01-02 ([issue 4624](https://github.com/mfittko/dev-loops/issues/4624)).

Amends [0275](0275-judged-findings-log-verdict.md) for the persisted verdict and the explicit verdict check.

## Context

The findings log could keep `findings_present` after the judge rejected every finding. Without a posted verdict, the next closure round then asked for a PR change since the last round, even when only the base had changed. Conversely, `judge-pass` could keep `clean` over a low-severity open act item.

## Decision

`judge-pass` and the findings log compose the round verdict before writing it. `blocked` stays `blocked`. Otherwise any open act item gives `findings_present`, and a non-empty, fully judged list without one gives `clean`. An evidence-only act is not open. In both cases the basis is `judged`. All other rounds, including blocked and empty rounds, keep the input verdict with basis `severity`. A ledger without `overallVerdict` omits `overallVerdictBasis`.

The findings log accepts the input verdict or the composed verdict as `--verdict`. The check by `judge-pass` for a clean fan-in verdict over a blocking act still runs before composition.

## Consequences

A clean ledger suffices for the full diff after a base-only merge. Post-time closures, convergence and gate blockers change only the post. Readers still compose from the findings, so an earlier ledger needs no migration. Changing the severity floor or requiring a posted verdict instead would leave the two ledgers in disagreement.
