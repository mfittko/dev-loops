import { readFile } from "node:fs/promises";

// Shared node:-builtins-only predicate: import-safe in release.yml (no `npm ci`).
import { isDirectCliRun } from "../lib/direct-run.mts";
import { extractChangelogSection } from "../lib/release-changelog.mts";

const USAGE = `Usage: extract-changelog-section.mjs --version <v> [--changelog <path>]

Prints the CHANGELOG.md section for <version> (the block from "## <version>"
up to the next "## " heading). Exits 1 if no such section exists or the section
is empty, so a release is never created for an undocumented version. Exits 2 on
usage/argument errors (missing --version, missing flag value, unreadable file).`;

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  let version;
  let changelogPath = "CHANGELOG.md";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--version" || argv[i] === "--changelog") {
      const flag = argv[i];
      const value = argv[i + 1];
      if (value === undefined) {
        process.stderr.write(`error: ${flag} requires a value\n\n${USAGE}\n`);
        return 2;
      }
      if (flag === "--version") {
        version = value;
      } else {
        changelogPath = value;
      }
      i += 1;
    }
  }

  if (!version) {
    process.stderr.write(`error: --version is required\n\n${USAGE}\n`);
    return 2;
  }

  const normalized = version.replace(/^v/, "");

  let changelog;
  try {
    changelog = await readFile(changelogPath, "utf8");
  } catch (error) {
    process.stderr.write(`error: cannot read ${changelogPath}: ${error.message}\n`);
    return 2;
  }

  const section = extractChangelogSection(changelog, normalized);
  if (section === null || section === "") {
    process.stderr.write(
      `error: no section found for version ${normalized} in ${changelogPath}. ` +
        `Refusing to create a release for an undocumented version.\n`,
    );
    return 1;
  }

  process.stdout.write(`${section}\n`);
  return 0;
}

if (isDirectCliRun(import.meta.url)) {
  const exitCode = await main();
  process.exitCode = exitCode;
}
