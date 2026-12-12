### Changed

- Draft and pre-approval gate rounds pack their angles into review units of up to 10 by default, and a round without gate:full no longer needs a small, low-risk diff for it (#3784)
- The `dry` and `yagni` angles move from the pre-approval pool to the draft pool, and neither runs at pre_approval_gate by default (#3784)
- `dry` runs at draft_gate on logic-change, docs-only and comment-only diffs (#3784)
- `yagni` runs at draft_gate only on a static-fallback round, unless you mark it mandatory or set `dynamic.subtractive: false` (#3784)
- `gates.fanout.sizeTiers: []` restores the old grouping, and naming `dry` or `yagni` in your own preApproval angles keeps them there (#3784)
- A `gates.fanout.sizeTiers` list can be empty or combined with `mode: per-angle`, which keeps one unit per angle (#3784)
