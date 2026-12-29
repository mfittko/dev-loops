/**
 * The core modules vendored into `.claude/hooks/` for the self-contained hook bundle.
 * `rewrites` rewrites cross-module import specifiers to the sibling vendored copies; node:
 * builtins are left untouched.
 */
export const HOOK_BUNDLE: { source: string; target: string; rewrites: [string, string][] }[] = [
  { source: "packages/core/src/loop/bash-command-classify.mjs", target: ".claude/hooks/_bash-command-classify.mjs", rewrites: [] },
  // The harness-neutral Bash-gate deny rules, vendored so the Claude PreToolUse hook reaches them
  // without `@dev-loops/core` (unresolvable from the plugin cache).
  {
    source: "packages/core/src/loop/bash-gate-decisions.mjs",
    target: ".claude/hooks/_bash-gate-decisions.mjs",
    rewrites: [["\"./bash-command-classify.mjs\"", "\"./_bash-command-classify.mjs\""], ["\"./work-order-digest.mjs\"", "\"./_work-order-digest.mjs\""]],
  },
  { source: "packages/core/src/loop/run-context.mjs", target: ".claude/hooks/_run-context.mjs", rewrites: [["\"./harness-detect.mjs\"", "\"./_harness-detect.mjs\""]] },
  { source: "packages/core/src/loop/harness-detect.mjs", target: ".claude/hooks/_harness-detect.mjs", rewrites: [] },
  {
    source: "packages/core/src/claude/hook-decisions.mjs",
    target: ".claude/hooks/_hook-decisions.mjs",
    rewrites: [
      ['"../loop/bash-command-classify.mjs"', '"./_bash-command-classify.mjs"'],
      ['"../loop/run-context.mjs"', '"./_run-context.mjs"'],
      ['"../loop/bash-gate-decisions.mjs"', '"./_bash-gate-decisions.mjs"'],
      ['"../loop/worktree-guard.mjs"', '"./_worktree-guard.mjs"'],
      ['"../loop/work-order-digest.mjs"', '"./_work-order-digest.mjs"'],
    ],
  },
  { source: "packages/core/src/loop/worktree-guard.mjs", target: ".claude/hooks/_worktree-guard.mjs", rewrites: [] },
  // Fixer grant loader binds each plan to its workOrderDigest (ADR 0106).
  { source: "packages/core/src/loop/work-order-digest.mjs", target: ".claude/hooks/_work-order-digest.mjs", rewrites: [] },
  // One retirement predicate for the pull and the fixer hooks (ADR 0107).
  { source: "packages/core/src/loop/gate-round-retirement.mjs", target: ".claude/hooks/_gate-round-retirement.mjs", rewrites: [] },
  // Ask-dialog merge approval record and its path guard (ADR 0315).
  {
    source: "packages/core/src/github/ask-merge-approval.mjs",
    target: ".claude/hooks/_ask-merge-approval.mjs",
    rewrites: [
      ['"./ask-question-texts.mjs"', '"./_ask-question-texts.mjs"'],
      ['"./merge-owner-grant.mjs"', '"./_merge-owner-grant.mjs"'],
    ],
  },
  { source: "packages/core/src/github/ask-question-texts.mjs", target: ".claude/hooks/_ask-question-texts.mjs", rewrites: [] },
  {
    source: "packages/core/src/github/merge-owner-grant.mjs",
    target: ".claude/hooks/_merge-owner-grant.mjs",
    rewrites: [
      ['"../loop/bash-command-classify.mjs"', '"./_bash-command-classify.mjs"'],
      ['"./ask-merge-approval.mjs"', '"./_ask-merge-approval.mjs"'],
    ],
  },
];

/** Generated hook-mirror paths; the size budget counts their `packages/core` sources instead. */
export const HOOK_BUNDLE_TARGETS = Object.freeze(HOOK_BUNDLE.map(({ target }) => target));
