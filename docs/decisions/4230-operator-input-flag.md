# 4230. `comment-issue.mjs --operator-input` posts relayed operator input unmarked

## Status

Accepted, 2026-12-22 ([issue 4230](https://github.com/mfittko/dev-loops/issues/4230)).

Amends [ADR 3962](./3962-loop-comment-marker.md): with `--operator-input`, `comment-issue.mjs` posts the body without the loop marker.

## Context

An agent that relays an operator addition through `comment-issue.mjs` posts it with the loop marker of [ADR 3962](./3962-loop-comment-marker.md). After the latest grill results comment, the spec-change check never counts it, so the issue stays grill-clean and a lane can implement it without the addition. [ADR 4227](./4227-comments-through-window.md) closed this gap only for comments posted while a grill runs. Its Consequences name the remaining case.

## Decision

1. `comment-issue.mjs` gains the bare flag `--operator-input`. With the flag, the script posts the body without the loop marker, so `detectSpecChangedSinceGrill` counts the comment. The detector is unchanged.
2. With the flag, a body whose first non-empty line opens with `<!-- dev-loops:` or is the grill results heading is refused with no GitHub write, because it would stay uncounted. The `OPERATOR-OWNED-LINE` refusal applies unchanged.
3. `GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL` tells an agent that relays such input to use the flag.

The flag writes no marker, so it proves nothing about the author of a comment.

## Rejected alternatives

- Count every comment after the latest results comment. It reverts ADR 3962.
- A separate operator-input marker with an exception in `isLoopOwnedComment`. An unmarked comment already counts.
- Relay the addition by editing the issue body. It changes the spec-of-record outside the grill.
- Tell the comments apart by author. The operator and the agents post with one credential.

## Consequences

An addition relayed without the flag stays uncounted. A misused flag costs one extra re-grill.

Revert: `git revert` of the PR.
