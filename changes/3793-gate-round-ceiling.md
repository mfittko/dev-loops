### Changed

- Gate rounds N+1 and N+2 are scoped rounds that go to the fixer with no operator question; a round past N+2 is refused; a focus file that decides each open act fingerprint allows one more scoped round once, and after it the operator raises `maxReviewRounds` or retires the PR route (#3793)
- Past the cap round only a `high` from `threat-model` or a security angle stops for the operator; every other high goes to the fixer (#3793)
- An operator accepts growth once per PR by raising the forecast line of the linked issue; the growth brake stops again only above twice that value (#3793)
- The cap fix budget, `cap_fix_over_budget` and the once-per-set clear are deleted; `gates.capFixMaxLines` still loads and has no effect (#3793)
