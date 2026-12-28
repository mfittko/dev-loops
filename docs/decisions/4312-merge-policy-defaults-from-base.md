# 4312. Merge checks read the defaults layer from the base branch

## Status

Accepted, 2026-12-22 ([issue 4312](https://github.com/mfittko/dev-loops/issues/4312)). Amends [4127](4127-detector-policy-config-from-base.md) and [4113](4113-mandatory-angle-floor-from-base.md).

Amended by [4301](4301-mandatory-angle-strength-from-base.md): a base `.devloops` that the tree lists but whose blob cannot be read now fails closed.

Amended by [4693](4693-size-budget-config-from-base.md): the size budget reads `gates.size` and `classify` from the base commit, so that exception is gone.

## Context

ADR 4127 reads the detector's `.devloops` layer from the PR base, and `merge-pr` does the same for its own config load. Both still took `.pi/dev-loop/defaults` from the invoking checkout's disk. That file is tracked and is not git-ignored. A PR could commit it and set merge-policy keys that the base `.devloops` omits, for example `refinement.maxCopilotRounds: 0` or `gates.requireFanoutEvidence: false`.

## Decision

With a base ref name, both merge checks (the evidence detector and the config load of `merge-pr`) read `.devloops` and `.pi/dev-loop/defaults` from `origin/<baseRefName>`. Only the extension defaults come from the running toolchain. A file that the base commit does not hold adds no layer. A base read failure or a base file that does not load fails closed with no disk fallback. The recovery is `git fetch origin <base>` or a fix of the base file.

This replaces the ADR 4127 statement that `.pi/dev-loop/defaults` comes from the invoking checkout's disk, for the policy config with a base ref name. Without a base ref name, and for the head angle layer, the file still comes from disk.

Rejected alternatives: git-ignoring the file (it is a supported tracked layer, and `git add -f` still commits it); refusing a PR that touches it (blocks legitimate edits and leaves a stale checkout able to change the policy); a second reader for the defaults file.

## Consequences

A PR's committed `.pi/dev-loop/defaults` cannot change the base-sourced policy config for its own merge. A change to that file takes effect there after it reaches the base branch. There are two exceptions. The head angle layer still takes the file from disk. The inline-verdict size budget still reads `gates.size` and `classify` from the invoking checkout.

The base defaults file must be a regular file with no symlinked parent directory. A symlinked parent reads as no layer.

A `.pi/dev-loop/defaults` file that the base tree lists but whose blob cannot be read fails closed. A failed tree check fails closed too. Only a path that the tree does not list reads as absent. This rule covers the defaults file only: a base `.devloops` that the tree lists but whose blob is missing still reads as absent and adds no layer.
