import { loadDevLoopConfigStrict, resolveHumanMergeOnly } from '@dev-loops/core/config';
import { commandContainsGhPrMerge } from '@dev-loops/core/loop/bash-command-classify';
import type { ExtensionHarnessAdapter } from './harness-types.ts';
import { probeRepoContext } from './post-merge-update.ts';

export async function resolvePiBashGateFacts(
  exec: ExtensionHarnessAdapter['exec'],
  cwd: string,
  command: string,
  role: string | null,
): Promise<{
  command: string;
  role: string | null;
  repoSlug: string | null;
  managedRepoSlug: string | null;
  inManagedContext: boolean;
  humanMergeOnly: boolean;
  enforceCoordinator: false;
  readyGate: null;
}> {
  const base = { command, role, enforceCoordinator: false as const, readyGate: null };
  const checkMergePolicy = commandContainsGhPrMerge(command);
  const repo = await probeRepoContext(exec, cwd, checkMergePolicy).catch(() => null);
  if (!repo?.repoRoot) {
    // An unresolved checkout cannot prove that the managed-repo rules are out of scope.
    return { ...base, repoSlug: null, managedRepoSlug: null, inManagedContext: true, humanMergeOnly: true };
  }
  const { repoRoot, repoSlug, inManagedContext } = repo;
  const humanMergeOnly = inManagedContext && checkMergePolicy && await loadDevLoopConfigStrict({ repoRoot })
    .then(({ config }) => resolveHumanMergeOnly(config))
    .catch(() => true);
  return { ...base, repoSlug, managedRepoSlug: inManagedContext ? repoSlug : null, inManagedContext, humanMergeOnly };
}
