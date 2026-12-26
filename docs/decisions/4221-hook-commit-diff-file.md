# 4221. The hook commit Yes description names a diff file in place of the diff text

## Status

Superseded by [4086](./4086-one-hook-diff-approval-per-pr.md), 2026-12-25 ([operator decision](https://github.com/mfittko/dev-loops/issues/4086#issuecomment-8061067420))

Amends [4092](./4092-hook-commit-proposal-in-yes-description-and-commit-flag.md) for the content of the `Yes` description only. Amends the read-only proposal command of [4002](./4002-ask-dialog-hook-commit.md): `loop hook-commit-proposal --lane` now writes the one diff file. Every other decision of ADR 4092 and ADR 4002 stays in force.

## Context

The orchestrator retypes the `Yes` description into the AskUserQuestion call, because it cannot pass the payload through a file. On 2026-12-19 and 2026-12-20, three of five hook commit asks came back `stale_proposal` with no change to the branch, parent or diff. Each time one copied diff line differed. The descriptions were 2 KB to 19 KB long.

## Decision

The `Yes` description is `Commit this hook diff`, a blank line, then the repository, lane, branch, parent, digest, one `- <path>` line per path, and the absolute path of a diff file. It holds no diff text. The path is `<real main checkout>/tmp/hook-commit-proposals/<lane>-<64-hex digest>.diff`, built from `fs.realpathSync` of the main checkout, so the hook recomputes the same path.

`loop hook-commit-proposal --lane` now writes that one file, the raw diff bytes that the digest covers, under the gitignored `tmp/hook-commit-proposals/`, and prints `diffFile`. `computeProposal` writes nothing. The orchestrator tells the operator to open the diff file before answering.

On a `Yes` the hook keeps every check of ADR 4092 and also requires that the sha256 of the diff file bytes equals the answered digest. A missing or different file refuses as `stale_proposal` with the existing recovery, which runs the proposal again and rewrites the file. The `--commit <digest>` route does not read the file.

## Rejected alternatives

- Compare only the digest and ignore the description. The orchestrator could then show the operator a diff that differs from the committed one.
- Fill in the description through a PreToolUse `updatedInput`. It needs a new hook path and harness support, and a long description stays hard to read.
- Keep the diff inline below a size threshold. Two description forms double the tests, and a 2 KB description already failed once.
- Delete old diff files. `tmp/` is ignored scratch space, and no description names an old file after its proposal changes.

## Consequences

The operator reads the diff in a file, and the dialog description stays short enough to retype exactly. Recovery after a rebuild at the same head writes identical bytes to the same path. The digest check binds the file bytes at answer time only, so the file can change while the dialog is open.
