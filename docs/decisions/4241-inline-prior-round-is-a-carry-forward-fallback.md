# 4241. An inline prior round is a carry-forward fallback, and only a closed round makes a re-gate

## Status

Accepted, 2026-12-22 ([issue 4241](https://github.com/mfittko/dev-loops/issues/4241)).

Amends [4142](./4142-draft-gate-emitter-reads-ci-and-names-the-carry-resolver.md) for decision 4.

Amended by [issue 4726](https://github.com/mfittko/dev-loops/issues/4726), 2026-12-31: one more fallback case. When `--prev-head` has no live log but a retained closed `.round-<n>.json` log, the resolver records the `ok: false, fallback: true` plan, and the emitter counts a retained log of another head as a prior head.

## Context

A re-gate after an `inline_single_agent` round stopped with `carry_forward_refused`, and only an operator could clear it. The resolver treated the inline ledger, which records no `provenance.perAngle` by design, as a corrupt log. The emitter guard counted blocked and unfinished ledgers as prior rounds, while `gate prior-heads` lists closed rounds only. A lane then had no head to pass to the resolver.

## Decision

1. An inline prior round is a carry-forward eligibility refusal. The resolver records the `ok: false, fallback: true` plan, and every angle dispatches. A missing `provenance.perAngle` stays an integrity failure on a non-inline log.
2. The emitter requires a carry-forward plan only when a closed prior round exists, the set `gate prior-heads` prints after the quarantine cutoff. Otherwise it dispatches as on a first round. The refusal no longer prints an `<A>` placeholder.

The operator decision that ADR 4142 records still holds: the emitter keeps the refusal whenever a closed prior round exists, names the resolver command and does not run the resolver itself.

## Rejected alternatives

- Tagging every empty `provenance.perAngle` log as an eligibility refusal. A fan-out log with no rows is truncated or corrupt.
- Listing blocked and unfinished heads in `gate prior-heads`. The closed-round set also feeds the judge's prior verdicts and the round cap.
- Running the resolver inside the emitter (rejected by ADR 4142).

## Consequences

A re-gate after an inline round runs a full fan-out without an operator step. Revert: `git revert` of the PR. Trigger: a re-gate that fans out with no plan while a closed prior round exists.
