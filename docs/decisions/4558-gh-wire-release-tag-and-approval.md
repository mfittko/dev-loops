# 4558. Release gh-wire with its own tag, approval text and allowed branches

## Status

Accepted — 2026-12-26 ([issue 4558](https://github.com/mfittko/dev-loops/issues/4558))

Amends [0032](./0032-tag-driven-release-prerelease-channels.md) for the release of `@dev-loops/gh-wire`: its tag, its branches and its workflow.

## Context

[ADR 3912](./3912-gh-wire-package-in-this-repository.md) gives gh-wire its own version and release workflow in this repository. It left the release tag and the wording of the approval open, because `v*` tags and `approve release v<version>` belong to dev-loops. The operator decided both points in a question dialog on 2026-12-26, recorded in [issue 4558](https://github.com/mfittko/dev-loops/issues/4558).

## Decision

- The release tag of gh-wire is `gh-wire-v<version>`. The approval text for a stable release is `approve release gh-wire v<version>`. We rejected the reuse of `v*` and of the dev-loops text, because one tag or one approval would then release both packages.
- A prerelease may ship from `integration/v2` or `main`. A stable version ships only from `main`.

`.github/workflows/gh-wire-release.yml` carries the release: a job with read rights checks, builds, tests and packs, and a job with publish rights publishes that file. We rejected one job, because build and test code would run with the publish right. The dist-tag rules of ADR 0032 apply unchanged.

## Consequences

The two packages release independently, and an approval names exactly one of them. `approve release gh-wire v<version>` is an operator-owned line ([ADR 0258](./0258-operator-owned-line-registry.md)). The operator publishes the first version by hand and adds the trusted publisher, as the [release runbook](../../skills/docs/release-runbook.md#gh-wire-releases) describes. The allowed branch `integration/v2` needs a new decision or removal after the v2 cutover.

The approval and branch checks have a limit. A tag push runs the workflow file of the tagged commit, so an actor with push rights can tag a commit with an edited workflow that skips both checks. `npm-publish.yml` has the same weakness through `workflow_dispatch`. No GitHub environment or tag ruleset guards it today.
