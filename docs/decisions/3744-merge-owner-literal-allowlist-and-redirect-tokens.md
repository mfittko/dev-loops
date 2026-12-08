# 3744. The merge owner exemption is a literal allowlist, redirects are operator words and a cd joins only along an && chain

## Status

Accepted — 2026-12-07 ([issue 3744](https://github.com/mfittko/dev-loops/issues/3744)). Amends [ADR 3727](3727-merge-owner-deny-matches-shell-words.md) and [ADR 0328](0328-shell-file-writes-denied-for-coordinators-and-workers.md). Cites [ADR 3786](3786-merge-owner-deny-reads-sed-and-data-heredocs.md) for the heredoc rule.

## Context

Two Claude Bash hook checks let known forms through after PR 3858.

The merge owner read-only exemption (`commandRunsMergeScript`, ADR 3727) passed a segment that names `scripts/github/merge-pr.mjs` when its command word was a listed read-only tool. The check took the basename of the command word, skipped env-assignment words and ignored flags. So `rg --pre node . <script>`, `git grep -Onode x -- <script>`, `./cat <script>` and `GIT_EXTERNAL_DIFF=node git diff --no-index <script> /dev/null` passed and could run the script.

The shell write-target parser (`shellWriteTargets`, `OPS-EDITOR-TOOL-WRITES`, ADR 0328) kept a second redirect reader, `splitAtRedirects`. It cut `<>` before its `>`, so `echo x <> <tracked file>` yielded no write target. It also joined a relative target to the last literal `cd` whatever the separator, so `cd /nonexistent || true; echo x > a.mjs` was classified as `/nonexistent/a.mjs` while the shell writes `a.mjs` in the repository.

A denylist of exec flags and env names failed review three rounds in a row on PR 3815. Each exec-capable flag or config hook that a tool adds later is a new bypass. An allowlist fails closed on every name it does not list.

## Decision

1. The exemption is a literal-grammar exemption. It replaces the per-construct rules of the earlier rounds (non-literal word, `(` head, pipe stage, compound pipe, process-substitution target), which are deleted. This is the operator's scope decision of 2026-12-07. A segment that names the script, through a word, an env value or the `target` of a redirect operator word, is exempt only when the whole command is literal grammar and the segment is a read-only command. Every other such segment is denied.
   - A read-only command is a listed tool with no path, no env-assignment word, only literal words and only allowlisted flags.
   - The command word is a bare listed tool name with no `/`: `grep`, `rg`, `cat`, `head`, `tail`, `wc`, `ls`, `diff`, `jq`, or `git` with the subcommand `diff`, `show`, `log` or `grep`. Before the git subcommand only `-C <dir>`, `--no-pager` and `-P` pass.
   - Every later word that starts with `-` is `--` or is in the flag set of the tool: `-n` for `grep`, `rg` and `git grep`, `-l` for `wc`, `-<digits>` for `head` and `tail`, and `--author` (also `--author=<value>`) for `git log`. A bare `--author` takes the next word as its value. The flag scan stops at `--`.
   - Every word is literal. A word is non-literal when it holds a substitution, `$`, a backtick, `{`, a glob character (`*`, `?`, `[`), a leading `~` or an `(` outside quotes. Single-quoted text is literal.
   - Literal grammar means all of these hold for the whole command:
     - no backticks and no `$(...)`;
     - no unquoted `(`, `)`, `{` or `}`, which covers groups, subshells, function definitions, process substitution, arithmetic and brace expansion;
     - no compound or keyword head (`COMPOUND_HEAD_RE`: `if`, `for`, `while`, `case`, `function`, `time`, `!`, `[[` and the like);
     - no trailing `&`;
     - no payload word.
   - The operator confirmed three readings of this rule:
     1. A list of literal-grammar simple commands joined by `;`, `&&`, `||` or a newline is allowed.
     2. A pipe may feed only a read-only stage, from any segment. `cat <script> | node` is denied.
     3. A segment that names the script only in an env assignment or a redirect target, with no command word (`X=<script>`, `<<script>`), is denied. This is an accepted over-deny, pinned by test rows.
   - A segment inside `$(...)`, backticks or a payload word that names the script is never exempt, because its output can feed any command.
   - Rebinding is checked once on the top-level command text, and also inside every substitution. The check matches an unquoted `(` followed by optional blanks and `)` (`cat()`, `cat(){`, `cat ( )`), a resolved head of `function`, `alias`, `unalias`, `unfunction`, `hash`, `enable`, `eval`, `source` or `.`, and any bracketed word, with one unanchored fail-closed regex, tested on each word's quote-stripped value: `/[A-Za-z_$]\w*\[/`. The regex matches any identifier or parameter that is directly followed by `[` at any position in a word. This covers the subscripted assignment (`BASH_CMDS[cat]=`, `functions[cat]=`, `aliases[cat]=`, `galiases[cat]=`, zsh `commands[cat]=`) and every other way to name a subscripted target: `printf -v BASH_CMDS[cat]`, `declare -n r=BASH_CMDS[cat]`, `read -a NAME[...]`, the attached-option forms `printf -vNAME[k]` and `read -raNAME[k]`, and the parameter form `printf -v "$n[k]"`. These forms can rebind a listed tool name to an interpreter. When one matches, the whole command fails closed: it is denied when its quote-stripped text holds `merge-pr`. This over-denies a command that names the script and also holds `()`, `$()`, a heredoc body with `()`, or an `eval`, `source` or `.` segment. The record accepts that cost.
   - The tool list and the git subcommand list stay the operator's choice (ADR 3727).
2. A data heredoc that names the script stays exempt under ADR 3786. This record does not change that rule.
3. The tokenizer reads each unquoted, unescaped redirect operator as one operator word. The `redirect()` regex is `/^(?:(?:&>>?|>>?&?)[|!]?|<[>&]?)/`. The output operators are a base of `>`, `>>`, `&>`, `&>>`, `>&` or `>>&` with an optional trailing `|` or `!` (so `>|`, `>!`, `>>!`, `&>!`, `&>>!`, `>&|` and the like). The input operators are `<`, `<>` and `<&`. Fd digits that start the shell word stay in the `op` text (`2>`, `1<>`). The operator word absorbs its target, which is the attached rest of the word (`>f`) or the next shell word (`> f`). Its `value` is the `op` text followed by the target. A `<(` or `>(` word stays a process-substitution word. `<<` and `<<<` are unchanged. A target of only digits or `-` (`>&2`, `2>&1`, `>&-`) names no file. A `<>` operator counts as a write. An escaped `\>` or `\<` is data, not an operator, so a following `|` or `&` is a separator. A backslash-newline between the operator and its target is skipped. Only a `>(` process-substitution word leaves the operand list of a segment. A redirect target and a program operand keep a quoted leading `(`. Only an unquoted leading `(` is stripped, and only a trailing `)` of an enclosing group is stripped from the end. `splitAtRedirects` and `REDIRECT_RE` are deleted, and `writeTargets` and `segmentWriteTargets` read the target through one helper (`redirectWriteTarget`).
4. The tokenizer records on each segment the separator that ends it (`sep`). `shellWriteTargets` joins a relative target to a bare `cd` as before, and marks the joined path `unresolvable` unless every separator from the `cd` segment to the target segment is `&&`. A non-`&&` join keeps its path. A `pushd`, a `popd`, a `(cd` group, `builtin cd` and `command cd` make every later relative target unresolvable. The run-target line still sees the joined path, so `cd tmp; node x.mjs` yields the `tmp/x.mjs` run target and a coordinator stays denied. A bare `cd` reached after `||`, `|` or `|&` marks every later relative target unresolvable ("loose"). While a `cd` is active, any segment with a net negative unquoted paren count (it closes a group, as in `(true; cd tmp) && ...`) makes every later relative target unresolvable. A `)` that closes a `$(...)` inside a word does not count. An `eval`, `source` or `.` head makes every later relative target unresolvable. A `CDPATH` or `cdpath` word anywhere in the command makes a relative `cd` argument that does not start with `./` or `../` unresolvable. A zsh `cd` with two operands (`cd OLD NEW`) or a `+N` or `-N` argument makes every later relative target unresolvable. The `cd` argument is the first non-flag word after the command word, read after any env-assignment or redirect prefix.
5. `(cd a && echo x > c)` now yields an unresolvable `c`. It no longer yields the joined `a/c`. This fails closed, because the tokenizer models no subshell group and the segment that closes the group has a net negative paren count. It replaces the earlier join and the shortcut note that named the leak.
6. The literal-grammar rule covers `cat <script> > >(node)` and `cat <script> >(node)`: an unquoted paren anywhere in the command voids every exemption.
7. A function definition (`f() {...}`, `function f {...}`) or a `trap` head makes every later relative write target unresolvable, because a `cd` inside them is not modelled. This over-denies: after a function definition, every later relative write is unresolvable, even when no `cd` appears.
8. The deny for an unresolvable write target names its remedy: rerun with a literal path, meaning an absolute path, or a relative path after a `cd` joined to the write with `&&`.

## Consequences

The literal-grammar exemption closes these bypass classes as a family:

- An exec flag on a listed tool: `rg --pre`, `git grep -O`, `git grep --open-files-in-pager`, `git diff --ext-diff`, `git show --textconv`. A flag outside the set voids the exemption, also one that cannot run anything (`cat -A <script>`).
- A path-qualified tool that is not the listed one: `./cat`, `tmp/x/rg`.
- An env-assignment word before a listed tool: `GIT_PAGER`, `GIT_EXTERNAL_DIFF`, `PAGER`, `PATH`, `RIPGREP_CONFIG_PATH`.
- A script named only as an input redirect target: `node < <script>`.
- A non-literal word that builds the script name or flag at run time inside an otherwise listed command (a substitution, `$`, a glob, a brace, a leading `~` or an unquoted `(`).
- An exempt read piped into an interpreter: `cat <script> | node`, and any pipe stage that is not a read-only command.
- A listed tool name rebound by a function definition (`cat(){`, `cat ( )`), `alias`, `unalias`, `unfunction`, `hash`, `enable`, `eval`, `source`, `.`, or any word that holds an identifier or parameter directly followed by `[`, also one nested in a substitution, backticks or a payload word.
- Any group, subshell, brace group, function definition, process substitution (`cat ''<(node <script>)`, `cat <script> | head <(node)`), arithmetic or brace expansion, because an unquoted paren or brace voids the exemption.
- A compound or keyword head (`if`, `for`, `while`, `case`, `time`, `!`, `[[`), a trailing `&`, and a payload word.
- A script named inside a substitution that feeds a pipe.

The record accepts these over-denies:

- A segment that names the script only in an env assignment or a redirect target, with no command word (`X=<script>`, `<<script>`).
- A command that names the script and also holds `()`, `$()`, an `eval`, `source` or `.` segment, a word with an identifier or parameter directly followed by `[` (a subscripted name), or a heredoc body with `()`.
- A command that names the script and holds a bracketed word, such as `grep -n 'a[0-9]' <script>`, is denied. A test row pins it.
- A read of the script inside any group, brace or compound command, even when every inner command is read-only.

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

The process-substitution redirect rule closes these classes:

- `cat <script> > >(node)` and `cat <script> >(node)`: an unquoted paren anywhere in the command voids the exemption, under the literal-grammar rule.

The function and trap rule closes this class:

- A `cd` inside a function body or a `trap` handler cannot fix the directory of a later relative write. The record accepts one over-deny: after any function definition, every later relative write target is unresolvable, even without a `cd`. The unresolvable-write deny now names its remedy (a literal path: absolute, or relative after a `cd` joined with `&&`).

Every existing deny form stays denied, and the main agent keeps every run form.

## Non-goals

- Who owns the merge script, the `MERGE_PR_OWNER` deny text and its compliant form (ADR 3812).
- The read-only tool list and the git subcommand list.
- A script name assembled at run time: a variable, a command substitution, a glob or a brace expansion.
- State set outside the judged segment: a variable exported by an earlier segment (`export GIT_EXTERNAL_DIFF=node; git diff ...`), the shell profile, git config and `.gitattributes` drivers (`diff.external`, textconv, `core.pager`), and an rg config file named by an exported `RIPGREP_CONFIG_PATH`.
- A script written to a file and run later.
- A function body or alias that is defined in an earlier command and inspected with `declare -f` or `typeset -f`. A rebinding made outside the judged command text stays a ceiling.
- `git commit -F - <<'EOF'` and a multi-segment command whose heredoc body names the script stay denied, because `dataHeredocs` accepts neither. The compliant forms are a single-segment `git commit -m "$(cat <<'EOF' ... EOF)"` and `git commit -F <file>`.
- The write-target shortcuts the code already names: `cp`/`mv -t`, `dd of=`, `install`, `ln`, `touch`, and the commands `OPS-EDITOR-TOOL-WRITES` leaves unclassified.
- A coordinator `tmp/` script run after `pushd` or `popd` (`popd; node x.mjs`): the target is unresolvable and names no `tmp/` path, so no run target is emitted. This ceiling stays as ADR 0328 records it.
- Subshell grouping in the tokenizer. While a `cd` is active, a segment that closes a group makes a later relative target unresolvable, which fails closed.
- Other zsh-only syntax is not modelled.
- The `<<` and `<<<` operator words, the unresolve owner rule and the recorder classifier.
- A `cd` inside a `case` arm (`case a in a) cd tmp;; esac; echo x > ../src/a.mjs`) is not seen. The resolved head of that segment is `case`.
- A `cd` join normalizes `..` by text (`path.posix.join`), but the kernel resolves `..` through the real directory. A symlinked `cd` directory can put the target elsewhere.
- A write operator with an empty target (one followed only by a process substitution or a malformed continuation) emits no target and is not failed closed.
- Pi enforcement of either check.
