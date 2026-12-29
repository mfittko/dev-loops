#!/usr/bin/env node
/**
 * The route side of the usability study testers: `brief` writes one tester input
 * per selected persona into a new run directory, `write` validates a tester
 * report and writes it to the declared path.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { parseTesterReport, renderTesterBrief, selectStudyPersonas } from "@dev-loops/core/loop/usability-report";
import { resolveUsabilityRuleCatalog } from "@dev-loops/core/loop/usability-rule-catalog";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePositiveInteger, requireTokenValue } from "../_cli-primitives.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";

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

const parseError = buildParseError(USAGE);
const DRIVER_PATH = fileURLToPath(new URL("./usability-driver.mts", import.meta.url));
const CONTRACT_PATH = fileURLToPath(new URL("../../skills/docs/usability-study-contract.md", import.meta.url));

const FLAGS = {
  brief: ["repo-root", "flow", "goal", "personas", "stub"],
  write: ["run-dir", "persona", "input"],
};

export const camelCase = (name) => name.replace(/-(\w)/gu, (_, c) => c.toUpperCase());

/** The argument loop of a usability CLI with the subcommands `brief` and `write`. `assign` stores a flag value. */
export function parseSubcommandArgs(argv, { flags, required, parseError, options, assign }) {
  const names = [...new Set(Object.values(flags).flat())];
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      ...Object.fromEntries(names.map((name) => [name, { type: "string" }])),
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const given = [];
  for (const token of tokens) {
    if (token.kind === "positional") {
      if (options.command || !Object.hasOwn(flags, token.value)) throw parseError(`Unknown argument: ${token.value}`);
      options.command = token.value;
      continue;
    }
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    if (!names.includes(token.name)) throw parseError(`Unknown argument: ${token.rawName}`);
    const value = requireTokenValue(token, parseError, { flagPattern: /^-/u }).trim();
    if (!value) throw parseError(`--${token.name} must not be empty`);
    given.push(token.name);
    assign(token.name, value);
  }
  if (!options.command) throw parseError("Name a subcommand: brief or write");
  const foreign = given.find((name) => !flags[options.command].includes(name));
  if (foreign) throw parseError(`--${foreign} does not belong to ${options.command}`);
  const missing = required[options.command].find((name) => !given.includes(name));
  if (missing) throw parseError(`Missing required --${missing}`);
  return options;
}

export function parseUsabilityReportCliArgs(argv) {
  const options = { help: false, goals: [], stubs: [] };
  return parseSubcommandArgs(argv, {
    flags: FLAGS,
    required: { brief: ["repo-root", "flow", "goal"], write: FLAGS.write },
    parseError,
    options,
    assign: (name, value) => {
      if (name === "goal") options.goals.push(value);
      else if (name === "stub") options.stubs.push(value);
      else if (name === "personas") options.personas = parsePositiveInteger(value, "--personas", parseError);
      else options[camelCase(name)] = value;
    },
  });
}

export function writeAtomic(filePath, content) {
  writeFileSync(`${filePath}.tmp`, content, "utf8");
  renameSync(`${filePath}.tmp`, filePath);
}

export async function writeTesterBriefs({ repoRoot, flow, goals, personas: limit, stubs = [] }) {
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
    writeAtomic(briefPath, renderTesterBrief({ persona, tasks: goals, catalog, stubs, zoomChecks: persona === zoomPersona, driverPath: DRIVER_PATH, contractPath: CONTRACT_PATH, baselineFirst: index % 2 === 1 }));
    return { id: persona.id, device: persona.device, viewport: persona.viewport, briefPath, reportPath: path.join(runDir, "reports", `${persona.id}.json`) };
  });
  const summary = { flow, tasks: goals, stubs, catalog, personas, personasNotRun: selected.personasNotRun };
  const summaryPath = path.join(runDir, "run-summary.json");
  writeAtomic(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  return { ok: true, runDir, summaryPath, flow, personas, personasNotRun: selected.personasNotRun };
}

export function readJson(filePath, recovery) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw Object.assign(new Error(`cannot read JSON from ${filePath}: ${err.message}. Recovery: ${recovery}`), { recovery });
  }
}

export function writeTesterReport({ runDir, persona, input }) {
  const summary = readJson(path.join(runDir, "run-summary.json"), "pass the runDir that brief printed as --run-dir");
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

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseUsabilityReportCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  const result = options.command === "brief" ? await writeTesterBriefs(options) : writeTesterReport(options);
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
