// A module of its own: `pr create` imports these and makes no trust-filtered read.
// The ready flip is the fail-closed point for these two checks (ADR 4129); `pr create` only warns.
export const COMMENT_DISCIPLINE_RECOVERY = "run `dev-loops-run --repo-root <checkout> scripts/loop/emit-worker-work-order.mjs --role developer --harness <claude|pi|codex> --repo <owner/name> --pr <n> --instruction-file <path>` with a correction that names the flagged lines, dispatch its pointer, then rerun the ready flip";
export const PR_BODY_SPEC_RECOVERY = "run `dev-loops-run --repo-root <checkout> cli/index.mjs pr edit --repo <owner/name> --pr <n> --body-file <file>` so the body carries the sections named in the error (skeleton: skills/dev-loop/templates/pr-body.md), then rerun the ready flip";
