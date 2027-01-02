# 4880. The loop board reads two local display records

## Status

Accepted, 2027-01-01 ([issue 4880](https://github.com/mfittko/dev-loops/issues/4880)).

Amended by [4883](4883-supervised-pi-lanes.md): point 3. The work-order emitter also reads the `pr` of `board-handback.json`.

## Context

`loop board` evaluated the gates of each PR with the toolchain of its own checkout. A PR that changes the gate toolchain then showed `toolchain_head_mismatch`, and each PR cost about 11 GitHub calls. The coordinators already evaluate the gates with the right toolchain and already hand back their questions.

## Decision

1. `loop gate-coordination`, without `--read-only`, records its result in `tmp/gate-coordination/<repo slug>/pr-<n>/result.json` of the main checkout.
2. The hand-back check records each accepted packet as `board-handback.json` beside the `current.json` of its coordinator work order. The name differs from `handback.json`, which a coordinator may use for its own packet. A hand-back of an earlier emission does not replace a later one. `current.json` also names the execution identity of its latest emission.
3. The records are for display. No gate, merge or claim reads them.
4. Each write uses a temporary file and a rename. A failed write removes the old record and changes neither the result nor the exit code of its writer.
5. `loop board` evaluates no gate. It makes two `gh` calls for each refresh and reads all other values from local files.

## Consequences

A PR whose coordinator runs an older toolchain, or runs on another machine, has no record. The board then shows its PR facts only. Of two concurrent evaluations of one PR, the slower one can leave the older gate state until the next evaluation.
