### Fixed

- A question-severity gate finding never blocks: the judge coerces an act on an all-question cluster to defer, the cap round, the verdict poster and the body-only exit drop the question blocker, and `judge-pass` returns `questions[]` for the hand-back (#3723)
