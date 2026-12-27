// Scrub the inherited repository, index and object store variables before a git call that targets a checkout: an inherited
// pointer to a DIFFERENT repo overrides `cwd` outright, so `git rev-parse` /
// `git worktree list` would resolve that repo instead of the checkout under
// operation — mis-anchoring the ledger for the writer AND letting the merge-time
// reader (resolveLedgerCheckouts) enumerate the wrong repo and report missing
// provenance. An inherited index of another worktree makes merge/add/commit use that index,
// and an inherited object store receives the new objects that the refs of this checkout then name.
export function gitEnvNoDirOverrides(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined, GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined };
}
