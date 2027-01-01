# 4558. Release gh-wire with its own tag, approval text and allowed branches

## Status

Accepted — 2026-12-26 ([issue 4558](https://github.com/mfittko/dev-loops/issues/4558))

Amends [0032](./0032-tag-driven-release-prerelease-channels.md) for the release of `@dev-loops/gh-wire`: its tag, its branches, its workflow and its GitHub release, which never takes the "Latest" mark.

## Context

[ADR 3912](./3912-gh-wire-package-in-this-repository.md) gives gh-wire its own version and release workflow in this repository. It left the release tag and the wording of the approval open, because `v*` tags and `approve release v<version>` belong to dev-loops. The operator decided both points in a question dialog on 2026-12-26, recorded in [issue 4558](https://github.com/mfittko/dev-loops/issues/4558).

## Decision

- The release tag of gh-wire is `gh-wire-v<version>`. The approval text for a stable release is `approve release gh-wire v<version>`. We rejected the reuse of `v*` and of the dev-loops text, because one tag or one approval would then release both packages.
- A prerelease may ship from `integration/v2` or `main`. A stable version ships only from `main`.

`.github/workflows/gh-wire-release.yml` carries the release: a job with read rights checks, builds, tests and packs, and a job with publish rights publishes that file. We rejected one job, because build and test code would run with the publish right. The dist-tag rules of ADR 0032 apply unchanged. The publish job runs in the GitHub environment `npm-gh-wire`, and the trusted publisher names this environment.

## Consequences

The two packages release independently, and an approval names exactly one of them. `approve release gh-wire v<version>` is an operator-owned line ([ADR 0258](./0258-operator-owned-line-registry.md)). The operator publishes the first version by hand and adds the trusted publisher, as the [release runbook](../../skills/docs/release-runbook.md#gh-wire-releases) describes. The allowed branch `integration/v2` needs a new decision or removal after the v2 cutover.

Two repository settings protect the checks. The ruleset release tags lets only repository admins create, move or delete v* and gh-wire-v* tags. The environment npm-gh-wire lets only gh-wire-v* tags publish. The checks need both settings to stay active.
