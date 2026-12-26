# 4171. An open human spec decision survives a new head through a local record

## Status

Accepted, 2026-12-20 ([issue 4171](https://github.com/mfittko/dev-loops/issues/4171)); operator decisions by the ask tool on 2026-12-20.

Cites [ADR 0333](./0333-spec-decision-stop-retires-automatically.md) and [ADR 3531](./3531-spec-decision-stop-rejudges-on-the-same-fan-in.md), whose same-head `rejudge` path stays unchanged, and [ADR 0336](./0336-findings-log-is-the-posted-verdict-marker.md), under which the refused round leaves the head without a verdict.

Amended by [3056](./3056-partial-spec-decision-rounds-keep-moving.md): decision 2 lets a judged round with a decidable open act item write its log, and a partial round writes the record too.

Amended by [4580](./4580-orchestrator-decides-settled-questions.md): under decision 3, an orchestrator edit that passes the no-effect test can also close the decision.

## Context

A gate round that stops with `spec_cannot_decide` leaves no findings log and no verdict. A new head starts a fresh round. When its reviewers find nothing, the judge is skipped and the round is clean, so the open decision is lost.

## Decision

1. Location. `judge-pass.mjs` writes `gate-human-decisions/<repo slug>/pr-<n>/<gate>-<head>.json` under its ledger root (`--tmp-root`) when a `draft_gate` or `pre_approval_gate` round stops at the human-spec-decision state. The record holds `repo`, `pr`, `gate`, `headSha`, the pinned `specDigest` and the fingerprint and rationale of each `spec_cannot_decide` finding. It is written to a temporary file and renamed into place.
2. Reader. `write-gate-findings-log.mjs` reads every record of the PR on a `draft_gate` or `pre_approval_gate` write that carries `--spec-authority`. A record is open when its `specDigest` equals the digest of that identity. An open record refuses the write with exit 1 and no findings log.
3. Closing condition. The spec digest changes. The operator answers the decision in an Acceptance criteria, Definition of done, Non-goals or scope row. The head relation plays no part.
4. Recovery. The refusal `recovery` starts with `operator:` and names no command.
5. Both scripts use one ledger root, which runbook step 13 of the gate coordinator passes next to step 14.
