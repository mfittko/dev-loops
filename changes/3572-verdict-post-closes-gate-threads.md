### Fixed

- A clean `draft_gate` or `pre_approval_gate` post with `--findings-ledger` closes the gate threads the round shows fixed, rejected or deferred in the same call and returns the result as `gateClose` (`closeError` when the close fails), so the coordinator runs `close-gate-findings.mjs` only after a `findings_present` round (#3572)
