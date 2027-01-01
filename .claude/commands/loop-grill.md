---
description: "Run a structured Socratic Q&A grill session against an issue, pull request or plan file before the dev loop starts."
argument-hint: "<issue-number> | <pr-url-or-number> | <path/to/plan.md> [--auto] [--challenge]"
---
<!-- GENERATED from commands/loop-grill.command.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->

Invoke the `loop-grill` skill with `$ARGUMENTS`. Parse the argument list before acting:

1. **Argument parsing (fail-closed):**
   - If `$ARGUMENTS` is empty, print `Error: missing argument — provide an issue number, a pull request number or URL, or a path to a plan file.` and stop without mutating anything.
   - Split `$ARGUMENTS` into tokens. The first token is the target (`<issue-number>`, `<pr-url-or-number>` or `<path/to/plan.md>`). Remaining tokens may include `--auto` and `--challenge`. Any other flag produces `Error: unrecognized flag '<flag>' — only --auto and --challenge are supported.` and stops. An agent passes `--challenge` only when the operator asked for it.
   - If the first token looks like an integer, treat it as a tracker-first issue number. Verify the issue exists via `dev-loops-run scripts/github/view-issue.mjs --repo <owner/repo> --issue <n> --json number,url` (exit non-zero = not found); if not found, print `Error: issue #<n> not found.` and stop. When the returned `url` ends in `/pull/<n>`, the number is a pull request: pass it to the skill as a pull request, the same as the URL form.
   - A pull request URL as first token is not a plan file path: pass it to the skill, which names the reason when challenge mode cannot run.
   - Otherwise, if the first token is a path, resolve it relative to the repo root (or as absolute). If the file does not exist, print `Error: plan file not found: <path>` and stop.

2. **Route to the `loop-grill` skill**, passing the resolved target and the `--auto` and `--challenge` flags (each if present). The skill owns all grilling logic: gap detection, interactive Q&A or auto-answer, challenge mode (`GRILL-SECOND-REFINER`, which also decides where `--challenge` cannot run), write-back, and verdict emission.

> **Note:** Interactive mode uses `AskUserQuestion` for bounded-choice gaps and plain text turns for open-ended gaps. `AskUserQuestion` is a Claude Code–native construct; use `--auto` as the portable fallback when running outside Claude Code.

> **Tracker-first write-back is a split, not one edit.** Both `--auto` and interactive runs write back in two deterministic steps: `dev-loops-run cli/index.mjs issue edit --repo <owner/repo> --issue <n> --body-file <tmp-body-path>` with the FULLY rewritten, locked description (no `Refinement notes`/rationale section, no unresolved "suggested … or …" option the grill already decided, no bare non-issue `#<number>`), then `dev-loops-run scripts/github/comment-issue.mjs --repo <owner/repo> --issue <n> --body-file <tmp-rationale-path>` with the rationale as a separate `🔬 Grill / refinement results` comment. The grill's verdict step verifies the write-back contract and fails closed — reporting the violation instead of a verdict — if the description still carries a rationale section, an unresolved option, or a bare non-issue `#<number>`, or if no results comment was posted. This split does not apply to an RFC issue (`ADR-RFC-LIFECYCLE`).
