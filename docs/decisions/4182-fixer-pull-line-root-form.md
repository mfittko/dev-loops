# 4182. The fixer boundary accepts the root forms of its pull lines

## Status

Accepted, 2026-12-21 ([issue 4182](https://github.com/mfittko/dev-loops/issues/4182)).

Amends [3887](./3887-pull-line-launcher-root.md), [2482](./2482-every-persona-pulls-one-work-order.md) and [0267](./0267-short-dispatch-pointer-and-launcher-fixer-agent-type.md) for the fixer pull rule only: the fixer boundary accepts the plain forms and the root forms anchored on the execution index entry. Every other decision of those records stays in force.

Amended by [4278](./4278-fixer-root-form-delivery-was-a-hard-cut.md): the delivery claim of the last Decision bullet.

## Context

A loop for a pull request in repository B can run from a Claude Code session in repository A. The fixer subagent starts its shell in A. The emitter wrote the fixer's execution index entry under `<B>/tmp`, and the fixer pointer named the plain launcher, so the pull searched only `<A>/tmp` and refused with `dispatch_reference_mismatch`. The Bash hook listed the checkouts of A, so it recorded no binding. The fixer could not recover: ADR 3887 and ADR 2482 recorded that the fixer boundary takes no root form, because "no route needs it". The cross-repository loop is that route.

## Decision

- `decideBashGate` allows a fixer pull that `isRootPullLineWithIndexEntry` accepts: the root form of the context pull or of the bound template pull, with a safe absolute root that holds the execution index entry. Every other modified fixer line is denied with `FIXER_PULL_LINE`, and the deny reason names the root forms.
- The Bash hook takes the named root of a fixer pull from `parseRootContextPullLine` or the template pull, so it lists the checkouts of that repository. `parseFixerPullCommand` accepts both root forms, reads the index entry under the main checkout of that repository only, and the binding marker stays in that checkout. The write guard and `loadFixerGrants` do not change.
- `emit-fixer-work-order.mjs` sends the root form in the pointer and in the first-read template line, for every harness, when the tmp root passes the safe root check of `pointerRoot`. The plain line stays valid and stays the emitter fallback.
- The hook accepts the root form before any emitter on `main` sends it (`GATE-SELF-HOST-EXPAND-CONTRACT`).

Rejected alternatives:

- A hook-only fix that searches the index of every known repository: the pull itself still refuses from the cwd of A.
- A user-level execution registry: new persistent state outside the repository with crash and cleanup rules (ADR 3887).
- Starting the fixer with its cwd in B: Claude Code starts a subagent in the session directory, and the fixer rules forbid a `cd` prefix.

## Consequences

A fixer in a cross-repository loop pulls and binds, and writes in the worktree of B. A fixer that did not pull is still denied. A root that is not the main checkout holding the entry records no binding: a hand-written root form that names a subdirectory or a linked worktree of B can pass the hook check when it holds an index entry, and `parseFixerPullCommand` returns null unless the realpath of the named root equals the main checkout.

A fixer in any session can now bind a fixer unit of any repository on disk by naming that repository's root and the unit's identity. Replacement re-pulls already trust an agent that knows the identity, so this adds no new kind of privilege.
