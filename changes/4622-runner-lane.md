### Changed

- The lane commands for board, monitor, outer loop, envelope build, worktree cleanup and checkpoint run on one runner; an unknown option gives one `Unknown argument` text (#4622)
- `checkpoint-contract` refuses an empty value (exit 1); it and `outer-loop` refuse a wrong `--jq`/`--fields` (exit 2) before the checkpoint write (#4622)
- A wrong argument exits 1 or 2 before the trust settings load (#4622)
