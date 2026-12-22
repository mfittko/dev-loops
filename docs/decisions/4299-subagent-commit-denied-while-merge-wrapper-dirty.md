# 4299. A subagent cannot commit while the merge wrapper differs from HEAD

## Status

Accepted — 2026-12-22 ([issue 4299](https://github.com/mfittko/dev-loops/issues/4299)). Amends [ADR 3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md).

## Context

ADR 3744 records that a lane which edits `scripts/github/merge-pr.mjs` cannot stage it with `git add` from Bash, so the operator commits such edits. Only the name check enforced it. A directory path, `-A`, `-u`, `.`, a glob or `commit -a` does not name the script, and one such edit landed in a lane commit.

## Decision

The consequence line of ADR 3744 is enforced by a state check in the Claude Code PreToolUse Bash hook. The check parses no `git add` or `git commit` form.

- Trigger: a subagent command that holds the word `commit` after backslash-newlines, quotes and backslashes are removed. `git commit-tree` matches. A stage without a commit passes, and the commit that follows it is denied. A `core.hooksPath` override (`git -c` or a `git config` write) also triggers the check.
- Worktrees checked: every worktree of the project repository (the repository that holds the hook) and of the cwd repository. The check infers no worktree from the command words, because that inference cannot be made safe (stepwise `cd`, repeated `-C`, a clean worktree named in a commit message, shell expansions, case variants, symlinks). The project listing also covers a cwd outside any repository and a missing cwd.
- Skipped: a root whose directory is missing, and the entry that `git worktree list --porcelain` marks `bare`. Every other listed directory with no `.git` entry counts as dirty, so files that fake a git directory in a linked worktree do not exempt it.
- Attributes: a root whose `HEAD` holds the wrapper counts as dirty when `git check-attr filter working-tree-encoding ident` reports a value other than `unspecified` for it, because a conversion can commit content that differs from the compared bytes.
- Plumbing: with every checked root clean, a subagent commit command is still denied when its shell words hold one of these: an assignment of `GIT_INDEX_FILE`, `GIT_DIR`, `GIT_WORK_TREE` or `GIT_CONFIG_*`; a word that starts with `--git-dir`, `--work-tree` or `--config-env`; `commit-tree` as a git subcommand; a `git -c` key that starts with `filter.` or equals `core.attributesFile`, `core.worktree` or `core.hooksPath`, or is `include.path` or `includeIf.*.path`; a `git config` command that writes `core.hooksPath`; an `env -S` or `--split-string` payload that names `git`; a git global option that the check cannot classify (not a known flag, not a known option with a value, no `=`), when the command holds `commit`, `config` or `commit-tree`. A commit message never matches. The match also reads substitutions and shell `-c` or `eval` text, and an unterminated quote falls back to the raw text. The deny is recoverable (`policy-hook: MERGE_PR_COMMIT_PLUMBING`): the actor commits with a plain `git -C <worktree> commit`, and passes a message that trips the check with `git commit -F <file>`.
- State: the raw blob ID of the worktree file and the blob ID of the index entry must both equal `HEAD:scripts/github/merge-pr.mjs`. The index read matches the path without regard to case, so a case variant entry counts as dirty. A symlink at the file or above it never matches. The check does not use `git status`, because `git status` obeys `skip-worktree` and `assume-unchanged`. Every git read ignores replace refs (`GIT_NO_REPLACE_OBJECTS=1`), because a replace ref can make `HEAD` show the staged tree.
- Hook directory: when the command also holds the word `git`, a root whose `HEAD` holds the wrapper counts as dirty when `git config --get core.hooksPath` there returns a value, because a hook in that directory can rewrite the index during a plain commit. This covers a value that any earlier call or config file set. The deny names the recovery: `git config --unset core.hooksPath`, then commit again. A failed read denies.
- Project listing: the hook lists the worktrees with `-C` on the directory two levels above itself, so a `git init` under `.claude/` does not replace the project repository.
- Listing: each listing reads the `HEAD` commit IDs, and one `git cat-file --batch-check` reads the `HEAD` blob IDs. A directory that is missing or in no repository adds no listing.
- Deadline: the whole check has one 8 s budget, well under the harness hook timeout. A git error, a read error or a passed deadline denies.
- Fact: the hook passes `mergeScriptDirty` to the shared decision. An adapter that does not supply it behaves as before.
- Escalation: the deny ends with `stop: escalate; MERGE_PR_OPERATOR_COMMIT`. The next `LOCAL-COMMIT-BEFORE-EXIT` stop block is expected, and the second stop passes.

## Recovery

1. The subagent stops and hands back the lane with the edit uncommitted.
2. The orchestrator reports the lane and the root from the deny reason to the operator once.
3. The operator reviews the edit and commits the merge wrapper in a terminal (`git -C <root> commit`).
4. The orchestrator resumes the lane. The merge wrapper equals HEAD, so the next commit passes.

For a worktree with a named error, the orchestrator clears that cause and resumes the lane.

`WORKTREE-NONINTERACTIVE-FILE-OPS` in [worktree guidance](../../skills/docs/worktree-guidance.md) tells a lane that must edit the merge wrapper to commit every other path first.

## Threat model

Orchestrator decision under maximum autonomy mode, 2026-12-22. The hook steers an honest agent away from an accidental commit of a dirty merge wrapper, such as a directory-level `git add`. Deliberate evasion with git plumbing is out of its scope. It is a documented residual with no automated check before a merge. Follow-up `issue 4358` tracks a real pre-merge check. Later reviews add residuals and do not reopen the design.

## Residuals

- A plumbing route with no trigger word, or one that names none of the plumbing words above.
- A commit created without the trigger word. Hidden word forms are an ANSI-C spelling (`$'\x63ommit'`), a command substitution, a variable or a script file that holds the word, and a git alias. Other forms are `git am`, a commit brought in by `git pull`, `git fetch` plus `git merge`, `git cherry-pick` or `git reset`, and plumbing with no `commit` word.
- The zsh `=git` spelling and the bash brace form `git {commit-tree,}`. The plumbing match does not expand them.
- A worktree of a repository that is neither the project repository nor the cwd repository.
- A `cp -R` copy of a listed worktree. Its `.git` file points at the listed worktree, so a commit from the copy lands on that branch, and the check does not read the copy.
- A change of the file mode only. The check compares content.
- `.claude/hooks/` files under `WORKTREE-HOOK-FILES-OPERATOR-COMMITS` are out of scope.
- The check reads the state before the command runs, so one command that edits the merge wrapper and commits it passes.
- Pi and Codex do not run the check.
- The plumbing match does not read a command in a heredoc or pipe that feeds a shell.
- `HOME=<dir> git commit` and `XDG_CONFIG_HOME=<dir> git commit` with a filter in the config under that directory. The check does not read that config.
- `GIT_ATTR_SOURCE=<tree>` and `git -c attr.tree=<tree>`. The check does not read attributes from that tree.
- Over-deny: a submodule lists its main entry as its git directory, with no `.git` entry and no `bare` mark, so a subagent commit from a submodule cwd is denied. This repository has no submodules.
- Over-deny: a git operation that removes or updates a checked worktree while the check runs can cause a false deny. The orchestrator resumes the lane once the listed worktree is clean or gone.

While the merge wrapper is dirty in any checked worktree, the check over-blocks: it denies every subagent command that holds the word `commit`, in every lane, reads included. This covers a commit of any other path and the resolution commit of a conflict on the merge wrapper. The content comparison applies no checkout filter, so a checkout that converts line endings, or a sparse checkout that omits the wrapper, counts as dirty.

## Guidance-first answers (`PURPOSE-GUIDANCE-FIRST`)

State check:

- Harm: a merge wrapper edit lands in a lane commit with no operator review. The merge wrapper is the merge authorization boundary.
- Recovery: the subagent escalates, because only the operator commits the edit.
- Why guidance plus a later check is not enough: a developer followed `WORKTREE-NONINTERACTIVE-FILE-OPS` and still committed the edit, and a later check cannot tell a lane commit from an operator commit.

Plumbing deny, which also applies in a repository without a merge wrapper:

- Harm: such a commit can write a wrapper edit that the state check does not read.
- Recovery: the subagent recovers alone with a plain `git -C <worktree> commit`.
- Why guidance plus a later check is not enough: a later check cannot tell a lane commit from an operator commit.

## Rejected alternatives

A grammar for every staging form (ADR 3744 records that such a grammar failed five gate rounds), an index check at commit time (the hook runs before the command), a git `pre-commit` hook (it changes the operator's commit path), a check of only the worktrees that the command names by path words and the cwd (the inference cannot be made safe) and a check at push, gate or merge time.
