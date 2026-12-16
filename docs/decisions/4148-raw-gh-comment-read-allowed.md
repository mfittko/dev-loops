# 4148. A raw gh issue or PR read passes, comment and review reads included

## Status

Accepted, 2026-12-16 ([issue 4148](https://github.com/mfittko/dev-loops/issues/4148)).

Amends [4109](4109-raw-gh-read-allowed-comment-read-denied.md): the rule no longer denies a raw `gh issue view`, `gh issue list` or `gh pr view` that prints comment or review text.

## Context

[ADR 4109](4109-raw-gh-read-allowed-comment-read-denied.md) kept one read-side check. It denied a raw read with `--comments`, `-c`, or a `--json` list holding `comments`, `reviews` or `latestReviews`. That record states that the check closes no exposure today: `view-issue.mjs --json comments` and `view-pr.mjs --json comments` return the same unfiltered text.

Measured on 2026-12-16 on one machine: at least 12 distinct tool calls failed with the read denial in the session transcripts changed since December 15, counted by tool call ID. Each one costs the denied call and a second call through the wrapper.

Operator decision, 2026-12-16: remove the read check for every actor. The write rows stay.

## Decision

1. `RAW-GH-WRAPPER-ONLY` drops the read-side check. `rawGhCommentReadForm`, `RAW_GH_READ_VERBS` and the `commentReadForm` branch leave `bash-gate-decisions.mjs`. A raw `gh issue view`, `gh issue list`, `gh issue ls` or `gh pr view` passes for every actor, with or without comments or reviews.
2. The write rows do not change: `gh issue create|edit|close|reopen`, `gh label create` and, for a subagent, `gh run rerun`.

Reversed sentences of ADR 4109:

- Item 2 of the Decision, which gave `RAW-GH-WRAPPER-ONLY` the read-side check.
- The protection that comment and review text reaches an agent only through a wrapper.

## Rejected alternatives

- Keep the check for subagents only. It keeps the code, and a subagent gets the same unfiltered text from the wrapper.
- A trust filter in `view-issue.mjs` and `view-pr.mjs`. That is a separate change with its own decision.
- Turn the denial into a warning. The raw-call advisory of the retro already records each raw `gh` call.

## Consequences

`GATE-REVIEW-COMMENT-TRUST` does not change ([ADR 0248](0248-detector-evidence-trust-filter.md)). Agent prose still never tells an agent to read comments or reviews with raw `gh`, and `test/contracts/no-raw-comment-readers-contract.test.mjs` enforces that. The scripts that filter by `isTrustedCommentAuthor` do not change.

Rollback: `git revert` of the PR, which restores the read check. Trigger: a combined-retro finding that untrusted comment text reached an agent through a raw read and caused a wrong action.
