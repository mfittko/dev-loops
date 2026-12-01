### Fixed

- Audit correctness fixes (slice s1-fixes): the queue auto-file counter is removed, remedies and help texts name real commands, and contracts, records and links match the shipped behavior (#3479)
- The release runbook lands the version bump through a release PR and tags the squash commit, with no push to `main` (#3479)
- `queue reorder` refuses items from different Status columns with `INVALID_MIXED_STATUS` (renamed from `MIXED_STATUS`) and exit 1 (#3479)
- `queue reorder` now refuses a mixed-Status pair in the flag form (`--item [--after]`) too (#3479)
- `queue reorder` flag-form output now carries `after_ref` and the `before` and `after` column snapshots, the same shape as the subcommand forms (#3479)
