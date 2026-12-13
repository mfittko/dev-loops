# 3828. Amend ADR 0252 for the carried pre_approval_gate waiver source

## Status

Superseded by [3782](./3782-tripwire-drops-contract-doc-trigger-and-standing-waiver.md), 2026-12-12 ([issue 3782](https://github.com/mfittko/dev-loops/issues/3782)).

Accepted, 2026-12-05 ([PR 3829](https://github.com/mfittko/dev-loops/pull/3829)).

Amends [ADR 0252](./0252-waiver-reads-the-converged-source-ledger.md) for decision 1, for the carried `pre_approval_gate` source only. Every other decision of that record stays in force, and the record changes only inside its `Status` section.

## Context

A base-only merge moves the PR head from A to B without changing the reviewed content. The `pre_approval_gate` marker is then carried: it names the current head B and holds the origin A in `carriedFrom`. The only sealed ledger lies at A.

ADR 0252 decision 1 reads the ledger at `convergedFromHeadSha`, else `carriedFrom`, else the current head for the `draft_gate` source, and states that the `pre_approval_gate` source keeps the current head. A clean `pre_approval_gate` verdict carried to B did not count as current-head clean, because `fetchDraftGateEvidence` carried only the `draft_gate` marker and matched the `pre_approval_gate` marker head against B. The waiver then had no source and refused `no_clean_draft_gate`. The only exit was an extra gate round after a base-only merge.

Source: [PR 3829](https://github.com/mfittko/dev-loops/pull/3829) and [issue 3828](https://github.com/mfittko/dev-loops/issues/3828). The operator chose an ADR over a waiver under `ADR-OVER-WAIVER`.

## Decision

1. The waiver writer accepts a clean, contract-complete `pre_approval_gate` verdict carried across a base-only merge (`carriedFrom`) as current-head evidence.
2. For that carried case the waiver reads the sealed ledger at the `carriedFrom` head, through `readSealed` as in ADR 0252 decision 2.
3. This replaces ADR 0252 decision 1 ("The `pre_approval_gate` source keeps the current head") for the carried case only. A `pre_approval_gate` marker with no `carriedFrom` still reads the current head.
4. The digest comparison is unchanged. A spec edit after the judged round refuses `spec_digest_mismatch`.

The head comes from the marker the gate wrapper posted. The head-source limits of ADR 0252 (no git ancestor walk, no change to any writer, ledger shape or marker shape) stay in force for the carried case.

## Rejected alternatives

- A waiver line from the operator. `ADR-OVER-WAIVER` requires a record for an ADR-worthy decision.
- An extra gate round after the base-only merge. It spends a cap round and adds no review value.
- A synthetic ledger at the merged head. It is fabricated evidence and a second writer of `specAuthority`.

## Consequences

A PR that a base-only merge moved after a clean `pre_approval_gate` round gets the waiver without a new round. The digest still comes from a ledger that a round produced and the sanctioned writer sealed. The `draft_gate` and `pre_approval_gate` sources now follow the same carried-head rule.
