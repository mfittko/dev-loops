# 4227. The grill records a `comments-through` window that the spec-change check reads

## Status

Accepted, 2026-12-20 ([issue 4227](https://github.com/mfittko/dev-loops/issues/4227)).

Amends [ADR 0281](./0281-regrill-on-spec-change.md) for the comparison clause and its deferred open item.

Amends [ADR 3962](./3962-loop-comment-marker.md) for marked comments in the `comments-through` window.

## Context

Issue 4225 went through a grill while an agent posted three operator additions through `comment-issue.mjs`. The grill wrote the body back and posted its results comment without fetching the comments again. The three comments were older than the results comment, so `detectSpecChangedSinceGrill` ignored them. They also carried the loop marker of ADR 3962, so the check would never have counted them. The detector returned `grill_clean` and the issue moved to Next Up without the additions.

## Decision

1. Grill Step 4 tells the caller to fetch the comments again right before the write-back and to fold in or stop on a newer comment. The caller writes the line `comments-through: <ISO 8601 timestamp>|none` into the results comment. The timestamp is the `createdAt` of the newest re-fetched comment.
2. `detectSpecChangedSinceGrill` reads the line from the latest results comment. A comment created after the `comments-through` timestamp and before that results comment counts, with or without a loop marker, unless it is a results comment. The reason stays `spec_changed_since_grill`.
3. A latest results comment without the line has no window and keeps the earlier result. `none`, a value that is not an ISO 8601 timestamp with a time and zone, and a line-shaped variant of the line (bullet, quote marker, upper case, bold, code span or indent) read as `none`. A timestamp later than its own results comment hides no comment posted after that results comment.
4. Comments after the latest results comment and body edits keep the rule of ADR 0281 and ADR 3962.

## Rejected alternatives

- Guidance only. A caller that skips the re-fetch writes a stale line, and only the check sees that.
- The counted-comment set of ADR 0281 inside the window. All three comments of issue 4225 carry the loop marker.
- The refiner's work-order pull time. The detector does not see the work order.
- A separate operator-input marker in `comment-issue.mjs`. It changes every comment and depends on each agent choosing it.

## Consequences

A marked comment that a lane posts while a grill runs causes one extra re-grill. A relayed operator addition posted after the results comment stays uncounted (issue 4230).

Revert: `git revert` of the PR. The trigger is a grill that reports `grill_clean` over comments it never read.
