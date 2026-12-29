#!/usr/bin/env node
/**
 * Release-time guard: fail closed when the published `dev-loops` package's
 * `@dev-loops/core` dependency OR the committed `bun.lock` version
 * fields are out of lockstep with the version being released — comparing the
 * full version token (major.minor.patch + prerelease), not just major.minor.
 *
 * Two checks:
 * 1. The `@dev-loops/core` dependency range in the root manifest must resolve
 *    to the same full version (including prerelease token) as the release. A
 *    major.minor-only comparison would let two different prereleases of the
 *    same major.minor pass (`1.0 == 1.0`), so the comparison uses the full token.
 * 2. `bun.lock` must be in full lockstep: the `packages/core` workspace entry
 *    version and the root `@dev-loops/core` dependency spec must both resolve
 *    to the same full version as the release — a lockfile pinned to a stale
 *    version must not pass every other green gate unnoticed.
 *
 * Runs in release.yml BEFORE the GitHub Release is created, so a mismatched
 * manifest or stale lockfile never becomes a release (and never fires
 * npm-publish). release.yml has no `npm ci`, so this script imports only
 * `node:` builtins — a workspace import here would ERR_MODULE_NOT_FOUND and
 * skip the guard entirely (same constraint as extract-changelog-section.mjs).
 *
 * Usage:
 *   node scripts/release/assert-core-dependency-version.mjs [--release-version <v>] [--manifest <path>] [--lockfile <path>]
 *
 * --release-version defaults to the manifest `version`. Pass the tag-derived
 * version in release.yml so a manifest that forgot its own bump is also caught.
 * --manifest defaults to package.json, --lockfile to bun.lock.
 * Exits 0 on lockstep, 1 on mismatch, 2 on usage/parse errors.
 */
import { readFile } from "node:fs/promises";

// Shared node:-builtins-only predicate: import-safe in release.yml (no `npm ci`).
import { isDirectCliRun } from "../lib/direct-run.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions, type Sink } from "../lib/jq-output.mts";
import { parseBunLock, type BunLock } from "../lib/release-bun-lock.mts";
import { extractFullVersion } from "../lib/release-versions.mts";

const CORE_DEP = "@dev-loops/core";
const CORE_WORKSPACE_KEY = "packages/core";

/**
 * Assert the `@dev-loops/core` dependency range is in lockstep (same full
 * version, including the prerelease token) with the release version. Throws on
 * mismatch (fail closed).
 * @param {{releaseVersion: string, coreRange: string}} input
 * @returns {{releaseVersion: string, coreRange: string, fullVersion: string}}
 */
export function assertCoreDependencyInLockstep({ releaseVersion, coreRange }: { releaseVersion?: string; coreRange?: string } = {}) {
  if (!releaseVersion) throw new Error("releaseVersion is required");
  if (!coreRange) {
    throw new Error(`root package must declare a "${CORE_DEP}" dependency`);
  }
  const releaseFull = extractFullVersion(releaseVersion);
  const coreFull = extractFullVersion(coreRange);
  if (releaseFull !== coreFull) {
    throw new Error(
      `${CORE_DEP} dependency "${coreRange}" (version ${coreFull}) does not match ` +
        `the release version ${releaseVersion} (version ${releaseFull}). ` +
        `Bump the ${CORE_DEP} range to ^${releaseFull} before releasing ` +
        `(root cause of #1033; #1886 adds prerelease-token coverage).`,
    );
  }
  return {
    releaseVersion,
    coreRange,
    fullVersion: releaseFull,
  };
}

/**
 * Assert the checked `bun.lock` version fields are in full lockstep (same
 * full version, including the prerelease token) with the release version.
 * Checks two fields: the `packages/core` workspace entry version and the
 * `@dev-loops/core` dependency spec. Throws on any mismatch (fail closed).
 * @param {{releaseVersion: string, lockfile: object}} input
 * @returns {{releaseVersion: string, expectedVersion: string, checked: string[]}}
 */
