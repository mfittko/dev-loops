# 4045. A worker order carries a typed instruction and a coordinator order carries the operator focus

## Status

Accepted — 2026-12-14 ([issue 4045](https://github.com/mfittko/dev-loops/issues/4045)).

Amends [ADR 0205](./0205-operator-focus-work-order-field.md): the operator focus now also reaches the coordinator order.

Amended by [4129](./4129-create-time-checks-warn-the-ready-flip-refuses.md): decision item 3, the `LOCAL-COMMENT-DISCIPLINE` refusal of `pr create`. `pr create` now warns, and the ready flip refuses with the `--instruction-file` recovery.

Amended by [4422](./4422-refresh-order-authorizes-merge-commit-and-push.md): decision items 1 and 3, the base-refresh order. The orchestrator authors its fixed instruction, and that instruction authorizes the merge commit and push of `refresh-pr-base.mjs`.

## Context

A coordinator could not give a worker one correction or one extra command, and an orchestrator decision could not reach the next coordinator. Three lanes stopped on 2026-12-14: a `LOCAL-COMMENT-DISCIPLINE` refusal of `pr create` that the developer order could not carry, a gate remedy that asked for two validation outcomes that the quality order could not take, and an orchestrator decision on a PR that coordinators never read. Each case needed an operator workaround.

## Decision

1. `emit-worker-work-order.mjs --instruction-file <path>` (roles `developer` and `quality`) reads `{ correction?, commands? }`. The emitter sanitizes `correction` with the operator focus reader, bounds each string to 2000 characters and stores the result as `instruction` in the order, with a top-level `instructionDigest` key, so the digest pins it. A command must equal a non-templated command of `validation.paths` and must not classify `full-repository`. A repeated command is stored once. An absent, `{}` or empty-after-sanitizing instruction adds no key. The coordinator authors the file.
2. `emit-coordinator-work-order.mjs --operator-focus-file <path>` runs the operator focus reader, writes a normalized copy next to the unit and stores `operatorFocus: { path, round?, items? }`. The focus enters the digest through `round`, `items` and `operatorFocusDigest`, so changed focus bytes supersede the earlier unit. A malformed file refuses before materialization, with a recovery that names `gate check-operator-focus`.
3. The developer, quality and coordinator templates tell the actor to apply the field. The instruction widens no path, role or validation authority. The `LOCAL-COMMENT-DISCIPLINE` refusal of `pr create` names the flag as its recovery.

## Consequences

A coordinator and an orchestrator each have a sanctioned, typed channel. Hooks and the digest still bind the worker. Free text in a dispatch prompt and a coordinator read of PR or issue comments stay out. The CLIs stay mechanism-only: the files are data inputs that grant no authority.
