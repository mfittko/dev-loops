# 3744. The merge owner check denies every subagent command that names the script, redirects are operator words and a cd joins only along an && chain

## Status

Accepted — 2026-12-07 ([issue 3744](https://github.com/mfittko/dev-loops/issues/3744)). Decision 1 revised by the operator on 2026-12-08. Amends [ADR 3727](3727-merge-owner-deny-matches-shell-words.md), [ADR 3786](3786-merge-owner-deny-reads-sed-and-data-heredocs.md), [ADR 3812](3812-merge-owner-deny-names-read-tool.md) and [ADR 0328](0328-shell-file-writes-denied-for-coordinators-and-workers.md). Restores the raw-text test of [ADR 0297](0297-subagent-may-run-merge-test-files.md), which [ADR 0331](0331-merge-owner-deny-matches-run-position.md) replaced with a run-position match.

Amended by [3897](3897-merge-owner-grant-in-the-merge-wrapper.md): a runtime guard in the merge script is the merge-owner boundary.

Amended by [3600](3600-coordinator-script-runs-outside-sanctioned-roots.md): a `run` target also covers a direct interpreter run of a script outside the sanctioned roots.

Amended by [4533](4533-read-refusals-merge-name-check-judge-search-harness-recovery.md): decisions 1, 2 and 6 end.

Amended by [4086](4086-one-hook-diff-approval-per-pr.md): lanes commit merge wrapper edits with their change.

The filename keeps the original slug so that existing links stay valid. The literal-grammar exemption it names is superseded (decision 1).

## Context

Two Claude Bash hook checks let known forms through after PR 3858.

The merge owner read-only exemption (`commandRunsMergeScript`, ADR 3727) passed a segment that names `scripts/github/merge-pr.mjs` when its command word was a listed read-only tool. The check took the basename of the command word, skipped env-assignment words and ignored flags. So `rg --pre node . <script>`, `git grep -Onode x -- <script>`, `./cat <script>` and `GIT_EXTERNAL_DIFF=node git diff --no-index <script> /dev/null` passed and could run the script.

The shell write-target parser (`shellWriteTargets`, `OPS-EDITOR-TOOL-WRITES`, ADR 0328) kept a second redirect reader, `splitAtRedirects`. It cut `<>` before its `>`, so `echo x <> <tracked file>` yielded no write target. It also joined a relative target to the last literal `cd` whatever the separator, so `cd /nonexistent || true; echo x > a.mjs` was classified as `/nonexistent/a.mjs` while the shell writes `a.mjs` in the repository.

A denylist of exec flags and env names failed review three rounds in a row on PR 3815. A literal-grammar allowlist, the first design of this record, then took five draft_gate rounds: each round found a new rebinding or shell-grammar bypass, each fix widened the parser and its over-denies grew (`X=<script>`, a bracketed grep pattern). A plain name check has no grammar to bypass.

## Decision

1. The merge owner check is a plain name check (operator decision of 2026-12-08, made in direct conversation). For a subagent (any role other than the main session, `role` non-null), `decideMergePrOwnerDeny` denies every Bash command whose text names the script. This covers running it, shell reads (`cat`, `grep`, `git diff` and the like), heredocs and every other form. The check is `commandNamesMergeScript(command)`. It first deletes each backslash-newline. It then tests two views of that text: the plain text, and the text with each `$'...'` span replaced with its body decoded by the tokenizer's `decodeAnsiC` (`merge$'\x2d'pr` reads as `merge-pr`). In each view it removes every `\`, `'` and `"` and every `$` before a quote, and tests `/merge-pr\b(?![\w.-]*\.test\.mjs\b)/`. The command names the script when either view matches. This is the raw-text test of ADR 0297. A `merge-pr` test-file path (`test/github/merge-pr.test.mjs`) stays allowed (ADR 0297). `commandNamesMergeScript` replaces `commandRunsMergeScript`.
   - The check does no shell parsing and has no exemption: no read-only tool, flag, git subcommand, env-word, pipe or data heredoc exemption.
   - The parser code is deleted: `readOnlyCommand`, `literalGrammar`, `mergePayloadWord`, the rebinding check, the data-heredoc skip of the merge check, `READ_ONLY_FLAGS`, `COMPOUND_HEAD_RE`, `READ_ONLY_TOOLS`, `READ_ONLY_GIT_SUBCOMMANDS` and `MERGE_SCRIPT_WORD_RE`.
   - The deny keeps its reason sentence (ADR 3812) and ends with `policy-hook: MERGE_PR_OWNER; compliant form: read merge-pr.mjs with the Read tool; only the main session runs it`. This is the `MERGE_PR_OWNER` entry of `POLICY_HOOK_COMPLIANT_FORMS`.
   - The main session (`role` null) keeps every form.
   - The literal-grammar exemption decisions of the first design are superseded: the tool, flag and env-word sets, the rebinding detection (the `/[A-Za-z_$]\w*\[/` regex and the function, alias and `eval` heads) and the process-substitution rule (decision 6). The data-heredoc exemption of ADR 3786 is superseded for the merge check.
2. Superseded by decision 1. A data heredoc that names the script is denied, like every other form.
3. The tokenizer reads each unquoted, unescaped redirect operator as one operator word. The `redirect()` regex is `/^(?:(?:&>>?|>>?&?)[|!]?|<[>&]?)/`. The output operators are a base of `>`, `>>`, `&>`, `&>>`, `>&` or `>>&` with an optional trailing `|` or `!` (so `>|`, `>!`, `>>!`, `&>!`, `&>>!`, `>&|` and the like). The input operators are `<`, `<>` and `<&`. Fd digits that start the shell word stay in the `op` text (`2>`, `1<>`). The operator word absorbs its target, which is the attached rest of the word (`>f`) or the next shell word (`> f`). Its `value` is the `op` text followed by the target. A `<(` or `>(` word stays a process-substitution word. `<<` and `<<<` are unchanged. A target of only digits or `-` (`>&2`, `2>&1`, `>&-`) names no file. A `<>` operator counts as a write. An escaped `\>` or `\<` is data, not an operator, so a following `|` or `&` is a separator. A backslash-newline between the operator and its target is skipped. Only a `>(` process-substitution word leaves the operand list of a segment. A redirect target and a program operand keep a quoted leading `(`. Only an unquoted leading `(` is stripped, and only a trailing `)` of an enclosing group is stripped from the end. `splitAtRedirects` and `REDIRECT_RE` are deleted, and `writeTargets` and `segmentWriteTargets` read the target through one helper (`redirectWriteTarget`).
4. The tokenizer records on each segment the separator that ends it (`sep`). `shellWriteTargets` joins a relative target to a bare `cd` as before, and marks the joined path `unresolvable` unless every separator from the `cd` segment to the target segment is `&&`. A non-`&&` join keeps its path. A `pushd`, a `popd`, a `(cd` group, `builtin cd` and `command cd` make every later relative target unresolvable. The run-target line still sees the joined path, so `cd tmp; node x.mjs` yields the `tmp/x.mjs` run target and a coordinator stays denied. A bare `cd` reached after `||`, `|` or `|&` marks every later relative target unresolvable ("loose"). While a `cd` is active, any segment with a net negative unquoted paren count (it closes a group, as in `(true; cd tmp) && ...`) makes every later relative target unresolvable. A `)` that closes a `$(...)` inside a word does not count. An `eval`, `source` or `.` head makes every later relative target unresolvable. A `CDPATH` or `cdpath` word anywhere in the command makes a relative `cd` argument that does not start with `./` or `../` unresolvable. A zsh `cd` with two operands (`cd OLD NEW`) or a `+N` or `-N` argument makes every later relative target unresolvable. The `cd` argument is the first non-flag word after the command word, read after any env-assignment or redirect prefix.
5. `(cd a && echo x > c)` now yields an unresolvable `c`. It no longer yields the joined `a/c`. This fails closed, because the tokenizer models no subshell group and the segment that closes the group has a net negative paren count. It replaces the earlier join and the shortcut note that named the leak.
6. Superseded by decision 1. The first design let the literal-grammar rule cover `cat <script> > >(node)` and `cat <script> >(node)`. The plain name check denies both, because both name the script.
7. A function definition (`f() {...}`, `function f {...}`) or a `trap` head makes every later relative write target unresolvable, because a `cd` inside them is not modelled. This over-denies: after a function definition, every later relative write is unresolvable, even when no `cd` appears.
8. The deny for an unresolvable write target names its remedy: rerun with a literal path, meaning an absolute path, or a relative path after a `cd` joined to the write with `&&`.

## Amendments to earlier records

- ADR 3727: the shell-word exemption ends. A subagent command is denied when its text names the script, whatever its command word.
- ADR 3786: the data-heredoc exemption ends for the merge check. A data heredoc or a commit message that names the script is denied.
- ADR 3812: the compliant form text is `read merge-pr.mjs with the Read tool; only the main session runs it`. The deny reason sentence is unchanged.
- ADR 0328: a relative write target joins a `cd` only along an `&&` chain, and the `pushd` ceiling closes, because `pushd` and `popd` make later relative targets unresolvable.

## Consequences

The plain name check closes these bypass classes as one family, because the check reads no grammar:

- An exec flag on a read tool: `rg --pre`, `git grep -O`, `git grep --open-files-in-pager`, `git diff --ext-diff`, `git show --textconv`.
- A path-qualified tool that is not the listed one: `./cat`, `tmp/x/rg`.
- An env-assignment word before a tool: `GIT_PAGER`, `GIT_EXTERNAL_DIFF`, `PAGER`, `PATH`, `RIPGREP_CONFIG_PATH`.
- A script named as an input redirect target: `node < <script>`.
- An exempt-looking read piped into an interpreter: `cat <script> | node`.
- A listed tool name rebound by a function, alias, `eval`, `source`, `.` or a subscripted assignment.
- A group, subshell, process substitution (`cat <script> > >(node)`), compound head, trailing `&` or payload word that carries the script name.
- A script named inside a substitution that feeds a pipe.

The record accepts these over-denies. The recovery is the Read tool for a read, or the Write tool plus `git commit -F <file>` for a text that names the script:

- A shell read of the script (`cat`, `grep`, `rg`, `git diff`, `sed -n` and the like).
- A data heredoc that names the script.
- A commit message or note that names the script, including `git commit -m "$(cat <<'EOF' ... EOF)"`.
- A name inside an env assignment, a redirect target or a bracketed grep pattern.

A lane that edits the merge script cannot stage it with `git add` from Bash, so the operator commits such edits.

The redirect operator words close these classes in the write-target check:

- `<>` writes, which the old re-parser cut apart.
- Two redirect readers that disagree, because one reader remains.
- An escaped `\>` or `\<` is data, so a following `|` or `&` still splits the segment and a write after it is seen.
- A redirect target after a backslash-newline is still read as the target.
- A `<(` word stays in the operand list, so only a `>(` word is skipped as a command.
- A redirect target or operand with a quoted leading `(` keeps it and names its own path (`tee '('/../src/a.mjs`).
- The zsh clobber operators `>!`, `>>!` and `&>!` are redirect operators, so their targets are seen.

The `&&`-chain rule closes these classes:

- A `cd` that may have failed (`cd /nonexistent || true; echo x > a.mjs`), ran in a pipe stage or ran in a subshell no longer fixes the directory of a later target.
- `pushd`, `popd`, `builtin cd` and `command cd` no longer leave the join directory stale.
- A `cd` reached after `||`, `|` or `|&` (`false || cd tmp; echo x > a.mjs`) no longer fixes the directory of a later target.
- A segment that closes a group while a `cd` is active (`(true; cd tmp) && echo x > a.mjs`, `(true && cd /tmp && true) && echo x > src/a.mjs`) no longer fixes the directory of a later target. A `)` that closes a `$(...)` inside a word does not count.
- A `cd` behind an env-assignment or redirect prefix (`FOO=1 cd tmp`) is read as a `cd`, with its argument taken after the prefix, so the prefix is not taken as the directory.
- `eval cd ...`, `source` and `.` can change the directory outside the walk, so later relative targets are unresolvable.
- A `CDPATH` setting anywhere in the command (`CDPATH=packages cd core && echo x > ../../README.md`) can send a relative `cd` elsewhere, so a relative argument without a `./` or `../` prefix is unresolvable.
- A zsh `cd OLD NEW` or `cd +1` no longer fixes the directory of a later target.

The function and trap rule closes this class:

- A `cd` inside a function body or a `trap` handler cannot fix the directory of a later relative write. The record accepts one over-deny: after any function definition, every later relative write target is unresolvable, even without a `cd`. The unresolvable-write deny names its remedy (a literal path: absolute, or relative after a `cd` joined with `&&`).

Every existing deny form stays denied, and the main agent keeps every run form.

## Non-goals

- Who owns the merge script, and the `MERGE_PR_OWNER` deny reason sentence (ADR 3812). Only the compliant form text changes.
- Any exemption from the merge owner check: no read-only tool, flag, git subcommand, pipe or data heredoc exemption.
- A script name assembled at run time: a variable, a command substitution, a glob or a brace expansion. This ceiling stays as PR 3733 records it.
- Every obfuscated or run-time-built name form is out of scope for the hook, for example globs (`merge-p?.mjs`, `merge-*.mjs`), variables, command substitution, encodings and relative paths after `cd`. The check stays the plain name check plus the escape decode (operator decision of 2026-12-09). Issue 3897 (v1.2.0) moves the real boundary into the merge script itself as a runtime guard with no parsing.
- A command that names no script and still runs it through state set outside the command text: an exported variable (`export GIT_EXTERNAL_DIFF=node; git diff -- scripts/github/`), the shell profile, git config and `.gitattributes` drivers (`diff.external`, textconv, `core.pager`), and an rg config file.
- A script written to a file and run later.
- The write-target shortcuts the code already names: `cp`/`mv -t`, `dd of=`, `install`, `ln`, `touch`, and the commands `OPS-EDITOR-TOOL-WRITES` leaves unclassified.
- Five gaps in the write-target `cd` join of `shellWriteTargets`. They are ceilings of the existing "last literal `cd`" model, kept by the operator decision of 2026-12-09 (scope freeze). They are not regressions. The model stays frozen. origin/main's model has all five gaps. The five gaps are:
  - A redirect placed before `cd` in the same segment (`> src/a.mjs cd /tmp`). Bash opens the file before the `cd`, but the join resolves it after.
  - `command` or `builtin` with options before `cd` (`command -p cd /repo`). The join does not read this as a `cd`.
  - A function or trap whose `cd` runs later, after a later absolute `cd` cleared the uncertainty (`f() { cd /repo; }; cd /tmp && f && printf x > src/a.mjs`).
  - Redefining `cd` itself through a function (`cd() { :; }`) or `alias cd=...`. A later absolute `cd` clears the join's uncertainty, so `cd() { :; }; cd /tmp && echo x > README.md` reads as `/tmp/README.md`.
  - A quote-split `CDPATH` name (`export CD""PATH=packages`) and the `cdable_vars` shell option. The raw-text `CDPATH` test does not see either.
- A coordinator `tmp/` script run after `pushd` or `popd` (`popd; node x.mjs`): the target is unresolvable and names no `tmp/` path, so no run target is emitted. This ceiling stays as ADR 0328 records it.
- Subshell grouping in the tokenizer. While a `cd` is active, a segment that closes a group makes a later relative target unresolvable, which fails closed.
- A `cd` inside a `case` arm (`case a in a) cd tmp;; esac; echo x > ../src/a.mjs`) is not seen. The resolved head of that segment is `case`.
- A `cd` join normalizes `..` by text (`path.posix.join`), but the kernel resolves `..` through the real directory. A symlinked `cd` directory can put the target elsewhere.
- A write operator with an empty target (one followed only by a process substitution or a malformed continuation) emits no target and is not failed closed.
- Other zsh-only syntax is not modelled.
- The `<<` and `<<<` operator words, the unresolve owner rule and the recorder classifier.
- Pi enforcement of either check.
