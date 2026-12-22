# 4271. The merge check drops act items the operator rejected

## Status

Accepted, 2026-12-22 ([issue 4271](https://github.com/mfittko/dev-loops/issues/4271)).

Amends [0089](./0089-judge-act-list-drives-review-verdict.md) for the merge recovery of an act item closed without a commit.

Amends [4242](./4242-merge-pr-follow-up-skips-operator-rejected-findings.md): the focus file passed to `merge-pr` also closes act items at the merge check.

## Context

A coordinator decline or an operator `defer`/`reject:` decision closes an act item for `loop gate-coordination` and the clean post. The merge check read the raw ledger act list and refused. The recovery of ADR 0089, a judge rerun at the same head, does not reach merge for a decline: the judge never sees it and disposes the item `act` again.

## Decision

1. `detect-checkpoint-evidence.mjs` takes `--operator-focus-file <path>`, and `merge-pr` passes its own file to it. The act-list check drops each open act item whose fingerprint the file rejects (a `reject:` decision). A missing or malformed file exits 1 with the `gate check-operator-focus` recovery.
2. An operator `defer` and a coordinator decline keep the act-list failure. The refusal names the `reject:` recovery. The judge-rerun recovery of ADR 0089 stands for every other item closed without a commit.
3. The clean post's tick exclusion reads the decline set as well as the operator sets, so a declined item holds back no verified AC or DoD row.

ADR 0183 and ADR 0275 amend ADR 0089. This record leaves their decisions unchanged.

## Rejected alternatives

- Honor declines at the merge check through the gate threads. Any gate-login reply on a resolved thread counts, so an agent could clear a judge `act` item with no commit, no judged round and no operator decision.
- Honor an operator `defer` at the merge check. A deferral needs its record filed (`GATE-EXEC-DEFERRAL-RECORD`), and the judged round files it.
- Write the closure into the sealed ledger after the clean post. A hand-edited sealed ledger refuses as `OUT_OF_BAND_WRITE`.

## Consequences

A missing `--operator-focus-file` keeps the act-list failure, and a wrong file can admit a merge. The orchestrator passes the same file it gave the gate rounds.
