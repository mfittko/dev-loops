### Changed

- Removed unwired role budget and child launch bounds, the dead status reconcile path and `retrospective_gate_pending`; retired the repo phase flow (ADR 0340); fixed stale docs (#3476)
- Untracked `.pi/dev-loop-queue.json`: copy a non-empty copy aside before pulling, and do not check out pre-change refs while it holds a live queue (#3476)
