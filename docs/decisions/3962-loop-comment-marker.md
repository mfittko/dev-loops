# 3962. comment-issue.mjs marks agent comments as loop-owned

## Status

Accepted, 2026-12-11 ([issue 3783](https://github.com/mfittko/dev-loops/issues/3783)).

Amends [3783](./3783-logical-decomposition-size-escalation.md): adds slice B1, the loop comment marker on comments posted through `comment-issue.mjs`.

Amended by [ADR 4227](./4227-comments-through-window.md): a marked comment in the `comments-through` window counts.

Amended by [ADR 4230](./4230-operator-input-flag.md): with `--operator-input`, the body is posted without the loop marker.

## Context

The spec-change detector counts every comment on an issue after the grill, so a milestone-move note, a gate deferral or a follow-up note sent the issue back to the grill. [ADR 0281](./0281-regrill-on-spec-change.md) already says that loop-owned comments do not count. A comment that opens with a dev-loops marker is loop-owned. A note posted through `comment-issue.mjs` carried no marker.

Source: [issue 3783](https://github.com/mfittko/dev-loops/issues/3783), slice B1, PR 3962.

## Decision

`comment-issue.mjs` prepends the loop comment marker unless the first non-empty line already opens with a dev-loops marker or is the grill results heading. The detector `detectSpecChangedSinceGrill` is unchanged.

[ADR 0281](./0281-regrill-on-spec-change.md) stays as it is. Its rule that loop-owned comments do not count already covers a marked comment, so this record has no Amends line for it. A comment a human types and a body edit still count.

## Consequences

A note an agent posts through `comment-issue.mjs`, including a milestone-move note, a gate deferral or a follow-up note, no longer sends the issue back to the grill. The release retro decides to file, fold or drop a follow-up.
