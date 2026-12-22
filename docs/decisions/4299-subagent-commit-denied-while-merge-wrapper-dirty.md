# 4299. A subagent cannot commit while the merge wrapper differs from HEAD

## Status

Accepted — 2026-12-23 ([issue 4299](https://github.com/mfittko/dev-loops/issues/4299)). Amends [ADR 3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md).

## Context

ADR 3744 records that the operator commits an edit of `scripts/github/merge-pr.mjs`. Only a name check enforced it. A directory-level `git add` does not name the script, and one such edit landed in a lane commit.

## Decision

The Claude Code PreToolUse Bash hook checks the state of the script. It parses no `git add` or `git commit` form.

- Trigger: a subagent command that holds the word `commit`.
- Worktrees: every worktree of the project repository and of the cwd repository. The hook infers no worktree from the command words.
- State: the blob ID of the worktree file and of the index entry must both equal `HEAD:scripts/github/merge-pr.mjs`. A git error, a read error or a passed 8 s deadline denies.
- Fact: the hook passes `mergeScriptDirty` to the shared decision. An adapter without the fact behaves as before.
- Escalation: the deny ends with `stop: escalate; MERGE_PR_OPERATOR_COMMIT`. The next `LOCAL-COMMIT-BEFORE-EXIT` stop block is expected, and the second stop passes.
- Over-block: while the script is dirty in one worktree, every subagent command with the word `commit` is denied in every lane.

## Ceiling

Operator decision, 2026-12-23 (`PURPOSE-DETERMINISTIC-FIT`). The check covers one accident: a directory-level `git add` in a lane worktree stages an edit of the script, and a commit follows, both in plain literal command words. The covered forms are a directory path, `-A`, `-u`, `.`, a pathspec glob and `git commit -a`.

Every other route is out of ceiling. Examples are a hidden trigger word, unknown git global options, `env -S`, `-c include.path`, `core.hooksPath`, writes under `.git/hooks`, git plumbing and environment overrides, conversion attributes, replace refs, symlinks, case variants and faked or copied git directories. A review finding on such a route does not add a rule to the hook.

Later verification is the operator's protected-path check in the merge script. The merge script has no such check yet, and [issue 4358](https://github.com/mfittko/dev-loops/issues/4358) tracks it.

## Recovery

1. The subagent stops and hands back the lane with the edit uncommitted.
2. The orchestrator reports the lane and the root from the deny reason to the operator once.
3. The operator reviews the edit and commits the script in a terminal (`git -C <root> commit`).
4. The orchestrator resumes the lane.

For a worktree with a named error, the orchestrator clears that cause and resumes the lane. A lane that must edit the script commits every other path first (`WORKTREE-NONINTERACTIVE-FILE-OPS` in [worktree guidance](../../skills/docs/worktree-guidance.md)).

## Guidance-first answers (`PURPOSE-GUIDANCE-FIRST`)

- Harm: an edit of the merge authorization boundary lands in a lane commit with no operator review.
- Recovery: the subagent escalates, because only the operator commits the edit.
- Why guidance plus a later check is not enough: a developer followed the guidance and still committed the edit, and a later check cannot tell a lane commit from an operator commit.
