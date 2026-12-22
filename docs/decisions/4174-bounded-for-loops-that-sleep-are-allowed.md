# 4174. A bounded `for` loop that sleeps is allowed

## Status

Accepted, 2026-12-22 ([issue 4174](https://github.com/mfittko/dev-loops/issues/4174)).

Amends [ADR 0244](./0244-any-loop-that-sleeps-is-a-banned-wait.md): its first decision no longer covers a bounded `for` loop. Every other decision of ADR 0244 stays in force.

## Context

ADR 0244 denies every shell loop that sleeps. A loop with a fixed end cannot poll for hours. `loop wait-until` accepts only a `dev-loops-run` probe, so it cannot check that a file is non-empty or that a process still runs. On 2026-12-17 the operator asked to allow bounded loops again.

## Decision

1. `commandIsBoundedSleepLoop` in `packages/core/src/loop/bash-command-classify.mjs` allows a command with exactly one loop, `for <letter> in {<a>..<b>}`, with integers `<a>` and `<b>`. Each `sleep` has one positive integer argument.
2. The number of rounds times the sum of all `sleep` arguments in the command is at most 170 seconds (`GATE-EXEC-BOUNDED-WAIT-CAP`). The 170-second bound covers sleep time only; a body command that blocks is not bounded, as it is not bounded outside a loop.
3. Every command head is in this allowlist: `for`, `break`, `sleep`, `test`, `[`, `grep`, `pgrep`, `jq`, `echo`. The allowlist keeps a GitHub poll denied.
4. The command has no parenthesis, backtick, heredoc, assignment, bare `&` or redirection other than `>/dev/null`, `2>/dev/null` and `2>&1`.
   The predicate also refuses three further forms:
   - `${` or `$[` anywhere in the command text. A parameter expansion can hide a command from the tokenizer, run one or assign a variable. A plain `$i` stays allowed.
   - A backslash-newline. It can make the tokenizer read a shell comment as a quote and hide the lines that follow.
   - A brace endpoint with more than 9 digits. A larger number can lose precision and give a wrong number of rounds.
5. The deny reason and the `policy-hook` compliant form name the bounded form. The operator confirmed both texts on 2026-12-21.

## Guidance first

`PURPOSE-GUIDANCE-FIRST`: an endless loop blocks a lane for hours. An agent recovers from a denial with the named bounded form. Guidance is enough for a loop with a fixed end, and the deny stays for every other loop.

## Rejected alternatives

- Allow substitutions and check their heads recursively. Process substitution, zsh glob qualifiers, function definitions and bash subscript evaluation each run a command that a head walk misses.
- Allow fractional sleeps. A sleep of `0.0001` lets the rounds grow without limit while the product stays under 170.
- Accept `seq`, a literal word list, a C-style loop or a stepped range. Each adds a parse branch, and the brace form covers the case.
- Detect a GitHub poll with a denylist. A `node` script that runs `gh` would pass.

## Consequences

A short local check needs no separate script. For a command that the agent started in the background, the harness exit notice stays the sanctioned wait. Pi does not enforce the rule yet.
