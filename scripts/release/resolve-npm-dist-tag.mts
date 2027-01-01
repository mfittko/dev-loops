#!/usr/bin/env node
/**
 * Resolve the npm dist-tag to publish a given version under.
 *
 * A stable release (no SemVer prerelease component) publishes under `latest` —
 * the tag `npm install dev-loops` resolves by default. A prerelease
 * (e.g. `1.0.0-rc.1`) publishes under the leading ALPHABETIC token of its first
 * prerelease identifier (`rc`, `next`, `beta`, …) and NEVER under `latest`, so a
 * release candidate can never hijack the default-install tag. This is the check
 * that keeps a `v1.0.0-rc.1` tag from overwriting `latest` when release.yml
 * dispatches npm-publish.yml.
 *
 * Usage: node scripts/release/resolve-npm-dist-tag.mjs --version <v>
 *
 * `--version` is required (the workflows always pass it) — fail closed rather
 * than silently guessing. Prints the dist-tag to stdout. Exit 0 on success,
 * 2 on usage/parse error.
 */
// Shared node:-builtins-only predicate: import-safe in npm-publish.yml (no `npm
// ci`). realpath-based so a relative `node scripts/release/resolve-npm-dist-tag.mjs`
// invocation still detects direct-run (a brittle string compare could miss and
// skip main(), yielding an empty `npm publish --tag ""`).
import { isDirectCliRun } from "../lib/direct-run.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveNpmDistTag } from "../lib/release-versions.mts";

interface Args extends OutputOptions {
  version: string;
}

// A hand parser: the release workflows run this file before any install.
function parseArgs(argv: string[]): Args {
  let version: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--version") {
      version = argv[i + 1];
      if (version === undefined) {
        throw new Error("Missing value for --version");
      }
      i++;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (version === undefined) throw new Error("Missing required --version <v>");
  return { version };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const SHELL: CommandShell<Args, string> = {
  // No --help: the command has none and refuses it.
  usage: "",
  parse: parseArgs,
  argumentExit: 2,
  formatArgumentError: message,
  operate: ({ version }) => resolveNpmDistTag(version),
  formatError: message,
  errorExit: () => 2,
  render: (tag) => `${tag}\n`,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
