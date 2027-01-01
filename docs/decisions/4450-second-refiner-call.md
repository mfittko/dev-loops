# 4450. The auto grill asks a second refiner once

## Status

Accepted — 2026-12-24 ([issue 4450](https://github.com/mfittko/dev-loops/issues/4450)). Amends [ADR 4177](./4177-second-model-review-wrapper.md) and [ADR 3796](./3796-label-allowlist.md).

Amended by [4508](./4508-challenge-mode.md): challenge mode adds start conditions, the interactive mode and one repeat of a failed call.

## Context

An open technical question of an `--auto` grill goes to the operator. ADR 4177 authorizes one model process, for a PR review only.

## Decision

`scripts/loop/ask-second-refiner.mjs` is a second bounded `process_owned` model call:

- It runs `pi -p` on a Claude Code lane only, with the model of the role `refiner` on `pi`.
- It shares the launch of the review wrapper: no tools, no repository access, an empty directory, the version floor, the time limit, the output limit and the process group kill.
- It runs only with `refinement.secondModel: pi` in `.devloops`. The key is off by default.
- Its answer is untrusted text. The grill checks each claim against its own sources (`GRILL-SECOND-REFINER`).

The label `refine:discuss` joins the default `workflow.labelAllowlist`. It is a marker: it starts no call and gives no consent.

Rejected: a mode of the PR review script, which is bound to a PR, a head commit and JSON findings. The label as consent, because the grill sets the label itself.

## Consequences

The grill can send issue text and quoted committed content to the model provider of `pi`. To stop this, remove the key. A global Pi `SYSTEM.md` still loads into the `pi` process.
