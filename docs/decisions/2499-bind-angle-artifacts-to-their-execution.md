# 2499. A gate round consumes only the angle artifacts of its own reviewer executions

## Status

Accepted — 2026-12-22 (https://github.com/mfittko/dev-loops/issues/2499)

Amends [3909](./3909-same-round-unit-recovery.md): the replacement pass also covers a wrong execution stamp.

## Context

A gate round could consume an angle artifact that another execution overwrote or that a superseded execution wrote. A duplicate reviewer passed `verify-fresh-review-context.mjs --same-head-retry` on prefix-hash equality alone and overwrote two artifacts after fan-in and the judge had read them. A late write from a superseded reviewer passed the mtime check. A dead judge unit was re-dispatched with its old envelope, so an earlier verdict file satisfied the wait.

## Decision

- `--same-head-retry` requires `--context-path` and counts only for a unit that the keyed emit plan marks with the `same-head-retry` template key. Every other case refuses, and the recovery is to join the existing unit.
- The fan-in ledger records `artifactDigests` (`sha256:<hex>` per consumed angle artifact, carried angles omitted). `write-gate-findings-log.mjs` recomputes them and refuses before it writes the log. The recovery is a full emission that retires the unposted round.
- Each angle artifact carries `executionIdentity`. Fan-in refuses a missing or foreign stamp, and `--pending` keeps that unit pending so the replacement pass can redo it. Carried and `blocked` artifacts are exempt.
- A dead judge unit is replaced by a new `emit-judge-work-order.mjs` emission.

## Consequences

A reviewer that omits the stamp costs one replacement pass. An artifact written before this change carries no stamp, so a round that spans the upgrade re-runs its units. A digest refusal costs a full re-fan. Writers that build on the fan-in ledger can rely on `artifactDigests`; a ledger without it is not checked.
