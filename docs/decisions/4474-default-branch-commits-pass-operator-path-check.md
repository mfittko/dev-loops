# 4474. The operator path check skips default-branch commits on other bases

## Status

Superseded by [4086](./4086-one-hook-diff-approval-per-pr.md), 2026-12-25 ([operator decision](https://github.com/mfittko/dev-loops/issues/4086#issuecomment-8061067420))

## Context

The merge precondition `operator_path_commit` reads every commit between the PR base and the head. A PR that brings `main` into another base, such as `integration/v2`, therefore meets the squash commits of `main` that changed `.claude/hooks/` or the merge wrapper. Their subject is the PR title, so the check refused them, and the named recovery (a branch rewrite) cannot change commits that are on `main`. The operator decided on 2026-12-24 in the question dialog that such a synchronization PR must merge.

The protection may be narrower here because a change that is on the default branch already passed this check, or its review and merge rules, on the way there. The ruleset of the default branch requires a PR and status checks, blocks deletion and force pushes, and has no bypass actor.

## Decision

We skip, for a PR base other than the default branch, what the remote default branch already contains. Item 18 of [the merge preconditions](../../skills/docs/merge-preconditions.md) holds the rule: the remote read with `git ls-remote --symref origin HEAD`, the commit list that excludes the ancestors of that SHA, and the merge-commit rule that accepts only the content and mode of the newest merged default-branch commit for a path that the default branch changed.

We also set `GIT_NO_REPLACE_OBJECTS=1` and `GIT_GRAFT_FILE` to the null device for every git call of the check. This closes a bypass that existed for PRs into the default branch: a local `refs/replace/` entry or a graft could change the subject or the ancestry that the check read.

Rejected alternatives:

- A local ref such as `refs/remotes/origin/main` as the source. Any lane can move it, and nothing refreshes it for a PR with another base.
- A default-branch fetch in the merge wrapper. It changes an operator-owned file.
- The GitHub compare API. It adds a GitHub call to a module that uses only git, and bare-`origin` tests cannot cover it.
- One second diff `<sha>...<head>` with no check that the default branch changed the path. A lane merge commit could roll back an approved hook change that exists only on the other base.
- Counting the paths of skipped commits as approved. A conflict resolution in the same file would pass.
- `git show --remerge-diff` for each merge commit. It needs its own rule for merges with more than two parents.
- Accepting the subject pattern of a squash commit. A lane commit can carry any subject.
- A list of approved commits or a flag. An agent could set it.

## Consequences

The orchestrator can merge a synchronization PR that brings approved hook changes from `main`. A change that is not on the default branch still needs an operator commit. A refusal now costs one `ls-remote` call, plus one fetch for another base.

Limits:

- When both branches changed one protected file, a clean automatic merge is refused and needs one operator commit.
- A merge commit that takes the default-branch version of such a path passes and drops the change of the other base. The reviewers see it in the PR diff.
- The rule relies on synchronization PRs that merge with `--method merge`. Nothing enforces this, and the merge wrapper squashes by default. After a squash synchronization the base does not contain the default-branch commits, so a lane can merge an older default-branch commit and take its version of a hook.
- A merge commit can still change a protected path that an operator commit of the PR also changed, and a commit with a copied operator subject passes.
- A process that edits git configuration or files inside `.git` can still redirect `origin` or forge what git reads. Only replace refs and grafts are covered.
- A PR into the default branch that is refused while the remote cannot be reached gets the evaluation recovery.
