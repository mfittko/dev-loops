### Fixed

- `gate upsert-verdict` no longer prints the inline-execution warning for a round whose posted review records fanout_fanin (#3573)
- Fan-in and judge-pass ledgers carry overallVerdictBasis "severity" to mark overallVerdict as the pre-judge value (#3573)