export function assertBunLockInLockstep({ releaseVersion, lockfile }: { releaseVersion?: string; lockfile?: BunLock } = {}) {
  if (!releaseVersion) throw new Error("releaseVersion is required");
  if (!lockfile || typeof lockfile !== "object") {
    throw new Error("a parsed bun.lock object is required");
  }
  const expectedVersion = extractFullVersion(releaseVersion);
  const root = lockfile.workspaces?.[""] ?? {};
  const workspace = lockfile.workspaces?.[CORE_WORKSPACE_KEY];
  const checks = [
    ["workspace entry version", workspace?.version],
    [`${CORE_DEP} dependency spec`, root.dependencies?.[CORE_DEP]],
  ];
  const failures: string[] = [];
  for (const [label, value] of checks) {
    let actualFull;
    try {
      actualFull = value === undefined ? undefined : extractFullVersion(value);
    } catch {
      actualFull = undefined;
    }
    if (actualFull !== expectedVersion) {
      const shown = value === undefined ? "<missing>" : `"${value}"`;
      failures.push(
        `${label}: ${shown} does not match release version ${releaseVersion} (${expectedVersion})`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `bun.lock is out of lockstep with the release version:\n  ${failures.join("\n  ")}`,
    );
  }
  return {
    releaseVersion,
    expectedVersion,
    checked: [
      "workspace entry version",
      `${CORE_DEP} dependency spec`,
    ],
  };
}

/**
 * Escape untrusted interpolated values for GitHub-Actions log output the way
 * the toolkit does: percent-encode `%`, then escape carriage returns and
 * newlines (`%0D`/`%0A`). A crafted manifest/lockfile value containing a
 * newline can otherwise forge `::error::`/`::warning::` annotation lines into
 * the release workflow log and obscure or fake the guard's verdict.
 * @param {string} text
 * @returns {string}
 */
function ciSafe(text: string) {
  return text
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

const errorLine = (error: unknown) => `::error::${ciSafe((error as Error).message)}`;

/** An unreadable input or a wrong argument: exit 2, apart from a mismatch (exit 1). */
const usageError = (message: string) => Object.assign(new Error(message), { usage: true });

interface Args extends OutputOptions {
  releaseVersion?: string;
  manifest: string;
  lockfile: string;
}

// A hand parser: the release workflows run this file before any install.
function parseArgs(argv: string[]): Args {
  const out: Args = { manifest: "package.json", lockfile: "bun.lock" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--release-version" || arg === "--manifest" || arg === "--lockfile") {
      const value = argv[++i];
      // Fail closed like extract-changelog-section.mjs: a flag missing its value
      // is a usage error (exit 2), not a silent fallback that defeats the guard.
      if (value === undefined) throw usageError(`${arg} requires a value`);
      if (arg === "--release-version") out.releaseVersion = value;
      else if (arg === "--manifest") out.manifest = value;
      else out.lockfile = value;
    } else {
      throw usageError(`Unknown argument: ${arg}`);
    }
  }
  return out;
}

async function checkLockstep({ manifest, lockfile: lockfilePath, releaseVersion }: Args, out: Sink) {
  // An unreadable or invalid manifest is a usage/parse error (exit 2), not a
  // lockstep mismatch (exit 1) — matches the header contract and extract-changelog-section.mjs.
  let pkg: { version?: string; dependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(await readFile(manifest, "utf8"));
  } catch (err) {
    throw usageError(`cannot read or parse manifest "${manifest}": ${(err as Error).message}`);
  }
  const version = releaseVersion ?? pkg.version;
  const coreResult = assertCoreDependencyInLockstep({
    releaseVersion: version,
    coreRange: pkg.dependencies?.[CORE_DEP],
  });
  out.write(
    ciSafe(
      `${CORE_DEP} ${coreResult.coreRange} is in lockstep with release ${coreResult.releaseVersion} (version ${coreResult.fullVersion}).`,
    ) + "\n",
  );

  // The lockfile version fields are also part of the release contract.
  // Same exit discipline as the manifest: unreadable/invalid = exit 2,
  // out-of-lockstep = exit 1.
  let lockfile: BunLock;
  try {
    const rawLockfile = await readFile(lockfilePath, "utf8");
    lockfile = parseBunLock(rawLockfile);
  } catch (err) {
    throw usageError(`cannot read or parse lockfile "${lockfilePath}": ${(err as Error).message}`);
  }
  const lockResult = assertBunLockInLockstep({ releaseVersion: version, lockfile });
  out.write(
    ciSafe(
      `bun.lock version fields are in lockstep with release ${lockResult.releaseVersion} (version ${lockResult.expectedVersion}).`,
    ) + "\n",
  );
}

const SHELL: CommandShell<Args, { code: number; text: string }> = {
  // No --help: the command has none and refuses it.
  usage: "",
  parse: parseArgs,
  argumentExit: 2,
  formatArgumentError: errorLine,
  // A failed second check keeps the line of the first one, so the error goes to stderr here.
  operate: async (options) => {
    let text = "";
    let code = 0;
    try {
      await checkLockstep(options, { write: (chunk) => { text += chunk; } });
    } catch (error) {
      process.stderr.write(`${errorLine(error)}\n`);
      code = (error as { usage?: boolean }).usage ? 2 : 1;
    }
    return { code, text };
  },
  render: ({ text }) => text,
  exitCode: ({ code }) => code,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
