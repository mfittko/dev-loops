# 4619. The tracker seam keeps only `getIssue`

## Status

Accepted, 2026-12-27 ([issue 4619](https://github.com/mfittko/dev-loops/issues/4619), slice `del-tracker`).

Amends [ADR 0037](./0037-tracker-seam-github-builtin.md): it replaces the interface of thirteen methods, the Issues-required/Board-optional capability split and the follow-up migration of the remaining direct GitHub call sites behind the seam. The provider registry, the GitHub default, the excluded PR/VCS-host surface and the `tracker-first` rename stay in force.

## Context

`getIssue` is the only method of the seam with a production caller (`resolve-tracker-local-spec.mjs` and `spec-context.mjs`). The other twelve methods had tests and no caller. No external provider ships, so their shape was never exercised.

## Decision

1. `createTrackerAdapter` requires `getIssue` and returns an object with that method only.
2. The methods `parseRef`, `createIssue`, `editIssue`, `commentIssue`, `listIssues`, `detectLinkedPr` and the six board methods are removed. So are the exports `REQUIRED_METHODS`, `BOARD_METHODS`, `isTrackerAdapter`, `hasBoardCapability` and `createNoopTrackerAdapter`.
3. Issue writes and board operations call the core `gh` modules directly.

Operator answer of 2026-12-27: "Smaller queue run (Recommended)", with the text "queue run and the tracker layer lose the parts that nobody calls. The commands stay."

## Consequences

The public commands, their options and exit codes, and the `tracker.*` config keys do not change. An external provider implements one method. A provider that needs writes or a board adds them together with the first production caller.
