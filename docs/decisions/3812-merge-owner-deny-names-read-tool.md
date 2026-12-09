# 3812. The merge owner deny names the Read tool

## Status

Accepted — 2026-12-04 ([issue 3812](https://github.com/mfittko/dev-loops/issues/3812)). Amends [3727](3727-merge-owner-deny-matches-shell-words.md) for the denial text.

Amended by [3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md): the compliant form text is `read merge-pr.mjs with the Read tool; only the main session runs it`.

## Context

Issue 3812 records a draft_gate deadlock. A reviewer unit on PR 3809 died four times on a denied read-only `sed -n` of the merge script. The deny ended with a `stop` marker and had no compliant form, so the reviewer could not recover.

## Decision

`MERGE_PR_OWNER` moves from the stop reasons to the policy-hook compliant forms. Its denial ends with `policy-hook: MERGE_PR_OWNER; compliant form: read scripts/github/merge-pr.mjs with the Read tool; to merge, hand back the merge-ready evidence to the orchestrator`.

`commandRunsMergeScript` is unchanged. `sed` stays out of the read-only tool list, so every `sed` form that names the script is denied.

An earlier draft of this decision allowed the exact form `sed -n <N|N,M>p <file>`. The operator dropped that allowance on 2026-12-04. No operand allowlist can close every form the shell expands to `-i` at run time (a glob alternation such as `(x|-i)`, a late `A=$(...)` assignment), so the Read tool is the one read path.

This is an operator decision of 2026-12-04.

## Consequences

A subagent that is denied reads the compliant form, reads the script with the Read tool and continues. No allowed `sed` form can write a file, because none is allowed.
