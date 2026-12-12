### Changed

- The orchestrator hands each operator commit round over as one prepared script that stops at the first failure, never pushes and refuses to stage an unexpected changed-file list (#3955)
- The release priority rule now ranks extra-dispatch defects as P1, re-runs and files CI flakes, caps a milestone at 50 issues and requires exactly one prio label per issue (#3955)
