### Fixed

- A PR with a clean gate verdict at its head and only open defer, reject, evidence-only or pr_body gate threads now has an exit: gate coordination names the same-head clean `gate upsert-verdict` repost, and the poster accepts the `pre_approval_gate` repost as a close-only step (#3868)
