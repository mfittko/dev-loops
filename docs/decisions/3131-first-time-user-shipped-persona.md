# 3131. The shipped persona list ends with a first-time user

## Status

Accepted, 2026-12-24 ([issue 3131](https://github.com/mfittko/dev-loops/issues/3131)).

Amends [4225](./4225-ux-persona-study-and-refinement-personas.md) for decision 3, the shipped persona list.

## Context

The operator decisions of 2026-12-24 in [issue 3131](https://github.com/mfittko/dev-loops/issues/3131) say that new-user testers take part in every audit and that there is one persona list. The usability study and the grill persona study both read `refinement.personas`.

## Decision

1. The shipped `refinement.personas` list gains `first-time-user` as its last entry, after `desktop-user`, `phone-user` and `screen-reader-user`. Its `device` is `phone`. Its `brief` is "A first-time user who has never seen the product and knows only the goal."
2. The catalog extension key `usabilityRules` holds rules only.

Rejected: a second persona list for the usability study, and personas under the catalog extension key. Both give two places that must agree.

## Consequences

A full-track grill study on the shipped list runs 4 agents in place of 3. A repository that sets `refinement.personas` keeps its own list.
