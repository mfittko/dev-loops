# 3727. The merge owner deny matches the run position on shell words

## Status

Accepted — 2026-11-30 ([issue 3727](https://github.com/mfittko/dev-loops/issues/3727)). Amends [ADR 0331](0331-merge-owner-deny-matches-run-position.md).

## Context

ADR 0331 matches the run position of the merge script in the raw command text. Raw text treats a separator inside a quoted pattern, and a newline before the script name, as a command head. It also misses a name that quoting splits, such as `merge-""pr.mjs`.

## Decision

`commandRunsMergeScript` judges the command on the shell words of `tokenizeShellCommand`. A segment that holds a word naming the script runs it, unless its command word is a plain read-only tool: `grep`, `rg`, `cat`, `head`, `tail`, `wc`, `ls`, `diff`, `jq`, or `git` with the subcommand `diff`, `show`, `log` or `grep`. Every other segment that names the script is denied, whatever wrappers, launchers or flags it uses. The check recurses into `$(...)` and payload words. The tokenizer reads `$"..."` as a plain double-quoted word. An unterminated quote, backtick or `$(` fails closed: the deny applies when the quote-stripped command holds `merge-pr`.

## Consequences

A quoted pattern or a newline no longer produces a false deny, and a quote-split name no longer escapes the deny. The allowlist fails closed: no wrapper, long value flag, `env -S` payload or duration word needs parsing, because any command outside the read-only tools that names the script is denied. A tool outside the list, such as `sed` or `echo`, is denied when it names the script.

A heredoc body is not walked. A heredoc whose quote-stripped body holds `merge-pr` stays denied, including a read-only `cat` heredoc that only names the script. The tokenizer is extended to walk heredoc bodies when a lane shows the need.
