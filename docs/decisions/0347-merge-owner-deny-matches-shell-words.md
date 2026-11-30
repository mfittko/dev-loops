# 0347. The merge owner deny matches the run position on shell words

## Status

Accepted — 2026-11-30 ([issue 3727](https://github.com/mfittko/dev-loops/issues/3727)). Amends [ADR 0331](0331-merge-owner-deny-matches-run-position.md).

## Context

ADR 0331 matches the run position of the merge script in the raw command text. Raw text treats a separator inside a quoted pattern, and a newline before the script name, as a command head. It also misses a name that quoting splits, such as `merge-""pr.mjs`.

## Decision

`commandRunsMergeScript` judges the command on the shell words of `tokenizeShellCommand`. A segment runs the script when its command word names it, or when a `node`, `bun` or `dev-loops-run` command word is followed by a word that names it. The check recurses into `$(...)` and payload words. The tokenizer reads `$"..."` as a plain double-quoted word. An unterminated quote, backtick or `$(` fails closed: the deny applies when the quote-stripped command holds `merge-pr`.

## Consequences

A quoted pattern or a newline no longer produces a false deny, and a quote-split name no longer escapes the deny.

A heredoc body is not walked. A heredoc whose quote-stripped body holds `merge-pr` stays denied, including a read-only `cat` heredoc that only names the script. The tokenizer is extended to walk heredoc bodies when a lane shows the need.
