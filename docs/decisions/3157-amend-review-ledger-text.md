# 3157. The text of a sealed review ledger can be amended

## Status

Accepted — 2026-12-24 ([issue 3157](https://github.com/mfittko/dev-loops/issues/3157)). Amends [ADR 3911](./3911-human-review-render.md) for decision 4 (the recovery for a hit in finding text). Builds on [ADR 0204](./0204-seal-gate-ledgers-against-out-of-band-writes.md), [ADR 3905](./3905-human-review-pending-opener.md) and [ADR 3998](./3998-verify-prior-pre-approval-acts-on-draft.md).

## Context

A wrong sentence in a finding reached a PR author. The seal of ADR 0204 refuses a hand edit, and the only other path was a rewrite of the ledger with edited input, which leaves no record.

## Decision

The text of a sealed `review` ledger can be amended through `write-gate-findings-log.mjs --amend-text` when the original and the change are kept. The original stays sealed beside the ledger, and `amendments` records who changed what. `amendedBy` is a statement by the caller and is not verified.

No lifecycle gate ledger (`draft_gate`, `pre_approval_gate`) can be an amended ledger, and no evidence for closing a pre-approval thread can be an amended ledger.

## Consequences

An operator corrects a fact or a word before the submit. `gate verify-pre-approval-acts` refuses an amended ledger; the recovery writes the reviewer's findings again. A later review round does not match the old fingerprint of an amended summary.
