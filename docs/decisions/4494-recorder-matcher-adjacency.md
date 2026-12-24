# 4494. The recorder hook counts `decision record` only directly after its entrypoint

## Status

Accepted, 2026-12-24 ([issue 3300](https://github.com/mfittko/dev-loops/issues/3300), slice `recorder`).

Amends [ADR 0344](./0344-recorder-hook-judges-literal-spellings.md): the words `decision record` must directly follow a launcher or entrypoint word, and the hook again denies a recorder spelling with an attached redirection (`decision record>x`, `record-operator-decision.mjs>x`).

## Context

The hook matched `decision record` anywhere after a launcher word. It denied `dev-loops-run cli/index.mjs issue create --title "ADR: decision record for X"`, which does not run the recorder. The CLI reads the namespace and subcommand as its first two arguments.

## Decision

The hook counts `decision record` only when `decision` is the word directly after a launcher or entrypoint word: `dev-loops`, `dev-loops-run` or `index.mjs`. A path or slug whose last part is one of these words counts too (`mfittko/dev-loops`), also with a trailing `/` or `/.`. The hook skips a `--` word (`npm exec dev-loops -- decision record`). It also skips a redirection, set apart or attached to the entrypoint word, because the shell removes it before the CLI reads its arguments. The `record-operator-decision.mjs` path word is judged as before. The hook also denies `decision record>out` and an attached redirection on the recorder script path (`record-operator-decision.mjs>out`).

Ceiling: the rule judges the two words that directly follow that word, and the path word. `decision record` anywhere else in a segment (a title, a body value, a later argument) is no recorder spelling. The exception is quoted text that puts `decision record` directly after a launcher or entrypoint word (`dev-loops`, `dev-loops-run` or `index.mjs`, or a path or slug that ends in one of them, such as `mfittko/dev-loops`), also inside another command's data: it stays denied, unless the segment is a plain file command, such as `grep` or `git commit -m`, with no nested run (ADR 3355).

## Rejected alternatives

- A full tokenizer. The CLI reads the subcommand at a fixed position, so adjacency covers the plain runnable forms.

## Consequences

- A command that only mentions `decision record` in a title or body passes the hook, except that quoted text that puts `decision record` directly after a launcher or entrypoint word (`dev-loops`, `dev-loops-run` or `index.mjs`, or a path or slug that ends in one of them, such as `mfittko/dev-loops`) stays denied, unless the segment is a plain file command, such as `grep` or `git commit -m`, with no nested run (ADR 3355).
- Any other word or redirection form between the entrypoint word and `decision` is no longer judged, such as a here-document, a here-string, a run-time-built word, a redirection with a quoted target that holds a space, a process substitution, `{fd}>x`, a `<>` or `<&` set apart from its target, `>|`, the zsh `>!` set apart from its target and an npm option after the package name (`npm exec dev-loops --silent decision record`). A run-time-built or globbed entrypoint word is not judged either. These join the ceiling of ADR 0344.
