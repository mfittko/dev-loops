# 4802. An inline round records the act threads that it checked

## Status

Accepted, 2026-12-31 ([issue 4802](https://github.com/mfittko/dev-loops/issues/4802)).

Amends decisions 1 and 6 of [ADR 3852](./3852-fixed-act-close-accepts-carried-clean-angle.md) for an inline `draft_gate` or `pre_approval_gate` round. It extends the `priorItems` field of [ADR 2149](./2149-review-gate-follow-up-round.md), decision 4, to these rounds. [ADR 4529](./4529-fixed-act-close-needs-a-pr-commit.md), [ADR 3998](./3998-verify-prior-pre-approval-acts-on-draft.md) and [ADR 4532](./4532-low-only-draft-round-exits-with-the-converged-post.md) stay in force.

## Context

The fixed-act close learns which angles were reviewed from the provenance of the ledger. An inline ledger has no provenance, so a clean inline round at the fixing head closed no act thread and reported nothing. The inline step also did not ask the reviewer to check the earlier threads.

## Decision

1. The inline step captures the unresolved threads. The reviewer checks each gate thread at the head and records it in `priorItems` as `addressed` or `not_addressed` with one sentence of evidence.
2. The writer keeps these entries in an inline ledger of both lifecycle gates. A fan-out ledger of these gates holds no `priorItems`.
3. The close resolves a thread from an inline ledger only on an `addressed` record, with a clean ledger verdict and a newest trusted verdict comment of the same gate and head that is `clean` and inline. The reply quotes the evidence.
4. An act thread with no such record stays open, and `dispositionFailures` names its recovery.
5. An act thread of an inline round stays open with no `dispositionFailures` entry only in these cases: the inline ledger verdict is not `clean`; the operator focus file defers or rejects every one of its findings; a finding marker of the thread is malformed; the earlier local ledgers of this gate do not record every finding of the thread as a judge `act` with no `remedyKind` at one head other than this head (an entry is missing or ambiguous, or has another disposition or a `remedyKind`); or the thread is recorded as `addressed` and either the newest trusted verdict comment of this gate at this head is not a clean inline one (a converged comment does not count) or no commit of the pull request follows the act head. These cases take precedence over decision 4. `integration/v2` does record a `dispositionFailures` entry for a thread with a malformed finding marker, so that case does not apply there.

Rejected: instruction text alone (a missed thread and a checked thread give the same ledger), a comparison of files between new findings and threads, provenance in inline ledgers (other readers use it as proof of a fan-out round), and a full fan-out for every pull request with open act threads.

## Consequences

A small pull request with a fixed act thread closes it in the inline round. An inline ledger without `priorItems` closes nothing.
