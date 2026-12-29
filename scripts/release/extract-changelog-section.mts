import { readFile } from "node:fs/promises";

// Shared node:-builtins-only predicate: import-safe in release.yml (no `npm ci`).
import { isDirectCliRun } from "../lib/direct-run.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { extractChangelogSection } from "../lib/release-changelog.mts";

const USAGE = `Usage: extract-changelog-section.mjs --version <v> [--changelog <path>]

Prints the CHANGELOG.md section for <version> (the block from "## <version>"
up to the next "## " heading). Exits 1 if no such section exists or the section
is empty, so a release is never created for an undocumented version. Exits 2 on
usage/argument errors (missing --version, missing flag value, unreadable file).`;

interface Args extends OutputOptions {
  version?: string;
  changelogPath?: string;
}

const usageError = (message: string) => new Error(`error: ${message}\n\n${USAGE}`);

// A hand parser: the release workflows run this file before any install.
function parseArgs(argv: string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const options: Args = { changelogPath: "CHANGELOG.md" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (flag !== "--version" && flag !== "--changelog") throw usageError(`Unknown argument: ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw usageError(`${flag} requires a value`);
    if (flag === "--version") options.version = value;
    else options.changelogPath = value;
  }
  if (!options.version) throw usageError("--version is required");
  return options;
}

interface Result {
  code: number;
  text: string;
}

async function readSection({ version, changelogPath }: Args): Promise<Result> {
  const normalized = version!.replace(/^v/, "");
  let changelog: string;
  try {
    changelog = await readFile(changelogPath!, "utf8");
  } catch (error) {
    return { code: 2, text: `error: cannot read ${changelogPath}: ${(error as Error).message}\n` };
  }

  const section = extractChangelogSection(changelog, normalized);
  if (section === null || section === "") {
    return {
      code: 1,
      text: `error: no section found for version ${normalized} in ${changelogPath}. ` +
        `Refusing to create a release for an undocumented version.\n`,
    };
  }
  return { code: 0, text: `${section}\n` };
}

const SHELL: CommandShell<Args, Result> = {
  usage: `${USAGE}\n`,
  parse: parseArgs,
  argumentExit: 2,
  formatArgumentError: (error) => (error as Error).message,
  operate: readSection,
  render: ({ text }) => text,
  outputToStderr: ({ code }) => code !== 0,
  exitCode: ({ code }) => code,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
