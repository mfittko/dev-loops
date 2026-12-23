import fs from 'node:fs';
import path from 'node:path';
import { loadDevLoopConfigStrict, resolveHumanMergeOnly } from '@dev-loops/core/config';
import { commandContainsGhPrMerge, DEVLOOPS_CONFIG_VARIANTS } from '@dev-loops/core/loop/bash-command-classify';
import type { ExtensionHarnessAdapter } from './harness-types.ts';
import { probeRepoContext } from './post-merge-update.ts';

// The Pi tool_call process reads policy in-process, not in the timed Git child.
const MAX_POLICY_FILE_BYTES = 1024 * 1024;
const POLICY_PATHS = ['package.json', ...['.devloops', '.pi/dev-loop/defaults']
  .flatMap(base => DEVLOOPS_CONFIG_VARIANTS.map(ext => `${base}${ext}`))];

function inspectPolicyFile(repoRoot: string, file: string) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const realFile = fs.realpathSync.native(file);
  const relative = path.relative(repoRoot, realFile);
  const outsideCheckout = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (outsideCheckout && file !== path.join(repoRoot, 'package.json')) {
    throw new Error('Merge-policy input is outside the checkout');
  }
  const stat = fs.statSync(realFile);
  if (!stat.isFile()) throw new Error('Unsafe merge-policy input');
  // An external regular manifest only supplies optional version diagnostics. Never access or open it.
  if (outsideCheckout) return null;
  if (stat.size > MAX_POLICY_FILE_BYTES) throw new Error('Unsafe merge-policy input');
  fs.accessSync(realFile, fs.constants.R_OK);
  return { realFile, stat };
}

function readPolicyFile(repoRoot: string, file: string): string | null {
  const input = inspectPolicyFile(repoRoot, file);
  if (!input) return null;
  // Recheck the opened file, not just its pathname. Non-blocking open protects
  // against a FIFO replacing a file between the metadata check and open.
  const fd = fs.openSync(input.realFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_POLICY_FILE_BYTES || stat.dev !== input.stat.dev || stat.ino !== input.stat.ino
      || fs.realpathSync.native(file) !== input.realFile) throw new Error('Merge-policy input changed before read');
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length !== stat.size) throw new Error('Merge-policy input changed during read');
    return bytes.toString('utf8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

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
  // Unresolved checkout or policy inputs cannot prove the managed-repo rules are out of scope.
  const unresolved = { ...base, repoSlug: null, managedRepoSlug: null, inManagedContext: true, humanMergeOnly: true };
  let humanMergeOnly = false;
  const readMergePolicy = async ({ repoRoot, inManagedContext }: { repoRoot: string; inManagedContext: boolean }) => {
    if (!inManagedContext) return;
    // A preferred variant must not hide an unsafe candidate from the inspection.
    for (const relativePath of POLICY_PATHS) inspectPolicyFile(repoRoot, path.join(repoRoot, relativePath));
    let unsafeRead = false;
    humanMergeOnly = await loadDevLoopConfigStrict({ repoRoot, readCheckoutFile(file: string) {
      try {
        return readPolicyFile(repoRoot, file);
      } catch (error) {
        unsafeRead = true;
        throw error;
      }
    } }).then(({ config }) => resolveHumanMergeOnly(config)).catch(() => true);
    // The loader may fall back after an unreadable bare file; an unsafe read never grants an exemption.
    if (unsafeRead) throw new Error('Merge-policy input could not be verified');
  };
  const repo = await probeRepoContext(exec, cwd, true, commandContainsGhPrMerge(command) ? readMergePolicy : undefined).catch(() => null);
  if (!repo?.repoRoot) return unresolved;
  const { repoSlug, inManagedContext } = repo;
  return { ...base, repoSlug, managedRepoSlug: inManagedContext ? repoSlug : null, inManagedContext, humanMergeOnly };
}
