### Changed

- `queue run` has no effect: it reads no board or queue file, writes no file and prints a constant no-op result. Its options and exit codes stay (#4619)
- `queue run` output loses the field `queue` and the empty-queue, empty-Next-Up and board-query-error results; its stderr progress and warning lines are gone (#4619)
- `queue run` `no-orchestrator` `message` is now "queue run has no effect: no orchestrator is wired in. It reads no board and writes no file." (#4619)
- `queue run` no longer exits 1 for a malformed queue file, because it reads no file (#4619)
- `queue run --help` says that the command has no effect and lists exit 1 as a wrong option (#4619)
- The package exports `loop/queue-driver`, `loop/queue-membership` and `loop/queue-state` are removed (#4619)
- `loop/queue-parallel` no longer exports `computeOverlapGroups` or `computeParallelSchedule` (#4619)
- `loop/queue-board-ordering` keeps only `EMPTY_NEXT_UP_MESSAGE`; `resolveNextUpOrder` and the `REASON_*` exports are removed (#4619)
- `loop/gate-fanin` no longer exports `planDispatchRetry`; the three repeat delays are stated in the fan-out contract (#4619)
- `loop/queue-board-sync` no longer exports `boardColumnForLoopState` or `DEFAULT_STATE_LOGICAL_MAP` (#4619)
- `loadStateColumnMap` no longer returns `stateColumnMap`; the config key `queue.stateColumnMap` stays accepted (#4619)
