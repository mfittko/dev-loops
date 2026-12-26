# 4225. The grill runs a UX persona study from a configurable `refinement.personas` list

## Status

Accepted, 2026-12-20 ([issue 4225](https://github.com/mfittko/dev-loops/issues/4225)).

Amended by [3131](./3131-first-time-user-shipped-persona.md): decision 3, the shipped persona list holds a fourth entry.

## Context

A UI issue meets its first persona review after the PR exists. The `loop-review-ui` run then finds a usability problem as a fix round on built code, and the fix can change what the user sees. The grill refines the issue before any code exists, so it is the cheaper place to find the same problems.

Slice s1 of [issue 4225](https://github.com/mfittko/dev-loops/issues/4225) adds the study as guidance in `loop-grill` and adds the persona list as config. The study engine of [issue 3131](https://github.com/mfittko/dev-loops/issues/3131) and the design loop of [issue 3229](https://github.com/mfittko/dev-loops/issues/3229) are larger and stay out of this slice.

## Decision

1. Guidance first. The rule `GRILL-UX-PERSONA-STUDY` in `skills/loop-grill/SKILL.md` Step 2 owns the study. It states the trigger (a forecast `files=` path or a scope path contains a `uiReview.flows[].pathPatterns` substring), the scale (one fresh `review` agent per persona; a light-track issue runs one persona), the inputs (persona brief, code, issue screenshots, and under `--auto` a `loop visual-grill-capture` run), the disposition (fold in, owner question with 2 or 3 options, or results comment only) and the record. The registry entry in `skills/docs/required-rules.json` has `enforcement: agent`. No script judges whether the study ran.
2. One optional config key, `refinement.personas`. Each entry has `id`, `device` and `brief`. `device` is `desktop` or `phone`. The list holds at most 10 entries, and an `id` is unique.
3. The shipped default in `extension-defaults.yaml` holds three personas: `desktop-user`, `phone-user` and `screen-reader-user`. The `screen-reader-user` brief says screen reader or keyboard only.
4. A repository layer that sets the key replaces the whole list. An empty list loads and skips the study, and the results comment names that reason.
5. An invalid entry fails the config load with the key path. The recovery is to fix or remove the named entry.

## Rejected alternatives

- The study engine of issue 3131. It is a separate, larger system, and the grill needs only a fan-out of fresh review agents.
- Persona count keys. The list length is the count, and a light-track issue runs one entry.
- An `assistiveTech` field. The `brief` text carries the screen-reader case, and a field adds a second place that must agree with it.
- A free viewport string. Two device values cover the two layouts that change a design, and a free value needs a validator and a capture mapping.
- A `refinement.uxLoop` switch. An empty `refinement.personas` list already skips the study.
- A detector. The trigger reads config paths that the grill already reads, and the state machine stays unchanged.
- A persona angle in the role registry. The study runs in the refinement phase with the `review` role, and a registry entry would put it into the gate fan-out.

## Consequences

A repository that sets `refinement.personas` carries its own full list and does not inherit later changes to the shipped default. A skipped study is visible only in the results comment, because no code checks it. The rule can be hardened later with a detector if an agent skips it in practice.

Revert: `git revert` of the PR. The trigger is a persona study that adds fix rounds or owner questions without finding real design problems.
