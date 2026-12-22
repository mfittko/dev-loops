# 3887. The pull line may name the round's checkout as the launcher root

## Status

Accepted — 2026-12-10 ([issue 3887](https://github.com/mfittko/dev-loops/issues/3887))

Amends [0115](./0115-dispatch-pointer-carries-the-execution-identity-alone.md) for the dispatch pointer: the pointer carries the execution identity alone, plus an optional launcher root.

Amends [0267](./0267-short-dispatch-pointer-and-launcher-fixer-agent-type.md) for the hook rule that accepts only the plain pull line: the judge rule and the dispatch pointer rule also accept the root form. The fixer rule stays plain-only.

Amends [0106](./0106-workers-pull-deterministic-work-orders.md) for the judge's pinned pull line and its write boundary: the judge may also run the root form, and may also write its verdict file in the emitter layout under a round root.

Amended by [2482](./2482-every-persona-pulls-one-work-order.md): the judge boundary and the Pi reviewer gate also accept the two root template forms, and the fixer boundary takes no root form.

Amended by [4182](./4182-fixer-pull-line-root-form.md): the fixer boundary also accepts the root forms anchored on the execution index entry.

## Context

A `dev-loop --review` round on a pull request in repository B, started from a session whose working directory is repository A, cannot run any reviewer. `pull-work-order.mjs` searches only the `tmp/` folders of the repository it runs in, and the emitter wrote the execution index under the checkout of repository B. Every pull refuses with `dispatch_reference_mismatch`.

The launcher already treats `--repo-root <checkout>` as a change of the working directory, so a pull run with that option searches the round's repository and writes its receipt there. `pull-work-order.mjs` does not change.

The session hooks load from the main checkout. A hook that accepts only the plain line denies the root form, so the hook must accept it before an emitter sends it (`GATE-SELF-HOST-EXPAND-CONTRACT`).

## Decision

- The root form of the pull line is `dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs <executionIdentity>`. The safe pattern for `<root>` is an absolute path of ASCII letters, digits and the characters `. _ / -` with no `..`. The judge's decision check line applies the same limits to a path.
- One exported function in `packages/core/src/claude/hook-decisions.mjs`, `isRootPullLineWithIndexEntry`, matches the exact line, checks the safe pattern and checks that `<root>/tmp/work-order-executions/<executionIdentity>.json` exists. The safe root pattern and the index entry under that root bind the line; the root that the trust rule of issue 3920 (merged as PR 3921) selects supplies the toolchain, so a judge that PR content steers chooses its own identity but cannot point the launcher at a root without an entry. The known residual is that a main worktree is always trusted, including an operator's own clone of a hostile repository. When the root is the PR worktree, PR content can commit an index entry, so the entry keeps the root to a directory that holds an index entry and does not bind it against PR content. The judge rule of the Claude hook and the Pi read-only role gate both call it. Every other root form is denied with `JUDGE_READ_BOUNDARY`.
- The agent dispatch decision accepts the pointer text with the root form when `<root>` matches the safe pattern. For a judge pointer with a root, the agent guard resolves the identity through the execution index under that root.
- The judge's write boundary also allows a verdict file in the fixed emitter layout `<root>/tmp/gate-judge/<repo slug>/pr-<n>/<gate>-<head sha>/<executionIdentity>/<verdict file>`, when `<root>` matches the safe pattern and the execution index entry of that judge identity exists under `<root>`. One exported core function, `judgeVerdictRoot`, returns `<root>` from a target path: the path seven segments above the file, when the two segments after it are `tmp` and `gate-judge`. One target has one root. The write guard script calls it and ends its symlink walk at `<root>/tmp/gate-judge`; it does not add that root to the `gateJudgeRoots` of `decideJudgeWriteGuard`, because that list bypasses the index entry check and the fixed layout. The rule for the `gateJudgeRoots` of the session's repository, the symlink rule and the path-segment rules do not change. Every other target stays denied with `JUDGE_WRITE_BOUNDARY`.
- The plain pull-line pattern, `parseSanctionedPullLine` and the fixer rule stay plain-only. A root form with a fixer identity is denied with `FIXER_PULL_LINE`. The fixer's grant binding does not change.
- Both forms stay valid after slice `emit-root`. The emitter sends the root form only when the tmp root has the base name `tmp` and the root matches the safe pattern, and sends the plain line in every other case. The plain line is the fallback of the emitter, so it is never removed. This is the answer of this record to the step of `GATE-SELF-HOST-EXPAND-CONTRACT` that drops the old shape: nothing is dropped.

Rejected alternatives:

- A free root for the judge, limited by the safe pattern only: the root could name a directory where no round ran. The trust rule of ADR 3920 decides which toolchain runs. The index entry adds defense in depth: it keeps the root to a directory with a recorded execution.
- `--tmp-root` in the dispatch prompt: the pull receipt still lands under the session's repository.
- An execution registry in a user-level state directory: new persistent state outside the repository with crash and cleanup rules.
- The root form for the fixer: no route needs it, and it would widen the pull line that the fixer's grant binding depends on.

## Consequences

A review round for another repository runs from one session once slice `emit-root` lands. A checkout path outside the safe pattern keeps the plain line and keeps today's failure in a cross-repo session. The hooks carry one more accepted line shape, guarded by the safe root pattern and an index entry under that root, with the residual named in the Decision section.
