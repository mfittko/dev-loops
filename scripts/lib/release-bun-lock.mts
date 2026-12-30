/** Readers of Bun's text lockfile. Only node: builtins: a release script loads this before any install. */

/** A parsed bun.lock, as far as the callers read it. */
export interface BunLock {
  workspaces?: Record<string, {
    version?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  }>;
  packages?: Record<string, unknown[]>;
}

/** Parse Bun's text lockfile (JSONC with trailing commas) without dependencies. */
export function parseBunLock(raw: unknown): BunLock {
  return JSON.parse(String(raw).replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/gu, (match, close) => close ?? match));
}

/** Names of the root workspace's dependencies, devDependencies and optionalDependencies in a parsed bun.lock. */
export function rootWorkspaceDependencyNames(lock: BunLock | null | undefined) {
  const root = lock?.workspaces?.[""] ?? {};
  return new Set([root.dependencies, root.devDependencies, root.optionalDependencies].flatMap((d) => Object.keys(d ?? {})));
}

/** Whether a lockfile package entry is installable on this host, given its optional `os`/`cpu` gates. */
export function isInstallableOnHost(pkg: { os?: string | string[]; cpu?: string | string[] }) {
  if (pkg.os && !pkg.os.includes(process.platform)) return false;
  if (pkg.cpu && !pkg.cpu.includes(process.arch)) return false;
  return true;
}
