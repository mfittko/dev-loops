# 4626. `gate resolve-validation` is the one command that validates a tree

## Status

Accepted, 2026-12-27 ([issue 4626](https://github.com/mfittko/dev-loops/issues/4626)).

Supersedes [ADR 0170](./0170-validation-record-node.md).

## Context

ADR 0170 planned a head-pinned validation record with a `local` and a `ci` producer and a gate that only reads it. Only the record module and the `local` producer, `loop validation-record`, were built. No gate reads the file. On 2026-12-27 the operator decided to delete the command because nobody uses the file that it writes.

## Decision

1. The command `loop validation-record`, the core module `loop/validation-record`, its package export and the rule `VALIDATE-LOCAL-RECORD-PRODUCER` are deleted. Nothing replaces the file.
2. `gate resolve-validation` validates a tree. The pure function `selectValidationRun` in that command chooses the run. The checks for tree and toolchain stay inside the command.
3. The amendments that ADR 0170 made to ADR 0105, ADR 0137 and ADR 0163 lapse: the gate command runs validation, and it reuses a passing artifact across lifecycle gates. `gate resolve-validation` is again the only launcher of a local full-repository run (ADR 0105). The clauses of ADR 0192, ADR 0284 and ADR 4466 about `loop validation-record` have no subject any more.

## Consequences

An old call of the deleted command ends with the unknown-command message. The head-pinned record, its cross-head surface map and its `ci` producer are not planned. A later need for them is a new record.
