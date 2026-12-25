# 3401. Checklist line CS2 names the help flag check

## Status

Accepted — 2026-12-25 ([issue 3401](https://github.com/mfittko/dev-loops/issues/3401)).

## Context

Checklist line CS2 of the `contract-surface` angle in `packages/core/src/config/extension-defaults.yaml` tells the developer to update the usage text when a flag changes. Five flags still reached `main` without a mention in `--help`. Issue 3401 adds the `undocumented-flag` check to `scripts/docs/lint-command-usage.mjs`. The developer must know the check. The checklist is the place the developer reads, and the file is an ADR tripwire surface (ADR 0052).

## Decision

Checklist line CS2 names `scripts/docs/lint-command-usage.mjs` as the flag check. CS2 stays one `<ID>: <text>` line of at most 200 characters. No id is added.

The check runs inside the existing `--help` sweep. `test:docs` runs that sweep once, through the `command-catalog` check, so the `command-usage` validator entry is removed.

## Consequences

CI reports a flag that a script declares to `parseArgs` of `node:util` during `--help` and that the help text leaves out. A script that prints its help before it parses passes unchecked.
