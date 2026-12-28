# 3710. A repository names its priority labels per level in `.devloops`

## Status

Accepted, 2026-12-22 ([issue 3710](https://github.com/mfittko/dev-loops/issues/3710)).

Amends [4089](./4089-next-up-priority-order.md) for the label names in decision 1 and for the rejected alternative of a config key for the priority labels. Every other decision of 4089 stays in force.

Amends [3380](./3380-grill-clean-prio-label-promotes-to-next-up.md) for the label names in decision 1. Every other decision of 3380 stays in force.

## Context

ADR 4089 and ADR 3380 name the labels `prio:0` to `prio:3` directly. A consumer repository with other label names, or fewer levels, had no way to say so, and no contract rule stated what each level means. Source: [issue 3710](https://github.com/mfittko/dev-loops/issues/3710).

## Decision

1. The `.devloops` `priorities` key maps the levels `P0` to `P3` to GitHub label names. A level left out has no label. With no key, the levels are `prio:0` to `prio:3`.
2. The Next Up placement of ADR 4089 ranks cards by level and reads the label names from the resolver in `packages/core/src/config/config.mjs`.
3. The grill-clean promotion of ADR 3380 applies to an issue that has the label of level P0 or P1.
4. The rule `ARTIFACT-PRIORITY-LEVELS` in `skills/docs/artifact-authority-contract.md` states the meaning of each level.

Under the default levels, both behaviors stay as ADR 4089 and ADR 3380 state them.

## Consequences

A repository can rename or drop priority levels. A renamed priority label must also be added to `workflow.labelAllowlist` by hand. A move without `cwd` places by the default levels.
