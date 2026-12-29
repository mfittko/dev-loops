### Changed

- A merge that loses a race against another merge is rejected as a conflict in `@dev-loops/gh-wire`, so it can be tried again (#4628)
- `stage-reviewer-draft` posts its pending review through gh-wire and no longer starts `gh` for it (#4628)
