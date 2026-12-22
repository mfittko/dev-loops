# 3943. A version-only manifest change is no risk-path touch

## Status

Accepted — 2026-12-15 ([issue 3943](https://github.com/mfittko/dev-loops/issues/3943))

Amends [0071](./0071-review-proportionality-non-overridable-floors.md) for the `package.json` entries of the risk-path denylist.

## Context

0071 put `package.json` and `**/package.json` on the risk-path floor of `GATE-EXEC-PROPORTIONALITY`, so any touch forces full fan-out. A release bump touches three manifests (`package.json`, `packages/core/package.json`, `.claude/package.json`) and changes no logic. It still paid the full fan-out: 3 Opus review units at the draft gate and 4 Opus review units plus a judge at the pre-approval gate. The floor guards against dependency and script changes. A bump changes only `version` and the first-party pins that `scripts/release/bump-version.mjs` writes.

## Decision

- A modified `package.json` is no risk-path touch when its base and head texts parse to plain objects that differ only in `version` and in the `dependencies` entries `dev-loops` and `@dev-loops/core`. A differing pin must exist on both sides and its new value must match `^?<semver>`.
- A pure predicate (`isVersionOnlyManifestChange`) compares the two texts. `touchesRiskPath` takes the proven paths as an optional list and skips only the two shipped `package.json` globs for them. Every other shipped glob and every `lightMode.riskPaths` glob still applies.
- One git helper (`detectVersionOnlyManifests`) reads `git diff --raw` over `base...head` and the two blobs of each modified regular-file manifest. The dispatch decision and the merge-gate re-verify both call it.
- Fail closed: an absent fact, a missing head, an unparseable or non-object manifest, an added, deleted or symlinked manifest, a failed read, any other changed key or a non-semver pin keeps the touch.

Rejected: parsing the version change out of the diff text, because hunk parsing is fragile. Rejected: dropping the denylist entries or adding a config switch, because either removes the dependency and script guard for every PR. Rejected: changing the `write-gate-context.mjs` angle floor and the diff-class tier path match, which keep treating every changed `package.json` as a touch.

## Consequences

A release or prerelease PR whose manifests change only `version` and the first-party pins resolves `inline` when it is otherwise under the light-mode caps. Any other `package.json` change still forces full fan-out.
