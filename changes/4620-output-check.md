### Fixed

- A malformed `--jq` or `--fields` stops seven state-changing commands with exit 2 before they change anything (#4620)
- `resolve-pr-conflicts` (`--push`, `--no-verify`) and `write-gate-findings-log` (`--full-label`, `--rejudge-same-round`) read `=false` as off (#4620)
