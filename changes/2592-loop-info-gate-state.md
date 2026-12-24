### Changed

- `loop info --pr` shows the head, both gate verdicts, the gate boundary and the gate next action, and drops the Copilot loop `Next:` text (#2592)
- `loop gate-coordination --read-only` posts no PR comment, writes no gate artifact and releases no runner claim, and `loop info --pr` reads the gate state this way (#2592)
