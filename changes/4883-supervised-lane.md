### Changed

- A lane that Claude Code hands to Pi is supervised: its coordinator order holds a routine-boundary cap (3, then 1), and only Claude Code creates the next order (`supervised_lane` elsewhere) (#4883)
- A Pi session with a handed lane sends every question to the orchestrator and asks the operator nothing (#4883)
