// The texts of the worktree-isolation refusals, one row per `detail` of classifyWorktreeIsolation.
// `loop startup` and `loop pre-flight` print their own wording of the same refusal.

/** The values a text prints: the main checkout, the ensure-worktree command and the worktree it creates. */
export interface WorktreeRefusalFacts { mainPath?: string | null; ensure: string; worktreePath?: string }

const PREFLIGHT_TAIL = "  (creates+provisions tmp/worktrees/dev-loops/<kind>-<n> from origin/main)\nThen re-run from the worktree directory.";

export const WORKTREE_REFUSALS: Record<"main_checkout" | "outside_not_isolated" | "fake_worktree" | "core_escapes", { startup: (facts: WorktreeRefusalFacts) => string; preFlight: (facts: WorktreeRefusalFacts) => string }> = {
  main_checkout: {
    startup: ({ mainPath, ensure, worktreePath }) => `Local implementation requires worktree isolation. Current directory is the main git checkout (${mainPath}). Run \`${ensure}\` to create+provision the worktree at ${worktreePath}, then re-run from there.`,
    preFlight: ({ mainPath, ensure }) => `Current directory appears to be the main git checkout (${mainPath}).\nLocal implementation requires worktree isolation. Create a worktree:\n  ${ensure}\n${PREFLIGHT_TAIL}`,
  },
  outside_not_isolated: {
    startup: ({ ensure, worktreePath }) => `Local implementation requires worktree isolation. Current directory is outside tmp/worktrees/ and its node_modules/@dev-loops/core does not resolve to its own packages/core. Run \`${ensure}\` to create+provision a worktree at ${worktreePath}, then re-run from there.`,
    preFlight: ({ ensure }) => `Local implementation requires worktree isolation, but this checkout is outside tmp/worktrees/ and its node_modules/@dev-loops/core does not resolve to its own packages/core. Create a worktree:\n  ${ensure}\n${PREFLIGHT_TAIL}`,
  },
  fake_worktree: {
    startup: ({ ensure }) => `Local implementation requires worktree isolation. Current directory is under tmp/worktrees/ but is not listed as a git worktree by \`git worktree list\`. Create a proper worktree with \`${ensure}\` and re-run.`,
    preFlight: ({ ensure }) => `Current directory is under tmp/worktrees/ but is not a real git worktree.\nCreate a worktree with:\n  ${ensure}\n${PREFLIGHT_TAIL}`,
  },
  core_escapes: {
    startup: ({ ensure }) => `Local implementation requires worktree isolation. node_modules/@dev-loops/core in this worktree resolves OUTSIDE its own packages/core (WORKTREE-DEPS-ISOLATED / WORKTREE-CREATE-PROVISION), so it would test the main checkout's core instead of this branch's. Re-provision the worktree with \`${ensure}\` and re-run from there.`,
    preFlight: ({ ensure }) => `Worktree isolation violation: node_modules/@dev-loops/core resolves OUTSIDE this worktree's own packages/core (WORKTREE-DEPS-ISOLATED / WORKTREE-CREATE-PROVISION). A worktree must resolve its own packages/core, not the main checkout's. Re-provision the worktree with:\n  ${ensure}\nThen re-run from the worktree directory.`,
  },
};

/** The refusals when `git worktree list` fails. */
export const WORKTREE_LIST_FAILED = {
  startup: "Local implementation requires worktree isolation but git worktree list failed. Verify the repository and re-run from a worktree under tmp/worktrees/.",
  preFlight: "Could not run `git worktree list`. Verify the repository is a valid git working directory.",
};
