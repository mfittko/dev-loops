# 3602. Regenerate a conflicted root lockfile when merging the base

## Status

Accepted — 2026-11-30 ([issue 3602](https://github.com/mfittko/dev-loops/issues/3602)).

Amends [ADR 0066](./0066-pr-pickup-integrate-base-first-never-ci-wait-dirty.md) and [ADR 0096](./0096-integrate-base-before-every-gate-round.md), the way ADR 0096 amends ADR 0066. Those records say that `scripts/loop/resolve-pr-conflicts.mjs` auto-resolves only additive CHANGELOG conflicts. This record adds one more auto-resolved case. The pickup preflight and the gate-round base refresh stay as those records decided.

## Context

A PR that changes a dependency conflicts with the base whenever the base changes the same root lockfile. The resolver failed closed on every such conflict, so the loop stopped and waited for a manual lockfile merge at pickup and at every gate round. A lockfile is a derived file. The package manager rebuilds it from the manifest and the base lockfile.

## Decision

`resolve-pr-conflicts.mjs` also auto-resolves a conflict of a root lockfile (`package-lock.json`, `pnpm-lock.yaml`, `bun.lock`, `yarn.lock`), alone or together with an additive CHANGELOG conflict. It checks out the base side (`git checkout --theirs`), runs one fixed install command per lockfile name at the repository root, stages the file and commits the merge. A failing or non-starting regenerate step aborts the merge and refuses with the step's error. A non-additive CHANGELOG conflict refuses before any regenerate call.

Every other conflicted path still fails closed, naming all conflicted paths: `package.json`, a nested lockfile and any source file.

Rejected: resolving `package.json` conflicts (a manifest merge is a semantic choice), detecting the package manager (the fixed per-name table is deterministic), and a frozen verification install after the regenerate (a separate gate concern).

## Consequences

A lockfile-only base conflict no longer stops the loop. The regenerated lockfile is part of the merge commit, so the validation of the resolved files runs on it.

Known limits, each a follow-up outside this issue:
- `yarn install` has no `--ignore-scripts` flag, so lifecycle scripts can run.
- pnpm and yarn berry may default to a frozen install under `CI=true`, which makes the regenerate fail and abort the merge.
- The regenerate step has no timeout, so a hung install hangs the resolver.
