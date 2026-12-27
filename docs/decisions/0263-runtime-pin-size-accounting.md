# 0263. Runtime pins invalidate reviews without counting as source

## Status

Accepted, 2026-11-10, by the owner's [refinement decision](https://github.com/mfittko/dev-loops/issues/3178#issuecomment-6779537706).

Amended by [ADR 3783](./3783-logical-decomposition-size-escalation.md): a substantially unclassified diff is a size `escalate` with a `size unavailable` reason, where it was a refusal. The path-list rule stays.

Amended by [ADR 4620](./4620-runtime-pins-match-the-exact-base-name.md): size accounting matches the exact base name of a runtime pin, where it matched a normalized one.

## Context

[Issue 3178](https://github.com/mfittko/dev-loops/issues/3178) reports that a runtime-pin bump blocks size measurement as entirely unclassified source, despite containing no code. Review invalidation still needs to treat ordinary runtime pins as unknown, as established in [issue 2732](https://github.com/mfittko/dev-loops/issues/2732).

## Decision

Keep classifier precedence and carry-forward unchanged. Share a fixed five-basename runtime-pin set with size accounting, which excludes matching normalized basenames from source counters and logic LOC. Preserve the independent configured-tier guard, unknown-source ratio threshold and unwaivable failure. Its diagnostic names up to five positive-line unknown contributors plus the omitted count. The owning rule is `SIZE-RUNTIME-PIN-ACCOUNTING` in the [pre-push review contract](../../skills/docs/pre-pr-review-contract.md).

## Consequences

Runtime maintenance can pass size measurement without carrying stale clean verdicts. Pins cannot dilute arbitrary unknown source. No new classification category, configuration knob or waiver is introduced; `classifyFile` output and its directory and custom rule precedence stay unchanged, and size accounting excludes runtime-pin basenames from source counters and logic LOC regardless of category.
