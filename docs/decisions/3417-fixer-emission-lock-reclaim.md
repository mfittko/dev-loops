# 3417. Reclaim a dead emitter's fixer emission lock

## Status

Accepted — 2026-12-04 ([issue 3417](https://github.com/mfittko/dev-loops/issues/3417)).

Amends [ADR 0152](./0152-preserve-original-fixer-emissions.md) for its crashed-emitter consequence.

## Context

ADR 0152 made the fixer emitter take `<plan-dir>/.fixer-emission.lock` exclusively and left an interrupted owner's lock for operator investigation. A harness restart that kills the emitter therefore blocks every later fixer emission on that change until a human deletes the lock. The lock was empty, so the emitter could not tell a dead owner from a live one. The contention error was a raw `EEXIST` with no recovery step. Unattended lanes stopped on it ([issue 3417](https://github.com/mfittko/dev-loops/issues/3417)).

## Decision

The emitter writes a JSON owner record into the lock when it creates it: `pid`, `host`, `startedAt` and `executionIdentity`. All other decisions of ADR 0152 stay in force, including the exclusive lock, the preserved original plan and the owned release in `finally`.

When the lock exists, the emitter reads the record:
- On the same host with a pid that is not alive and a valid record, it reclaims the lock, removes that owner's temporary plan and reports `staleLockReclaimed`.
- On the same host with a live pid, it refuses with `emission_lock_held` and a recovery step.
- On another host, it refuses with `emission_lock_held`, even with the flag. The operator checks `lsof` on that host and deletes the lock there.

The flag `--reclaim-stale-lock` also reclaims an empty or unparseable lock, a lock whose record has an invalid `pid`, `host` or `executionIdentity` (one that does not match `^f\d+-[a-f0-9]{8}$`), and a live-pid lock, only when `lsof -t -- <lock>` lists no process holding it. When `lsof` lists a holder or cannot run, the emitter refuses. A record with an invalid field never names a file to remove, and a dead-pid reclaim without the flag needs a valid record.

## Consequences

A restart that kills an emitter on the same host no longer needs an operator step. A live emitter still blocks a second emitter. Pid reuse can make a dead owner look alive, which refuses and does not reclaim wrongly. A lock from another host and a lock with a holder stay with the operator. On macOS the hostname can change with the network (`name.local`, `name` or a DHCP name), so a dead lock from the same machine can read as another host and refuse even with the flag. The lock remains a guard against current emitters only, as ADR 0152 states.
