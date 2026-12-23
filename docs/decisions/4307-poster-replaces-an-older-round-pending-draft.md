# 4307. The poster replaces a pending draft of an older round

## Status

Accepted, 2026-12-22 ([issue 4307](https://github.com/mfittko/dev-loops/issues/4307)).

Amends [4167](./4167-review-ledger-marker-binds-posted-review.md) for the rejected alternative "Replacing the stale pending draft in the poster" only. Every decision of that record stays in force.

## Context

A `--submit pending` call without an opener left an own same-head draft in place. When the draft held an older round at that head, the author did not get the newer findings. The draft names the ledger it was rendered from (ADR 4167), so the poster can tell the two apart.

ADR 4167 rejected the replacement because it restructures the pending path and misses a draft submitted on the GitHub page. The replacement needs one added condition on the existing stale-draft path, and the posted check of ADR 4167 still covers a draft submitted on the page.

## Decision

On the `review` gate, a `--submit pending` call without `--human-opener-file` replaces an own same-head pending draft when the round's ledger `loggedAt` matches `^[0-9T:.+\-Z]+$` and the draft's `dev-loops:review-ledger` line directly after the header marker is absent or names another value. The poster deletes the draft after the preview confirm and creates a new pending review. The posted check and the poster read that line through one helper.

The exception is a same-head own submitted review without `--new-round`. The existing submitted-review branch then decides the result: `noop` or `updated` after the draft delete with no new pending review, or a refusal before the delete when the round adds an inline finding.

Rejected:

- Updating the draft body in place: GitHub keeps the older round's inline comments on the draft.
- Comparing the `round=<n>` value: two rounds at one head usually share it.
- Replacing in the `comment`, `approve` and `request-changes` modes: the coordinator runs `--submit pending` before the submit choice.

## Consequences

A replaced draft loses a pending opener and any text the operator typed into it on GitHub. A run that stops between the delete and the create leaves no draft, and a rerun creates one.
