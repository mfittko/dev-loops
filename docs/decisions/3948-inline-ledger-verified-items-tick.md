# 3948. An admissible inline ledger carries its reason and verified items, and the poster ticks them

## Status

Accepted, 2026-12-14 ([issue 3948](https://github.com/mfittko/dev-loops/issues/3948)).

Amends [ADR 0100](./0100-reviewer-verified-items-drive-the-pre-approval-tick.md) and [ADR 4014](./4014-checklist-tick-writers.md) for the inline tick. [ADR 0230](./0230-poster-ticks-after-refusal-checks.md) and [ADR 3749](./3749-contract-drift-since-v1012.md) stay in force: the inline tick keeps the write order after every refusal check.

## Context

An inline gate round recorded no reason and no `verifiedItems`. Every inline post needed extra flags by hand, and the coordinator ticked the PR-body boxes from prose. Four v1.1.0 lanes lost one to three round trips each.

## Decision

1. `write-gate-findings-log.mjs --inline-reason <text>` records `inlineReason` on an `inline_single_agent` ledger and drops it on `fanout_fanin`. An empty value is a parse error.
2. The writer records `overallVerdict` on every inline `draft_gate` and `pre_approval_gate` ledger. The poster derives the severity counts from it.
3. The poster reads a non-empty `inlineReason` from the ledger when `--inline-reason` is absent. An explicit flag wins. A blank or absent reason is refused, and the refusal names both recoveries.
4. The poster trusts the `verifiedItems` of an admissible `inline_single_agent` ledger on its mode alone, when the posted mode is inline too, and ticks them on `pre_approval_gate`. The tick runs after the refusal checks, so only an admissible inline verdict ticks. A fan-out ledger keeps the provenance rule of ADR 0100.
5. The gate runbook inline step writes the `{ findings, verifiedItems }` wrapper and passes `--inline-reason`.

## Consequences

An inline post needs only `--findings-ledger`, like a fan-out post. The inline reviewer, not a fresh `acceptance-criteria` review, vouches for the ticked labels. The manual `tick-verified-checkboxes.mjs` contradiction in ADR 4014 stays with a follow-up issue.
