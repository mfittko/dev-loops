# 3727. The merge owner deny matches the run position on shell words

## Status

Superseded by [4533](4533-read-refusals-merge-name-check-judge-search-harness-recovery.md) — 2026-12-25 ([issue 4533](https://github.com/mfittko/dev-loops/issues/4533))

Amended by [3812](3812-merge-owner-deny-names-read-tool.md): the denial names the Read tool as its compliant form.

Amended by [3786](3786-merge-owner-deny-reads-sed-and-data-heredocs.md): a data heredoc into `cat`, `tee` or `jq`, or a `cat` heredoc inside a `git commit` text-flag substitution, is not denied for naming the script.

Amended by [3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md): the shell-word exemption ends. A subagent command is denied when its text names the script, whatever its command word, by a plain name check with no parsing.

## Context

ADR 0331 matches the run position of the merge script in the raw command text. Raw text treats a separator inside a quoted pattern, and a newline before the script name, as a command head. It also misses a name that quoting splits, such as `merge-""pr.mjs`.

## Decision

`commandRunsMergeScript` judges the command on the shell words of `tokenizeShellCommand`. A segment that holds a word naming the script runs it, unless its command word is a plain read-only tool: `grep`, `rg`, `cat`, `head`, `tail`, `wc`, `ls`, `diff`, `jq`, or `git` with the subcommand `diff`, `show`, `log` or `grep`. Every other segment that names the script is denied, whatever wrappers, launchers or flags it uses. The check recurses into `$(...)` and payload words. The tokenizer reads `$"..."` as a plain double-quoted word. An unterminated quote, backtick or `$(` fails closed: the deny applies when the quote-stripped command holds `merge-pr`.

An env-assignment word is skipped only when the command word is chosen. The name check covers every word, env assignments included, and matches a name after `/` or `=`, so `NODE_OPTIONS=--import=<script>` and `node --import=<script>` are denied.

## Consequences

A quoted pattern or a newline no longer produces a false deny, and a quote-split name no longer escapes the deny. The rule is exact: a segment that names the script is allowed only when its command word is one of the listed read-only tools, or `git` whose subcommand is `diff`, `show`, `log` or `grep`. The tokenizer skips `-C <dir>`, `--no-pager` and `-P` before the subcommand, so `git -C /w show` is read-only. `git -c k=v` stays denied, because it can run a pager or alias. No wrapper, long value flag, `env -S` payload or duration word needs parsing, because any other command that names the script is denied. The full allowlist is the operator's choice (decisions r5 and r6): the tools `grep`, `rg`, `cat`, `head`, `tail`, `wc`, `ls`, `diff` and `jq`, the git subcommands `diff`, `show`, `log` and `grep`, and the git options `-C <dir>`, `--no-pager` and `-P`. A tool outside the list, such as `sed` or `echo`, is denied when it names the script, including a `sed -n 1,20p` read that continues across a newline or quotes the path. A listed tool can still run code through a flag such as `rg --pre` or `git grep -O`, so the allowlist is not a proof of read-only behaviour.

`git add`, `git status`, `git restore` and `git blame` that name the script are denied too. To stage the script, use `git add -u` or a directory path, which name no script word.

A heredoc body is not walked. A heredoc whose quote-stripped body holds `merge-pr` stays denied, including a read-only `cat` heredoc that only names the script. The tokenizer is extended to walk heredoc bodies when a lane shows the need.
