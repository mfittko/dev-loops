### Changed

- Draft and pre-approval gate rounds pack their angles into review units of up to 10 by default, and a round without gate:full no longer needs a small, low-risk diff for it (#3784)
- The `dry` and `yagni` angles move from the pre-approval pool to the draft pool, so they run at draft_gate and no longer at pre_approval_gate (#3784)
- `gates.fanout.sizeTiers: []` restores the old grouping, and naming `dry` or `yagni` in your own preApproval angles keeps them there (#3784)
- A `gates.fanout.sizeTiers` list can be empty or combined with `mode: per-angle`, which keeps one unit per angle (#3784)
