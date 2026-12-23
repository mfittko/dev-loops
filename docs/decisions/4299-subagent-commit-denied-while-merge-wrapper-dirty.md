# 4299. A subagent cannot commit while the merge wrapper differs from HEAD

## Status

Accepted — 2026-12-23 ([issue 4299](https://github.com/mfittko/dev-loops/issues/4299)). Amends [ADR 3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md).

## Context

ADR 3744 records that the operator commits an edit of `scripts/github/merge-pr.mjs`. Only a name check enforced it. A directory-level `git add` does not name the script, and one such edit landed in a lane commit.

## Decision

The Claude Code PreToolUse Bash hook checks the state of the script at a commit. It parses no `git add` form.

- Trigger: a subagent command with a shell segment whose words start with `git commit` or `git -C <path> commit`.
- Target: the `-C` path of the segment without its quotes, or the payload cwd. Git resolves a relative path against that cwd.
- State: `git --no-optional-locks -C <dir> status --porcelain -- ':(top)scripts/github/merge-pr.mjs'`, once per distinct target, with a 5 s timeout. Output marks the directory dirty. A git error or a timeout denies.
- Fact: the hook passes `mergeScriptDirty` (`[{ dir, error }]`) to the shared decision. An adapter without the fact behaves as before.
- Escalation: the deny ends with `stop: escalate; MERGE_PR_OPERATOR_COMMIT`. The next `LOCAL-COMMIT-BEFORE-EXIT` stop block is expected, and the second stop passes.
- Over-block: while the script is dirty in the target worktree, every subagent commit there is denied, including a commit of other paths.

## Ceiling

Operator decision, 2026-12-23 (`PURPOSE-DETERMINISTIC-FIT`). The check covers a merge script edit staged by any `git add` form (a directory path, `-A`, `-u`, `.`, a pathspec glob) or by `git commit -a`, when the commit runs in one of the two segment forms above.

Every other commit form is outside the ceiling. Examples are a `cd` before the commit, another git global option or a repeated `-C`, an env assignment or wrapper word before `git`, a git alias, a hidden or expanded word, plumbing, `git commit-tree` and a commit run by a script. A review finding on such a form does not add a rule to the hook.

## Recovery

1. The subagent stops and hands back the lane with the edit uncommitted.
2. The orchestrator reports the lane and the directory from the deny reason to the operator once.
3. The orchestrator runs `dev-loops-run --repo-root <checkout> cli/index.mjs loop hook-commit-proposal --lane <lane>` and asks the printed question once, and the operator's `Yes` commits the edit. The proposal covers only `.claude/hooks/` until [issue 4305](https://github.com/mfittko/dev-loops/issues/4305) extends it to the merge script. Until then the operator commits the script in a terminal with `git -C <dir> commit -m "chore(hooks): commit operator-approved hook diff"` (operator decision, 2026-12-23).
4. The orchestrator resumes the lane. The script now equals `HEAD`, so the next commit of the lane passes.

For a directory with a named git error, the orchestrator clears that cause and resumes the lane. A lane that must edit the script commits every other path first (`WORKTREE-NONINTERACTIVE-FILE-OPS` in [worktree guidance](../../skills/docs/worktree-guidance.md)).

## Later verification

A commit form outside the ceiling gets that guidance plus later review. The gate review of the PR diff shows a merge script edit, though not who committed it. [Issue 4358](https://github.com/mfittko/dev-loops/issues/4358) tracks a pre-merge refusal of a PR commit that changes the script without operator approval. Until it lands, no automated check before a merge catches an outside form.

## Guidance-first answers (`PURPOSE-GUIDANCE-FIRST`)

- Harm: an edit of the merge authorization boundary lands in a lane commit with no operator review.
- Recovery: the subagent escalates, because only the operator commits the edit.
- Why guidance plus a later check is not enough for the ceiling forms: a developer followed the guidance and still committed the edit, and a later check cannot tell a lane commit from an operator commit.
