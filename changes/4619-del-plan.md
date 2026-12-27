### Changed

- The option `--cache-telemetry` of `gate consolidate-fanin` is removed (#4619)
- `@dev-loops/core` no longer exports `./loop/cache-telemetry-evidence` or the fingerprint and capability helpers of `./loop/review-dispatch-plan` (#4619)
- The gate request plan no longer records `planHash`, `capabilities`, or the fingerprint, cache boundary and TTL fields of its groups (#4619)
