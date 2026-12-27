# 4616. The judge rejects a low request that names only a missing test

## Status

Accepted, 2026-12-27 ([issue 4616](https://github.com/mfittko/dev-loops/issues/4616)).

## Context

Each gate round adds tests, and almost no round removes one. The checklist lines and prompts asked for a test for each new branch. `VALIDATE-COVERAGE-ADMISSION` and the `low` cap for coverage gaps already stood beside them and had no effect.

The operator was asked whether the stricter judge rule ships as the default. The answer of 2026-12-27 is "Yes, shipped default (Recommended)". The judge may reject a requested test that proves no new behavior. Tests for new behavior, defects and security stay required. The author of a change owes these tests under `VALIDATE-COVERAGE-THRESHOLD` and checklist line C1, and the judge still rejects a request for one below `medium` outside the two exceptions of decision 2.

## Decision

1. The judge applies the `low` cap first. It then rejects a finding, from any angle, whose only claim is a missing test and whose severity is below `medium`.
2. Two exceptions keep such a finding: an AC or DoD row names the test, or the gap hides a check that would let bad input pass.
3. A test that passes for the wrong reason stays actionable. A repeated test is a finding of the same weight as a missing one.
4. A changed behavior is proved in an existing case or table first.
5. `VALIDATE-COVERAGE-THRESHOLD` drops the 90 percent target. Its test-first clause and its ID stay.

## Consequences

The shipped default changes for consumers, so the change belongs to v2.0.0.

### Measurement

Numbers of 2026-12-27, at `f3957db7a`. The base commit is `8ff7111e8` for the last week and `9121b979e` for the time since 2026-10-01. The `integration/v2` values cover only the work of that branch, which starts on 2026-12-24.

| Number | Last week (2026-12-21 to 2026-12-27) | Since 2026-10-01 |
|---|---|---|
| Added test lines for each added production line | 28,343 / 11,498 = 2.47 | 150,393 / 53,665 = 2.80 |
| The same, `integration/v2` only | 4,930 / 2,055 = 2.40 | 4,930 / 2,055 = 2.40 |
| Accepted findings whose only claim is a missing test, all angles | 43 of 1,280 (3.4 percent) | 666 of 11,851 (5.6 percent) |
| The same, `integration/v2` only | 5 of 155 (3.2 percent) | 5 of 155 (3.2 percent) |

Line counts are the insertions of `git diff --shortstat <base commit> f3957db7a`. The `integration/v2` line count uses the base commit `c134febac`, the last `main` commit merged into the branch. Test paths are `test` and `:(glob)packages/*/test/**`. Production paths are `scripts cli lib extension :(glob)packages/*/src/** :(glob)packages/*/bin/** :(glob)skills/*/scripts/**`, with `:(exclude)*.test.mjs`.

The finding count reads the local gate ledgers under `tmp/gate-findings/`. It takes each finding with `judgeDisposition: act` once per PR and fingerprint, or once per PR and summary when the finding has no fingerprint. The `integration/v2` count takes the PRs with that base branch. A finding is a missing-test claim when its lowercase `summary` matches the pattern below. The keyword match undercounts these claims, so compare a count only with counts of the same pattern.

```
no .{0,30}\b(test|case)s? (covers?|reach(es)?|pins?|asserts?|exercises?|proves?|checks?|protects?)\b|\bhas no (direct |unit )?(test|coverage)\b|\buntested\b|\b(is|are) (not|never) (tested|covered|exercised)\b|\bno (direct |unit )?test (for|of)\b|missing (a )?test
```

The next counts are on 2027-01-04, 2027-01-10 and 2027-01-24. Each reports both sets of values. The finding counts cover the time since the previous count. The `integration/v2` line count is cumulative from the last `main` commit merged into the branch. The changed texts exist only on `integration/v2`, so the change can move only the `integration/v2` values. Compare the ratio and the percentage, never the raw counts.

### Next step

If the two `integration/v2` values do not fall until 2027-01-10, `consolidate-fanin` gets a rule: a finding of any angle whose only claim is a missing test enters the judge as `low`, unless it names an AC row or a check that fails open. That step is code and gets its own issue. Most counted findings are already `low` (41 of 43 in the last week), so that issue also considers rejection in `consolidate-fanin`.
