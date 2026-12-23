# 4301. The strength of a base mandatory angle comes from the base branch

## Status

Accepted, 2026-12-23 ([issue 4301](https://github.com/mfittko/dev-loops/issues/4301)). Amends [4113](4113-mandatory-angle-floor-from-base.md) and [4312](4312-merge-policy-defaults-from-base.md).

## Context

ADR 4113 takes the mandatory angle floor from the base branch, by name. Angle entries merge by name across config layers. A PR head could keep a base mandatory angle and change its prompt, persona, scope, model or tier. The findings ledger records only angle names, so the merge check passed.

## Decision

The merge check of the evidence detector requires the head angle layer to resolve the persona, prompt, scope, model and tier of each base mandatory angle to the base values. It compares the values of the resolvers the dispatch side calls, and refuses a head that changes one.

To change the definition of an angle that `.devloops` marks `mandatory: true`, a first PR drops `mandatory: true` and keeps the base definition. A second PR changes the definition. An angle that the toolchain's `extension-defaults.yaml` marks mandatory changes through a toolchain release.

With a base ref name, an empty head SHA, an unresolvable head commit or an unreadable head `.devloops` fails the merge check with `config_load_failed`.

A base `.devloops` that the base tree lists but whose blob cannot be read fails closed with `config_load_failed`, as `.pi/dev-loop/defaults` does under ADR 4312. A failed tree check fails closed too.

Rejected alternatives:

- Use the base definition on the dispatch side. It needs base config reads in the dispatch scripts and an ADR 4127 amendment.
- Record a digest of the strength fields in the ledger. The head writes the ledger.
- Compare the resolved model for each harness. It refuses every PR that changes a tier model.
- Refuse any difference between head and base angle entries. It also refuses changes to non-mandatory angles and to selection fields.

## Consequences

A PR that improves the definition of a mandatory angle needs two PRs or a toolchain release. The comparison is exact, so a whitespace-only prompt edit is refused. The strength comparison does not run in CI or in `reconcile-gate-evidence-status.mjs` (`--skip-fanout-ledger-check`). The refusal of an unreadable head angle layer source does reach both, because both pass `--base-ref-name`. Both fetch the PR head.

The check compares configs. It does not prove which prompt a reviewer received.

Three residual risks stay open. The extension defaults layer comes from the running toolchain on both sides, so a PR that edits `extension-defaults.yaml` is not compared. The repository-wide model maps `models.tiers`, `models.roles.review` and `models.roleTiers.review` are not compared either. The head `.pi/dev-loop/defaults` layer comes from the disk of the invoking checkout and not from the PR head commit, so a definition that a PR commits in that file is not compared when the check runs in another checkout.
