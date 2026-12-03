# 2758. An unconfigured repo with no CI resolves not_configured

## Status

Accepted — 2026-12-03 ([issue 2758](https://github.com/mfittko/dev-loops/issues/2758)).

Amends both sentences of the "Known limits: `ci-only` with no CI at all (empty rollup) stays `incomplete`" bullet of [0137](./0137-validation-modes-and-consumer-configured-commands.md) for the absent-block case only. ADR 0137 stays unedited. [0172](./0172-repo-validation-ci-only.md) keeps this repository on an explicit `mode: ci-only`.

## Context

A consumer repository whose default branch `.devloops` has no `validation` block defaults to `ci-only` (ADR 0137). When its PR head also has no CI checks, `gate resolve-validation` resolved `incomplete` on every round. Reviewers raised a gate-evidence finding and the lane paid a fix pass for a gap it could not fix.

## Decision

When the trusted base `.devloops` has no `validation` key (no config file, the key is absent, or the block has no keys) and the current-head rollup holds no check other than the loop-derived checks, the resolver writes the head-stamped artifact with `status: "not_configured"`, `allPassed: false`, empty `suites` and a `warning` that starts `validation not performed` and names `validation.mode` and `validation.fullCommand`. It returns `ok: true`, exits 0 and runs no suite.

`not_configured` is never a pass. Reviewers report the warning once as a note and raise no gate-evidence finding. `assertGateValidationArtifact` checks only the head stamp, so it accepts the record unchanged.

An explicit block keeps today's behavior in every mode. This repository sets an explicit `mode: ci-only` (ADR 0172), so its own gate rounds keep `incomplete` for an empty rollup. A malformed or unreadable base config, a checkout block that differs from the base, pending CI and wrong-head CI stay `incomplete`. Green CI without a block stays `complete` with `authority: "ci-authoritative"`, and red CI stays `failed`.

## Consequences

An unconfigured consumer with no CI stops paying a false gate-evidence finding on every round. The new status value costs one reader guidance line and one runbook phrase. A later issue can key stop and retry routes on `not_configured`. A consumer with CI but no validation block can resolve `not_configured` when the gate reads the rollup before check runs register on a fresh push. Independent CI and merge requirements are unchanged, and a stronger no-CI signal needs an operator decision.
