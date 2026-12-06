### Fixed

- `loop gate-coordination` routes a fresh `draft_gate` round when an ADR tripwire blocks and the recorded `draft_gate` spec digest is stale beyond the ADR 0301 tolerance, instead of leaving no exit (#3843)
