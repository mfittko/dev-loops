#!/usr/bin/env node
/**
 * The route side of the usability study testers: `brief` writes one tester input
 * per selected persona into a new run directory, `write` validates a tester
 * report and writes it to the declared path.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unknownArgumentError, type OptionSpec, type ParseError } from "@dev-loops/core/cli/primitives";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { parseTesterReport, renderTesterBrief, selectStudyPersonas } from "@dev-loops/core/loop/usability-report";
import { resolveUsabilityRuleCatalog } from "@dev-loops/core/loop/usability-rule-catalog";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCliTokens, parsePositiveInteger } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage:
  usability-report.mjs brief --repo-root <p> --flow <name> --goal <text>... [--personas <n>] [--stub <text>]...
  usability-report.mjs write --run-dir <p> --persona <id> --input <p>
brief writes a new run directory under <repo-root>/tmp/usability with run-summary.json
and one tester input per persona. write validates one tester report and writes it to
the report path that run-summary.json declares.
brief:
  --repo-root <p>   Path to the primary checkout. Its .devloops supplies personas and rules.
  --flow <name>     Name of the studied flow.
  --goal <text>     One task as a goal, never as steps. Repeat for more tasks.
  --personas <n>    Run only the first n personas. It never adds one.
  --stub <text>     One declared stub service. Repeatable.
write:
  --run-dir <p>     The runDir that brief printed.
  --persona <id>    Persona of the report.
  --input <p>       JSON file with the report the tester returned.
Output (stdout, JSON):
  brief: { ok, runDir, summaryPath, flow, personas: [{ id, device, viewport, briefPath, reportPath }], personasNotRun }
  write: { ok, reportPath }

${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);
const driverPath = () => fileURLToPath(new URL("./usability-driver.mts", import.meta.url));
const contractPath = () => fileURLToPath(new URL("../../skills/docs/usability-study-contract.md", import.meta.url));

const FLAGS = {
  brief: ["repo-root", "flow", "goal", "personas", "stub"],
  write: ["run-dir", "persona", "input"],
};

export type Subcommand = keyof typeof FLAGS;

/** The parsed options of a usability CLI with the subcommands `brief` and `write`. */
export interface SubcommandOptions extends OutputOptions {
  command?: Subcommand;
}

interface ReportArgs extends SubcommandOptions {
  repoRoot?: string;
  flow?: string;
  goals: string[];
  stubs: string[];
  personas?: number;
  runDir?: string;
  persona?: string;
  input?: string;
}

export const camelCase = (name: string) => name.replace(/-(\w)/gu, (_match: string, letter: string) => letter.toUpperCase());

const isSubcommand = (value: string): value is Subcommand => value === "brief" || value === "write";

/** The argument rules of a usability CLI with the subcommands `brief` and `write`. `assign` stores a flag value. */
export function parseSubcommandArgs<T extends SubcommandOptions>(argv: string[], { flags, required, parseError, options, assign }: {
  flags: Record<Subcommand, string[]>;
  required: Record<Subcommand, string[]>;
  parseError: NonNullable<ParseError>;
  options: T;
  assign: (name: string, value: string) => void;
}): T {
  const names = [...new Set(Object.values(flags).flat())];
  const table: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, ...Object.fromEntries(names.map((name) => [name, { type: "string", multiple: true } as const])) };
  const { values, positionals } = parseCliTokens(argv, table, parseError, { allowPositionals: true, help: true, flagPattern: /^-/u });
  const [command, extra] = positionals;
  const unknown = command !== undefined && !isSubcommand(command) ? command : extra;
  if (unknown !== undefined) throw unknownArgumentError(unknown, parseError, { help: true });
  Object.assign(options, { help: values.get("help") === true, jq: values.get("jq"), silent: values.get("silent"), fields: values.get("fields") });
  if (options.help) return options;
  const given = [...values.keys()].filter((name) => names.includes(name));
  for (const name of given) {
    for (const raw of values.get(name)) {
      const value = String(raw).trim();
      if (!value) throw parseError(`--${name} must not be empty`);
      assign(name, value);
    }
  }
  if (command === undefined || !isSubcommand(command)) throw parseError("Name a subcommand: brief or write");
  options.command = command;
  const foreign = given.find((name) => !flags[command].includes(name));
  if (foreign) throw parseError(`--${foreign} does not belong to ${command}`);
  const missing = required[command].find((name) => !given.includes(name));
  if (missing) throw parseError(`Missing required --${missing}`);
  return options;
}

