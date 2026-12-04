# 3775. The merge owner deny allows a sed line print and names the Read tool

## Status

Accepted — 2026-12-04 ([issue 3775](https://github.com/mfittko/dev-loops/issues/3775)). Amends [3727](3727-merge-owner-deny-matches-shell-words.md) for the sed denial and the stop class.

## Context

A draft_gate reviewer unit on PR 3809 died four times on a denied read-only `sed -n` of the merge script. The deny ended with a `stop` marker and had no compliant form, so the reviewer could not recover.

## Decision

`commandRunsMergeScript` treats `sed` as read-only only in the exact form `sed -n <N|N,M>p <file>...`: the words from the command word are `sed`, `-n`, a print script that matches `^\d+(,\d+)?p$`, and one or more operands, none starting with `-`. `sed` stays out of the read-only tool list.

`MERGE_PR_OWNER` moves from the stop reasons to the policy-hook compliant forms. Its denial ends with `policy-hook: MERGE_PR_OWNER; compliant form: ...`, which names the Read tool, the read-only tools and the hand-back of merge-ready evidence to the orchestrator.

This is an operator decision of 2026-12-04.

## Consequences

Every other `sed` form that names the script stays denied: `-i`, `--in-place`, `-e`, a script with `w` or `e`, and a form without `-n`. A heredoc body stays unwalked, as in 3727. A subagent that is denied reads the compliant form and continues.
