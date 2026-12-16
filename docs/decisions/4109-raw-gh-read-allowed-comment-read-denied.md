# 4109. A raw gh issue or PR read passes unless it prints comment or review text

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r32).

Amended by [4148](4148-raw-gh-comment-read-allowed.md): the read check is removed, and a raw read that prints comment or review text passes.

Amends [3761](3761-raw-gh-wrapper-only-bash-gate-rule.md) (the record is numbered by its PR, because issue 3906 already owns a record): the rule no longer denies `gh issue view`, `gh issue list` and `gh pr view`.

## Context

[ADR 3761](3761-raw-gh-wrapper-only-bash-gate-rule.md) made `RAW-GH-WRAPPER-ONLY` deny every raw `gh issue` and `gh pr view` form that has a wrapper, reads included. The original failure was orchestrator contract hygiene on 2026-12-02 and 2026-12-03.

Observed in the v1.1.0 combined retro of issue 3753: D24 (denials on issues 3104, 3603 and 3620, each recovered once) and L375, L396 and L445 (the pre-grill of issue 3897 was blocked). Estimate, not measured: every raw read of a fact field such as `headRefOid` costs one denial round trip across every actor.

A read that prints a head SHA or a state exposes no untrusted text. Comment and review text is untrusted. The check routes comment and review reads to the wrapper scripts. A trust filter in those wrappers ([ADR 0248](0248-detector-evidence-trust-filter.md)) is a follow-up candidate.

## Decision

1. `RAW_GH_WRAPPERS` drops the `gh issue view`, `gh issue list` and `gh pr view` rows. A raw read of these forms that prints no comment or review text passes for every actor.
2. `RAW-GH-WRAPPER-ONLY` gains one read-side check. A raw `gh issue view|list|ls` or `gh pr view` is denied when it carries a `--json` field list (`--json x` or `--json=x`) that holds `comments`, `reviews` or `latestReviews`. A raw `gh issue view` or `gh pr view` is also denied with `--comments` or `-c` (a value form such as `--comments=true` or `-c=true` included); `-c` means `--comments` on a view verb only. `latestReviews` is the sibling field that prints review bodies. `gh pr list|ls|status` and `gh issue status` had no row at the base and stay allowed. The deny reuses the rule ID and its `policy-hook:` line and names `view-issue.mjs --json comments` (for `gh issue view|list|ls`) or `view-pr.mjs --json <fields>` as the compliant form; `list-issues.mjs` takes no `--json` option.
3. The write rows and the other rows stay unchanged: `gh issue create|edit|close|reopen`, `gh label create` and, for a subagent, `gh run rerun`.

Protections that remain: every write row, and the comment and review text reaching an agent only through a wrapper. Raw `gh api` comment reads stay outside the check.

## Rejected alternatives

- Keep the three read rows. The D24 cost is repeated on every actor.
- A new rule ID for the read check. The existing rule and its compliant-form entry already name the wrapper.
- A trust filter inside the wrappers. That is a separate change.

## Consequences

The read check routes comment and review reads to the wrappers. `view-issue.mjs --json comments` and `view-pr.mjs --json comments` return the same unfiltered text today, so the check closes no exposure until a wrapper trust filter lands. That filter is a follow-up candidate and out of scope here. The check is a token match per shell segment: a flag fused into a short-flag cluster passes.

Accepted gaps, from the gap list at [ADR 3761](3761-raw-gh-wrapper-only-bash-gate-rule.md) line 25: `$'--comments'`, `bash -c`, `xargs`, `eval`, `$(...)`, `gh issue -R o/r view` and a `GH_FORCE_TTY` preview. The check is a guardrail for cooperative agents.

Rollback: `git revert` of the slice PR, which restores the three rows. Trigger: a v1.2.0 combined-retro finding that untrusted comment text reached an agent through a raw read, or that raw-read denials rose.
