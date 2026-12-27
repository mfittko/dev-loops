# 4620. Match runtime pins by their exact base name

## Status

Accepted, 2026-12-27 ([PR 4646](https://github.com/mfittko/dev-loops/pull/4646)); operator decision of 2026-12-27.

Amends [ADR 0263](./0263-runtime-pin-size-accounting.md): the runtime pin match.

## Context

[Issue 4620](https://github.com/mfittko/dev-loops/issues/4620) requires every reader of the gate diff to get the same text for the same path. A backslash is part of a file name.

## Decision

Size accounting matches the exact base name of a changed file against the runtime pin set. The base name is the text after the last `/`. The owning rule is `SIZE-RUNTIME-PIN-ACCOUNTING` in the [pre-push review contract](../../skills/docs/pre-pr-review-contract.md).

## Consequences

The runtime pin check reads the same path text as the classifier and the path patterns. All other decisions of ADR 0263 stay in force.
