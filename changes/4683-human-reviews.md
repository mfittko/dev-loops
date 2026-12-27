### Fixed

- The outer loop no longer waits for a human reviewer because of Copilot reviews, gate verdicts, thread replies or a Copilot review request (#4683)
- PRs in five Copilot states, such as `round_cap_reached`, no longer stop with `unknown_state` (#4683)
