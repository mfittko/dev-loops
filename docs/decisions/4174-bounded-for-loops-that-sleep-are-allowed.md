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
4. The predicate refuses these forms:
   - An incomplete parse.
   - A `$` anywhere in the command text, `$i` included. An expansion can hide a command from the tokenizer, run one or assign a variable.
   - A parenthesis or a backtick.
   - A `{` other than the one of the brace range. zsh reads other brace forms that write a file or assign.
   - A backslash-newline. It can make the tokenizer read a shell comment as a quote and hide the lines that follow.
   - A heredoc, an assignment or a bare `&`.
   - A redirection other than `>/dev/null`, `2>/dev/null` and `2>&1`.
   - A command head outside the allowlist.
   - A `test` or `[` argument `-v` or `-t`. Each evaluates its operand as arithmetic, which can assign.
   - A `*`, `?`, `[`, `^`, `#` or a non-leading `~` in a `test` or `[` argument. A filename glob, zsh extendedglob included, can expand to `-t` or `-v` when such a file exists.
   - A `test` or `[` argument `=~`, `-regex-match` or `-pcre-match`. zsh assigns `MATCH` for a regex match.
   - A `grep` argument that starts with `-` and is not `-` followed by letters and digits. `grep` may be ugrep, whose long options run commands.
   - A character outside tab, newline and printable ASCII, such as a non-ASCII blank.
   - A redirection without a command word, `done` with a redirection included. zsh runs `$NULLCMD` for it.
   - A `break` or `sleep` argument that is not a positive integer. `break` without an argument stays allowed.
   - A brace endpoint with more than 9 digits. A larger number can lose precision and give a wrong number of rounds.
5. The deny reason and the `policy-hook` compliant form name the bounded form. The operator confirmed both texts on 2026-12-21.
6. A loop that sleeps inside a backtick substitution is denied. This closes the gap that ADR 0244 accepted. The operator decided this on 2026-12-22.

## Guidance first

`PURPOSE-GUIDANCE-FIRST`: an endless loop blocks a lane for hours. An agent recovers from a denial with the named bounded form. Guidance is enough for a loop with a fixed end, and the deny stays for every other loop.

## Rejected alternatives

- Allow substitutions and check their heads recursively. Process substitution, zsh glob qualifiers, function definitions and bash subscript evaluation each run a command that a head walk misses.
- Allow fractional sleeps. A sleep of `0.0001` lets the rounds grow without limit while the product stays under 170.
- Accept `seq`, a literal word list, a C-style loop or a stepped range. Each adds a parse branch, and the brace form covers the case.
- Detect a GitHub poll with a denylist. A `node` script that runs `gh` would pass.

## Consequences

A short local check needs no separate script. For a command that the agent started in the background, the harness exit notice stays the sanctioned wait. Pi does not enforce the rule yet.

Residual: a glob in a `grep` argument can expand to a file name that starts with `-` and holds a long option, such as `--filter=...` or `-q-filter=...`. This matters only where `grep` is ugrep without the harness wrapper.
