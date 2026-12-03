# 3406. Checklist line I1 names the spawn-timeout lint

## Status

Accepted — 2026-12-03 ([issue 3406](https://github.com/mfittko/dev-loops/issues/3406)).

## Context

Checklist line I1 of the `input-validation` angle in `packages/core/src/config/extension-defaults.yaml` tells the developer to pass a timeout to every spawned child. Nothing checked it before the gate. Issue 3406 adds the lint `scripts/loop/check-spawn-timeout.mjs`. The developer must know to run it. The checklist is the place the developer reads, and the file is an ADR tripwire surface (ADR 0052).

Related records: [ADR 0304](0304-developer-pre-pr-self-check.md) defines the developer checklist and [ADR 0307](0307-angle-prompts-render-the-developer-checklist.md) bounds its lines in the angle prompts.

## Decision

Checklist line I1 names `dev-loops-run scripts/loop/check-spawn-timeout.mjs --base <base>`, so the developer runs the diff-scoped lint before the gate. The lint is standalone and agent-invoked. It is not wired into the ready gate or CI.

The edit stays within the ADR 0304 and ADR 0307 bounds. I1 stays one `<ID>: <text>` line of at most 200 characters. No id is added. The line count of the angle is unchanged.

## Consequences

The developer finds a missing spawn timeout before the gate, with no new gate or CI cost. The lint checks committed HEAD only and finds the call end with a parenthesis-count scan, so a rare call shape can pass unflagged.
