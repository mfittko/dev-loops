### Fixed

- `loop gate-coordination` routes a fresh `draft_gate` round when an ADR tripwire blocks and the recorded `draft_gate` spec digest is stale beyond the ADR 0301 tolerance (#3843)
- A same-head context rebuild retires a posted `draft_gate` round whose recorded spec digest is stale (#3843)
