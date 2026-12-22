# 4299. A subagent cannot commit while the merge wrapper differs from HEAD

## Status

Accepted — 2026-12-22 ([issue 4299](https://github.com/mfittko/dev-loops/issues/4299)). Amends [ADR 3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md).

## Context

ADR 3744 records that a lane which edits `scripts/github/merge-pr.mjs` cannot stage it with `git add` from Bash, so the operator commits such edits. Only the name check enforced it. A directory path, `-A`, `-u`, `.`, a glob or `commit -a` does not name the script, and one such edit landed in a lane commit.

## Decision

The consequence line of ADR 3744 is enforced by a state check in the Claude Code PreToolUse Bash hook. The check parses no `git add` or `git commit` form.

- Trigger: a subagent command that holds the word `commit` after backslash-newlines, quotes and backslashes are removed. `git commit-tree` matches. A stage without a commit passes, and the commit that follows it is denied.
- Worktrees checked: the check lists the worktrees of the cwd repository, and the worktrees from the nearest existing directory of each word that holds a `/`. A relative word resolves against the cwd. A word maps to the longest listed root that contains it. A word whose directory cannot be read (`ENAMETOOLONG`, `ELOOP`, `EACCES`) maps to none. A relative word that maps to the cwd root adds nothing. The check reads each mapped root. It also reads the root that contains the cwd, unless that root is a parent of a mapped root.
- Skipped: a root with no `.git` entry, which is a bare repository or a missing directory.
- State: `git status --porcelain -- scripts/github/merge-pr.mjs` with a 5 s timeout. Any output denies. A failed or timed-out `git status` denies too.
- Listing: each `git worktree list` has a 5 s timeout. A failed listing of the cwd repository denies. A timed-out listing from a named path denies. Any other failed listing from a named path adds no root, so a word in no repository stays unmapped.
- Fact: the hook passes `mergeScriptDirty` to the shared decision. An adapter that does not supply it behaves as before.
- Escalation: the deny ends with `stop: escalate; MERGE_PR_OPERATOR_COMMIT`. The next `LOCAL-COMMIT-BEFORE-EXIT` stop block is expected, and the second stop passes.

## Recovery

1. The subagent stops and hands back the lane with the edit uncommitted.
2. The orchestrator reports the lane and the root from the deny reason to the operator once.
3. The operator reviews the edit and commits the merge wrapper in a terminal (`git -C <root> commit`).
4. The orchestrator resumes the lane. The merge wrapper equals HEAD, so the next commit passes.

A work order for a lane that edits the merge wrapper says to commit every other path before the merge wrapper edit.

## Residuals

- A commit created without the trigger word: a git alias, `git am`, a commit brought in by `git pull`, `git fetch` plus `git merge`, `git cherry-pick` or `git reset`, plumbing with no `commit` word, an ANSI-C spelling of the word (`$'\x63ommit'`), a case-variant path, and `GIT_DIR` pointed at a lane's git directory.
- A command whose cwd root is a parent of a named worktree, such as `git commit -a && git -C <lane> ...` from the main checkout: the cwd root is not checked.
- A worktree named only at run time: a variable, a command substitution, a glob or `~` (a `~/` path included).
- A relative path that the shell resolves against another directory than the cwd (`cd tmp && git -C worktrees/lane`), a relative name with no `/`, or a path with a space: the check reads only the worktrees it can map and the cwd worktree.
- The check reads the state before the command runs, so one command that edits the merge wrapper and commits it passes.
- Pi and Codex do not run the check.

While the merge wrapper in a lane is dirty, the check over-blocks: it denies any command of that lane that holds the word `commit`, reads included. This covers a commit of any other path and the resolution commit of a conflict on the merge wrapper.

## Guidance-first answers (`PURPOSE-GUIDANCE-FIRST`)

- Harm: a merge wrapper edit lands in a lane commit with no operator review. The merge wrapper is the merge authorization boundary.
- Recovery: the subagent escalates, because only the operator commits the edit.
- Why guidance plus a later check is not enough: a developer followed `WORKTREE-NONINTERACTIVE-FILE-OPS` and still committed the edit, and a later check cannot tell a lane commit from an operator commit.

## Rejected alternatives

A grammar for every staging form (ADR 3744 records that such a grammar failed five gate rounds), an index check at commit time (the hook runs before the command), a git `pre-commit` hook (it changes the operator's commit path), a check of every worktree (one lane would block all others) and a check at push, gate or merge time.
