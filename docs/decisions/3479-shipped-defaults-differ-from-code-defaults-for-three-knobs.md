# 3479. Shipped defaults differ from the code defaults for three named knobs

## Status

Accepted — 2026-12-01 ([issue 3479](https://github.com/mfittko/dev-loops/issues/3479))

Amends [0017](0017-devloops-root-config-layered-precedence.md) for its parity clause

Amends [0026](0026-light-mode-inline-micro-prs.md) for the shipped `lightMode` default

Amended by [3972](./3972-ship-the-size-tier-and-move-dry-and-yagni-to-draft.md): the size tier ships as a default, and this repository inherits the shipped tier.

## Context

[ADR 0017](0017-devloops-root-config-layered-precedence.md) requires the shipped defaults in `packages/core/src/config/extension-defaults.yaml` to stay permissive and byte-equivalent in effect to the code defaults in `BUILT_IN_DEFAULTS`. It calls any gap between them a bug. [ADR 0026](0026-light-mode-inline-micro-prs.md) states that the built-in `lightMode` default ships `enabled: false`.

The shipped layer sets three knobs differently from the code defaults:

- `autonomy.humanMergeOnly` is `true` in the shipped layer and `false` in the code defaults.
- `workflow.requireDraftFirst` is `true` in the shipped layer and `false` in the code defaults.
- `localImplementation.lightMode` has `enabled: true`, `maxFiles: 2` and `maxLines: 100` in the shipped layer. The code defaults have `enabled: false`, `maxFiles: 3` and `maxLines: 200`.

The audit of [issue 3074](https://github.com/mfittko/dev-loops/issues/3074) found the parity clause false for these three knobs. The bundle of [issue 3479](https://github.com/mfittko/dev-loops/issues/3479) records the fix.

## Decision

The parity clause of ADR 0017 applies to every shipped default except `autonomy.humanMergeOnly`, `workflow.requireDraftFirst` and `localImplementation.lightMode`. For these three knobs the shipped layer sets the local-first posture and the code defaults stay as they are. A gap between the shipped layer and the code defaults for any other key stays a bug. The shipped `lightMode` values replace the built-in values that ADR 0026 names. The rest of ADR 0017 and ADR 0026 is unchanged. Rejected alternative: moving the three values into `BUILT_IN_DEFAULTS`, which would change the behavior of every consumer that loads no extension layer.

## Consequences

The documented rule matches the shipped files. A fourth divergent knob needs its own record that amends this one. Consumers that set nothing get the shipped layer for these three knobs, and a repo `.devloops` can override each of them.
