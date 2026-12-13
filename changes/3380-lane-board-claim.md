### Changed

- `loop startup` adds a started lane's item to the board and moves it to In Progress; a board failure writes one stderr line and never blocks the lane (#3380)
- `merge-pr` moves the merged item's card to Done and reports it under `postMerge.board`; `ready-for-review` makes no board call (#3380)
- A blocked item moves to On hold, or to Backlog on a board without that column (#3380)
