# 4267. State the ceiling of the zsh short-loop sleep deny

## Status

Accepted — 2026-12-23 ([issue 4267](https://github.com/mfittko/dev-loops/issues/4267))

Amends [ADR 0244](./0244-any-loop-that-sleeps-is-a-banned-wait.md): it states the ceiling of the deny for zsh short loops. Every other decision of ADR 0244 stays in force.

## Context

The sleep-loop deny of ADR 0244 let zsh short loops through when the body follows a parenthesized word list or an arithmetic header, for example `for x ($l) sleep 1` and `for ((;;)) sleep 1` ([issue 4267](https://github.com/mfittko/dev-loops/issues/4267)). A shell hook cannot parse every route to such a loop.

## Decision

The hook covers the zsh short loop forms whose body follows a parenthesized word list or an arithmetic header, written with plain literal words, where the loop body sleeps. Guidance and later review cover every other route, under `PURPOSE-DETERMINISTIC-FIT` and `PURPOSE-GUIDANCE-FIRST`. Examples are glued substitutions, hidden parentheses, quote-stripping differences, an `eval` behind several words, `coproc` and syntax errors. A bypass outside this ceiling gets no new hook rule.

Rejected: a new hook rule for each further bypass. Each rule adds parser code and false denials.

## Consequences

A bypass outside the ceiling is not a defect of the hook. Review and guidance have to catch it.

The hook reads the text after an unquoted `)` as a command. A command without a loop, such as `echo $(date) while waiting; sleep 5`, can therefore be denied. The recovery is to split it into two calls.
