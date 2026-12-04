# 3436. One carry-forward input: the plan file

## Status

Accepted — 2026-12-03 ([issue 3436](https://github.com/mfittko/dev-loops/issues/3436))

Amends [0312](./0312-carry-forward-plan-file.md) for the clause that keeps the inline form.

## Context

[ADR 0312](./0312-carry-forward-plan-file.md) added `--carry-forward-plan-file` and kept the inline `--carry-forward-plan <json>` for direct callers. Both forms lived on `emit-fanout-dispatch.mjs` and `consolidate-fanin.mjs`. The generated round runbook passes only the file form, and only tests passed the inline form. The inline form kept a mutual-exclusion refusal, a second parse path and finding text on the command line. A coordinator that passed the file flag to every round step got an unknown-argument refusal from `write-gate-findings-log.mjs` that named no recovery (PR 3433, round 3).

## Decision

1. We delete the inline `--carry-forward-plan` form from the emitter and fan-in, with its parse path, its mutual-exclusion refusals and its help text. `--carry-forward-plan-file` is the one carry-forward input. Its validation does not change: an absolute path and an identity check.
2. The shape messages of `_carried-angles.mjs` name `--carry-forward-plan-file`. The emitter and fan-in pass them through unchanged.
3. The findings-log writer gains no carry-forward flag. It reads carried angles from the keyed fan-in ledger, and its `--help` says so.
4. An unknown-flag refusal of a round step carries `recovery`: rerun without the named flag, and, for a script with a `--help` branch that opts in, run the script with `--help` to list the accepted flags (the default recovery says to use only the flags the script documents). One helper in `packages/core/src/cli/primitives.mjs` builds that error, and `parseCliTokens` and every round step call it.

We rejected adding the file flag to the writer as a no-op, a no-op flag on every round step, and keeping both forms. Each adds flags that no step reads, or keeps the inline path.

## Consequences

- No step can receive the wrong carry-forward form.
- A mistyped flag on any round step names its next command.
- A direct caller of the inline form must pass the same plan through a file.
