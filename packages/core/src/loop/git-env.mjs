// Scrub GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR/GIT_INDEX_FILE before a git call that targets a checkout: an inherited
// pointer to a DIFFERENT repo overrides `cwd` outright, so `git rev-parse` /
// `git worktree list` would resolve that repo instead of the checkout under
// operation — mis-anchoring the ledger for the writer AND letting the merge-time
// reader (resolveLedgerCheckouts) enumerate the wrong repo and report missing
// provenance. An inherited index of another worktree makes merge/add/commit use that index.
export function gitEnvNoDirOverrides(env = process.env) {
  return { ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined, GIT_INDEX_FILE: undefined };
}
