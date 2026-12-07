# 3744. The merge owner exemption is a literal allowlist, redirects are operator words and a cd joins only along an && chain

## Status

Accepted — 2026-12-07 ([issue 3744](https://github.com/mfittko/dev-loops/issues/3744)). Amends [ADR 3727](3727-merge-owner-deny-matches-shell-words.md) and [ADR 0328](0328-shell-file-writes-denied-for-coordinators-and-workers.md). Cites [ADR 3786](3786-merge-owner-deny-reads-sed-and-data-heredocs.md) for the heredoc rule.

## Context

Two Claude Bash hook checks let known forms through after PR 3858.

The merge owner read-only exemption (`commandRunsMergeScript`, ADR 3727) passed a segment that names `scripts/github/merge-pr.mjs` when its command word was a listed read-only tool. The check took the basename of the command word, skipped env-assignment words and ignored flags. So `rg --pre node . <script>`, `git grep -Onode x -- <script>`, `./cat <script>` and `GIT_EXTERNAL_DIFF=node git diff --no-index <script> /dev/null` passed and could run the script.

The shell write-target parser (`shellWriteTargets`, `OPS-EDITOR-TOOL-WRITES`, ADR 0328) kept a second redirect reader, `splitAtRedirects`. It cut `<>` before its `>`, so `echo x <> <tracked file>` yielded no write target. It also joined a relative target to the last literal `cd` whatever the separator, so `cd /nonexistent || true; echo x > a.mjs` was classified as `/nonexistent/a.mjs` while the shell writes `a.mjs` in the repository.

A denylist of exec flags and env names failed review three rounds in a row on PR 3815. Each exec-capable flag or config hook that a tool adds later is a new bypass. An allowlist fails closed on every name it does not list.

## Decision

1. The exemption is a literal allowlist. A segment that names the script, through a word, an env value or the `target` of a redirect operator word, is exempt only when all of these hold. Every other such segment is denied.
   - The segment holds no env-assignment word.
   - The command word is a bare listed tool name with no `/`: `grep`, `rg`, `cat`, `head`, `tail`, `wc`, `ls`, `diff`, `jq`, or `git` with the subcommand `diff`, `show`, `log` or `grep`. Before the git subcommand only `-C <dir>`, `--no-pager` and `-P` pass.
   - Every later word that starts with `-` is `--` or is in the flag set of the tool: `-n` for `grep`, `rg` and `git grep`, `-l` for `wc`, `-<digits>` for `head` and `tail`, and `--author` (also `--author=<value>`) for `git log`. A bare `--author` takes the next word as its value. The flag scan stops at `--`.
   - The tool list and the git subcommand list stay the operator's choice (ADR 3727).
2. A data heredoc that names the script stays exempt under ADR 3786. This record does not change that rule.
3. The tokenizer reads each unquoted, unescaped redirect operator as one operator word: `<`, `>`, `>>`, `>|`, `<>`, `<&`, `>&`, `&>` and `&>>`. Fd digits that start the shell word stay in the `op` text (`2>`, `1<>`). The operator word absorbs its target, which is the attached rest of the word (`>f`) or the next shell word (`> f`). Its `value` is the `op` text followed by the target. A `<(` or `>(` word stays a process-substitution word. `<<` and `<<<` are unchanged. A target of only digits or `-` (`>&2`, `2>&1`, `>&-`) names no file. A `<>` operator counts as a write. `splitAtRedirects` and `REDIRECT_RE` are deleted, and `writeTargets` and `segmentWriteTargets` read the target through one helper (`redirectWriteTarget`).
4. The tokenizer records on each segment the separator that ends it (`sep`). `shellWriteTargets` joins a relative target to a bare `cd` as before, and marks the joined path `unresolvable` unless every separator from the `cd` segment to the target segment is `&&`. A non-`&&` join keeps its path. A `pushd`, a `popd`, a `(cd` group, `builtin cd` and `command cd` make every later relative target unresolvable. The run-target line still sees the joined path, so `cd tmp; node x.mjs` yields the `tmp/x.mjs` run target and a coordinator stays denied.
5. `(cd a && echo x > c)` now yields an unresolvable `c`. It no longer yields the joined `a/c`. This fails closed, because the tokenizer models no subshell group. It replaces the earlier join and the shortcut note that named the leak.

## Consequences

The exemption closes these bypass classes:

- An exec flag on a listed tool: `rg --pre`, `git grep -O`, `git grep --open-files-in-pager`, `git diff --ext-diff`, `git show --textconv`. A flag outside the set voids the exemption, also one that cannot run anything (`cat -A <script>`).
- A path-qualified tool that is not the listed one: `./cat`, `tmp/x/rg`.
- An env-assignment word before a listed tool: `GIT_PAGER`, `GIT_EXTERNAL_DIFF`, `PAGER`, `PATH`, `RIPGREP_CONFIG_PATH`.
- A script named only as an input redirect target: `node < <script>`.

The redirect operator words close these classes in the write-target check:

- `<>` writes, which the old re-parser cut apart.
- Two redirect readers that disagree, because one reader remains.

The `&&`-chain rule closes these classes:

- A `cd` that may have failed (`cd /nonexistent || true; echo x > a.mjs`), ran in a pipe stage or ran in a subshell no longer fixes the directory of a later target.
- `pushd`, `popd`, `builtin cd` and `command cd` no longer leave the join directory stale.

Every existing deny form stays denied, and the main agent keeps every run form.

## Non-goals

- Who owns the merge script, the `MERGE_PR_OWNER` deny text and its compliant form (ADR 3812).
- The read-only tool list and the git subcommand list.
- A script name assembled at run time: a variable, a command substitution, a glob or a brace expansion.
- State set outside the judged segment: a variable exported by an earlier segment (`export GIT_EXTERNAL_DIFF=node; git diff ...`), the shell profile, git config and `.gitattributes` drivers (`diff.external`, textconv, `core.pager`), and an rg config file named by an exported `RIPGREP_CONFIG_PATH`.
- A script written to a file and run later.
- `git commit -F - <<'EOF'` and a multi-segment command whose heredoc body names the script stay denied, because `dataHeredocs` accepts neither. The compliant forms are a single-segment `git commit -m "$(cat <<'EOF' ... EOF)"` and `git commit -F <file>`.
- The write-target shortcuts the code already names: `cp`/`mv -t`, `dd of=`, `install`, `ln`, `touch`, and the commands `OPS-EDITOR-TOOL-WRITES` leaves unclassified.
- A coordinator `tmp/` script run after `pushd` or `popd` (`popd; node x.mjs`): the target is unresolvable and names no `tmp/` path, so no run target is emitted. This ceiling stays as ADR 0328 records it.
- Subshell grouping in the tokenizer. An unmodelled group makes a later relative target unresolvable, which fails closed.
- The `<<` and `<<<` operator words, the unresolve owner rule and the recorder classifier.
- Pi enforcement of either check.
