# 0344. The recorder hook judges literal spellings only

## Status

Accepted — 2026-11-30 ([issue 3483](https://github.com/mfittko/dev-loops/issues/3483)).

Amends [ADR 0295](./0295-operator-decision-recorder.md): the Claude Bash hook no longer denies a shell-built or globbed word that could expand to the recorder. Record 0295 stays unedited.

Amended by [3355](./3355-recorder-hook-nested-run-names-git-subcommands.md): the nested-run check narrows to whole-word flags and named git subcommands, and the hook names its accepted residuals.

Amended by [4494](./4494-recorder-matcher-adjacency.md): `decision record` counts only directly after a launcher or entrypoint word, and the hook again denies a recorder spelling with an attached redirection (`decision record>x`, `record-operator-decision.mjs>x`).

## Context

ADR 0295 makes the Claude Bash hook fail closed on the recorder. The hook also guessed whether a word built by the shell or a glob (`decision$IFS record`, `record-operator-*.mjs`) could expand to the recorder. That guess caused 173 of the 179 recorded denials in issue 3450, and the false denials in issues 3487, 3508 and 3520 came from it too. Each patch added another special case.

The guess cannot close the gap. ADR 0295 already names a wrapper file, a shell function, `xargs` and a word built at run time as outside the hook.

No gate reads the record-only kinds `accept`, `exempt` and `defer`. Only `scripts/github/record-operator-decision.mjs` imports `packages/core/src/github/operator-decision-record.mjs`. `approve merge` needs the HMAC record of [ADR 0315](./0315-ask-dialog-merge-approval-record.md).

## Decision

The hook judges literal spellings only: a word ending in `record-operator-decision.mjs`, or the words `decision record` after a launcher word. A shell-built or globbed word joins the ceiling that ADR 0295 names. The hook still denies the recorder from a subagent, keeps the `fileCommand` allow-list and the nested-run check, and the `permissions.ask` pair is unchanged.

A future gate reader of a decision record MUST authenticate the record before it reads it.

## Consequences

- A read-only command that quotes launcher words, such as `grep -n "dev-loops-run\|cli/index.mjs" <file>`, passes the hook for every actor.
- An agent can forge a decision record through a shell-built word. The forgery is harmless today, because no gate reads the record-only kinds.
- The first gate that reads a decision record must add authentication, such as the HMAC of ADR 0315, in the same change.
- The hook also stops judging a segment whose recorder words are split by a redirect token or by a `\r` or quoted `;` segment split (`decision 2>&1 record`, `record>x`, `>x\r decision record`), because the whitespace word split and `shellSegments` do not see them. This joins the same ceiling, and issue 3355 owns any later hardening.
- The hook and its mirror shrink by about 100 lines, and the unreadable-word tests go with them.
