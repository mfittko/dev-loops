### Fixed

- A malformed `--jq` or `--fields` stops seven state-changing commands with exit 2 before they change anything (#4620)
- `--push`, `--no-verify`, `--full-label` and `--rejudge-same-round` read `=false` as off (#4620)
