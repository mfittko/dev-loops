# 4832. The operator route ends when neither spec source yields the recorded digest

## Status

Accepted, 2026-12-31 ([issue 4832](https://github.com/mfittko/dev-loops/issues/4832)).

Amends [ADR 3056](./3056-partial-spec-decision-rounds-keep-moving.md), decision 6, for the draft and pre-approval operator routes.

## Context

`loop gate-coordination` read only the linked issue when the issue held a formal spec. A round that used the pull request description as its spec then looked answered, although nobody had changed a spec. The context builder already compares both sources ([ADR 0333](./0333-spec-decision-stop-retires-automatically.md), decision 1).

## Decision

1. A pending human decision counts as answered only when the recorded `specDigest` differs from the digest of the single linked issue and from the digest of the pull request description, each when it exists.
2. A failed issue read and several linked issues keep the decision open.
3. When both digests exist, the operator item names how the agent writes the answer into both texts: it edits the issue and runs `edit-pr.mjs --sync-checklists` for Acceptance criteria and Definition of done, and makes the same edit in both texts for Non-goals.

## Consequences

An edit of one text alone keeps the route open while the other text still holds the recorded spec. The round log keeps its form.
