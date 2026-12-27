# 4616. The judge rejects a low request that names only a missing test

## Status

Accepted, 2026-12-27 ([issue 4616](https://github.com/mfittko/dev-loops/issues/4616)).

## Context

Each gate round adds tests, and almost no round removes one. The checklist lines and prompts asked for a test for each new branch. `VALIDATE-COVERAGE-ADMISSION` and the `low` cap for coverage gaps already stood beside them and had no effect.

The operator was asked whether the stricter judge rule ships as the default. The answer of 2026-12-27 is "Yes, shipped default (Recommended)". The judge may reject a requested test that proves no new behavior. Tests for new behavior, defects and security stay required.

## Decision

1. The judge applies the `low` cap first. It then rejects a finding, from any angle, whose only claim is a missing test and whose severity is below `medium`.
2. Two exceptions keep such a finding: an AC or DoD row names the test, or the gap hides a check that would let bad input pass.
3. A test that passes for the wrong reason stays actionable. A repeated test is a finding of the same weight as a missing one.
4. A changed behavior is proved in an existing case or table first.
5. `VALIDATE-COVERAGE-THRESHOLD` drops the 90 percent target. Its test-first clause and its ID stay.

## Consequences

The shipped default changes for consumers, so the change belongs to v2.0.0.

### Measurement

Numbers of 2026-12-27, at `f3957db7a`:

| Number | Last week (2026-12-21 to 2026-12-27) | Since 2026-10-01 |
|---|---|---|
| Added test lines for each added production line | 25,007 / 7,842 = 3.19 | not measured |
| Accepted findings whose only claim is a missing test, all angles | 43 of 1,280 (3.4 percent) | 666 of 11,852 (5.6 percent) |

Line counts are the insertions of `git diff --shortstat <head a week earlier> <head>`. Test paths are `test` and `packages/*/test`. Production paths are `scripts cli lib extension packages/*/src packages/*/bin skills/*/scripts`, without `*.test.mjs`.

The finding count reads the local gate ledgers under `tmp/gate-findings/`. It takes each finding with `judgeDisposition: act` once per PR and fingerprint. It counts a finding as a missing-test claim when its lowercase `summary` matches the pattern below. The count is a keyword match, so compare it only with counts of the same pattern.

```
no .{0,30}\b(test|case)s? (covers?|reach(es)?|pins?|asserts?|exercises?|proves?|checks?|protects?)\b|\bhas no (direct |unit )?(test|coverage)\b|\buntested\b|\b(is|are) (not|never) (tested|covered|exercised)\b|\bno (direct |unit )?test (for|of)\b|missing (a )?test
```

The next counts are on 2027-01-04, 2027-01-10 and 2027-01-24. Each covers the time since the previous count.

### Next step

If the two numbers do not fall until 2027-01-10, `consolidate-fanin` gets a rule: a finding of any angle whose only claim is a missing test enters the judge as `low`, unless it names an AC row or a check that fails open. That step is code and gets its own issue.