export function parseUsabilityReportCliArgs(argv: string[]) {
  const options: ReportArgs = { help: false, goals: [], stubs: [] };
  return parseSubcommandArgs(argv, {
    flags: FLAGS,
    required: { brief: ["repo-root", "flow", "goal"], write: FLAGS.write },
    parseError,
    options,
    assign: (name, value) => {
      if (name === "goal") options.goals.push(value);
      else if (name === "stub") options.stubs.push(value);
      else if (name === "personas") options.personas = parsePositiveInteger(value, "--personas", parseError);
      else Object.assign(options, { [camelCase(name)]: value });
    },
  });
}

export function writeAtomic(filePath: string, content: string) {
  writeFileSync(`${filePath}.tmp`, content, "utf8");
  renameSync(`${filePath}.tmp`, filePath);
}

/** run-summary.json of one study run. `hold` is set by usability-judge write. */
export interface RunSummary {
  flow: string;
  tasks: string[];
  stubs: string[];
  catalog: ReturnType<typeof resolveUsabilityRuleCatalog>;
  personas: { id: string; device: string; viewport: { width: number; height: number }; briefPath: string; reportPath: string }[];
  personasNotRun: unknown;
  hold?: { issue: number | null; set: boolean; note: string }[];
}

export async function writeTesterBriefs({ repoRoot, flow, goals, personas: limit, stubs = [] }: { repoRoot: string; flow: string; goals: string[]; personas?: number; stubs?: string[] }) {
  const root = path.resolve(repoRoot);
  if (!existsSync(path.join(root, ".git"))) {
    const recovery = "pass the root of an existing checkout as --repo-root, then run brief again";
    throw Object.assign(new Error(`${root} is not an existing checkout root. Recovery: ${recovery}`), { recovery });
  }
  const { config } = await loadDevLoopConfigStrict({ repoRoot: root });
  const shipped = await loadDevLoopConfigStrict({ repoRoot: root, devloopsOverride: { raw: null }, defaultsOverride: { raw: null } });
  // `!`: the shipped defaults always define refinement.personas; the config type marks both optional.
  const selected = selectStudyPersonas(config.refinement?.personas ?? [], shipped.config.refinement!.personas!, limit);
  const catalog = resolveUsabilityRuleCatalog(config);

  const base = path.join(root, "tmp", "usability");
  mkdirSync(base, { recursive: true });
  const runDir = mkdtempSync(path.join(base, "run-"));
  mkdirSync(path.join(runDir, "briefs"));
  mkdirSync(path.join(runDir, "reports"));
  const zoomPersona = selected.personas.find((p) => p.device === "desktop");
  const personas = selected.personas.map((persona, index) => {
    const briefPath = path.join(runDir, "briefs", `${persona.id}.md`);
    writeAtomic(briefPath, renderTesterBrief({ persona, tasks: goals, catalog, stubs, zoomChecks: persona === zoomPersona, driverPath: driverPath(), contractPath: contractPath(), baselineFirst: index % 2 === 1 }));
    return { id: persona.id, device: persona.device, viewport: persona.viewport, briefPath, reportPath: path.join(runDir, "reports", `${persona.id}.json`) };
  });
  const summary = { flow, tasks: goals, stubs, catalog, personas, personasNotRun: selected.personasNotRun };
  const summaryPath = path.join(runDir, "run-summary.json");
  writeAtomic(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  return { ok: true, runDir, summaryPath, flow, personas, personasNotRun: selected.personasNotRun };
}

/** The parsed JSON of a file. Its shape is not checked here; the caller names the type it reads. */
export function readJson(filePath: string, recovery: string): ReturnType<typeof JSON.parse> {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw Object.assign(new Error(`cannot read JSON from ${filePath}: ${(err as Error).message}. Recovery: ${recovery}`), { recovery });
  }
}

export function writeTesterReport({ runDir, persona, input }: { runDir: string; persona: string; input: string }) {
  const summary: RunSummary = readJson(path.join(runDir, "run-summary.json"), "pass the runDir that brief printed as --run-dir");
  const entry = summary.personas.find((p) => p.id === persona);
  if (!entry) throw parseError(`persona ${JSON.stringify(persona)} is not in this run; it runs ${summary.personas.map((p) => p.id).join(", ")}`);
  const report = parseTesterReport(
    readJson(input, "save the JSON object that the tester returned to the --input file, then run write again"),
    { persona, taskCount: summary.tasks.length, catalog: summary.catalog },
  );
  // Built from runDir, so a moved run directory still writes inside itself.
  const reportPath = path.join(path.resolve(runDir), "reports", `${entry.id}.json`);
  writeAtomic(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return { ok: true, reportPath };
}

const SHELL: CommandShell<ReportArgs, object> = {
  usage: `${USAGE}\n`,
  parse: parseUsabilityReportCliArgs,
  // The parser requires the flags of each subcommand.
  operate: (options) => (options.command === "brief"
    ? writeTesterBriefs(options as ReportArgs & { repoRoot: string; flow: string })
    : writeTesterReport(options as ReportArgs & { runDir: string; persona: string; input: string })),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
