### Changed

- The `refine` commands run on the shared command runner: a wrong `--jq` or `--fields` stops the command with exit code 2 before any write (#4622)
- The `refine` commands refuse an unknown option with one text that names the recovery, and refuse `--help=<value>` (#4622)
- `scaffold-spike-file` keeps its own parser and does not refuse `--help=<value>` (#4622)
