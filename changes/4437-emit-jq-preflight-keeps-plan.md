### Fixed

- `emit-fanout-dispatch.mjs --jq` syntax check now runs before the keyed emit plan is removed, so a re-run with an invalid or empty `--jq` value no longer breaks a live gate round (#4437)
