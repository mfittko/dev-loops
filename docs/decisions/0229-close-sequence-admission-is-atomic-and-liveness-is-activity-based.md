# 0229. Close-sequence admission is atomic and the fixer liveness rule is activity-based

## Status

Superseded by [0337](0337-gate-fix-pass-pushes-in-the-full-phase-no-delta-review.md) — 2026-11-29 ([issue 2937](https://github.com/mfittko/dev-loops/issues/2937))

Accepted — 2026-11-02 ([issue 2999](https://github.com/mfittko/dev-loops/issues/2999)). Slice D3 of issue 2937 deleted the sequence close and its admission lock.

Amends [0219](0219-sanctioned-close-of-an-abandoned-gate-fix-sequence.md) in three places: the command spelling (decision 8), the grace period, which is the runner TTL `resolveStaleRunnerMaxAgeMs` (decision 7), and the liveness rule, which is activity-based (decision 6). Accepted records remain unchanged.

## Context

`close-gate-sequence` checks the pull receipt, writes the closure record and removes the marker. `pullWorkOrder` checks the closure record and writes the receipt. Each side checks and then writes, so a pull can land after a closure record exists and a close can land after a pull. A re-emit can also replace the marker between the close check and the marker removal. The 30 minute pulled-and-running rule measured pull age, so a fixer that was still working past 30 minutes read as abandoned. The grace was a literal that ADR 0219 called the runner-lock TTL, which an operator can override.

## Decision

1. `withSequenceLock` in `packages/core/src/loop/fix-push-authority.mjs` takes a `mkdir` lock per baseline head at `gate-delta/<head>.sequence-lock`, in sorted order, and releases in reverse order. A lock older than 60 seconds is stolen. A lock held past a 10 second wait fails with `SEQUENCE_LOCK_BUSY`. This is a ponytail ceiling: one directory lock per head, stale-steal by age. The lock dir holds an owner token, release removes the lock only while the token matches, and a stale lock is stolen under a separate `.steal` mkdir lock: the stealer re-checks the lock age under it, reads the owner token, renames the lock to a unique name and deletes the renamed directory only when its mtime is still older than 60 seconds and its token is the stale token (a missing owner file equals only a missing owner file and still needs the stale mtime). Otherwise it renames the directory back and never deletes it. The `.steal` lock carries its own owner token, is released only while that token matches, and a stale `.steal` directory is reclaimed by the same rename-and-verify step. Every retry passes the deadline check and sleeps 25 ms. Remaining ceilings: a holder that stalls past 60 seconds while a live contender exists can still overlap a stealer; a fresh holder that acquires between the stealer's token read and its rename loses the path until the rename-back, and if a contender took the path in that window the two overlap (the stolen lock stays on disk); a stealer that dies holding the `.steal` lock blocks stealing for at most 60 seconds, after which the next contender removes that directory by age and retries.
2. The close runs its final recheck, the record write and the marker removal under the lock. The marker removal compares the marker identity and mtime again under the lock and leaves a replaced marker in place. A busy lock refuses `sequence_live` with the remedy to rerun.
3. The fixer emission writes the marker and renames the plan under the same lock, so a replacement cannot interleave with a close. The no-commit close in `check-pre-push-delta.mjs` rechecks and clears the marker under it too. A busy lock refuses the emission as `sequence_lock_busy`, retryable by re-running the emit.
4. `pullWorkOrder` calls an optional `adapter.admit(unit, writeReceipt)`. The fixer adapter takes the lock on the closure heads, rechecks the closure record, refuses `stale_dispatch` when it exists, and otherwise writes the receipt. A receipt never lands after a closure record, and a close never lands after a receipt. A busy lock refuses `sequence_lock_busy`, retryable.
5. The closure key stays the baseline head plus the execution. A new execution emitted on the same head after a close stays pullable.
6. A pulled fixer reads as running unless it handed back or its last activity is older than the grace. Last activity is the later of `pulledAt` and the mtime of the fixer branch reflog (`<git common dir>/logs/refs/heads/<branch>`). A fixer that never commits shows only its pull (named residual). A local write to the fixer branch by the closing coordinator (rebase, reset, fast-forward) also refreshes the reflog and counts as fixer activity, so a dead fixer reads as running for at most one more grace period (named residual). `FIXER_NEVER_PULLED` stays on the marker mtime, the only activity of an unpulled dispatch. The runner claim `updatedAt` is not used, because the closing coordinator heartbeats it.
7. The grace is the runner-lock TTL itself (`resolveStaleRunnerMaxAgeMs`, including the `DEVLOOPS_STALE_RUNNER_MAX_AGE_MS` override), floored at the 30 minute default (`STALE_RUNNER_DEFAULT_MAX_AGE_MS`). The override can only lengthen the grace, so a caller cannot close a live sequence early. The literal is removed.
8. The recovery command has one runnable spelling: `dev-loops-run cli/index.mjs gate close-sequence --head <baseline sha> --repo <owner/name> --pr <number>`. Both pre-push refusal texts name it.
9. Residual: a fork that shares objects with the repository can satisfy the legacy-marker baseline check.

## Consequences

A concurrent close and pull end with exactly one winner. A busy lock costs a rerun. A long-running fixer that keeps committing to its branch is not closed; one that never commits is closed after the grace from its pull. A crashed holder blocks the lock for at most the stale age.
