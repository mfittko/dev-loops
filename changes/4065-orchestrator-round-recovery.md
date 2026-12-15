### Changed

- `retire-gate-round.mjs --round-id` refuses a stale retirement with `round_mismatch` and treats a repeat as a no-op; a crashed gate round resumes through `--pending` and fan-in (#3884)
