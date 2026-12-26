#!/usr/bin/env node
/**
 * The route side of the usability study judge: `brief` writes the judge input of a
 * run, `write` validates the judge output, completes the run summary and, for a
 * redesign spike, seeds the spike file and marks the linked issue.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { keepSameRepoClosingRefs, viewIssue } from "@dev-loops/core/github/issue-ops";
import { detectRepoSlug } from "@dev-loops/core/github/repo-slug";
import { buildRedesignSpike, parseJudgeOutput, parseRunCosts, renderJudgeBrief } from "@dev-loops/core/loop/usability-judge";
import { parseTesterReport } from "@dev-loops/core/loop/usability-report";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parsePositiveInteger, requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { editIssue } from "../github/edit-issue.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { main as scaffoldSpikeFile } from "../refine/scaffold-spike-file.mjs";
import { resolveLinkedIssuesFromPr } from "./detect-pr-gate-coordination-state.mjs";
import { readJson, writeAtomic } from "./usability-report.mjs";

const USAGE = `Usage:
  usability-judge.mjs brief --run-dir <p>
  usability-judge.mjs write --repo-root <p> --run-dir <p> --input <p> --costs <p> (--pr <n> | --branch <name>)
brief writes judge-brief.md into the run directory. Every persona needs its report first.
write validates the judge output, writes judge.json and completes run-summary.json. A
cluster routed to a redesign spike seeds spike.md in the run directory. With --pr, write
then adds the line "Design spike: <path>" to the body of each issue that the PR closes or
references, which holds implementation on that issue.
  --repo-root <p>  Root of the checkout that holds the run directory.
  --run-dir <p>    The runDir that usability-report brief printed.
  --input <p>      JSON file with the output the judge returned.
  --costs <p>      JSON file: { "<persona>": { "tokens": <n|null>, "seconds": <n> }, "judge": {...} }.
  --pr <n>         The studied PR.
  --branch <name>  The studied branch without a PR. No hold is set.
Output (stdout, JSON):
  brief: { ok, briefPath }
  write: { ok, judgePath, summaryPath, spikePath, hold: [{ issue, set, note }] }

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);
const DRIVER_PATH = fileURLToPath(new URL("./usability-driver.mjs", import.meta.url));
const CONTRACT_PATH = fileURLToPath(new URL("../../skills/docs/usability-study-contract.md", import.meta.url));

const FLAGS = {
  brief: ["run-dir"],
  write: ["repo-root", "run-dir", "input", "costs", "pr", "branch"],
};

export function parseUsabilityJudgeCliArgs(argv) {
  const options = { help: false };
  const names = FLAGS.write;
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
      if (options.command || !Object.hasOwn(FLAGS, token.value)) throw parseError(`Unknown argument: ${token.value}`);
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
    if (token.name === "pr") options.pr = parsePositiveInteger(value, "--pr", parseError);
    else options[token.name.replace(/-(\w)/gu, (_, c) => c.toUpperCase())] = value;
  }
  if (!options.command) throw parseError("Name a subcommand: brief or write");
  const foreign = given.find((name) => !FLAGS[options.command].includes(name));
  if (foreign) throw parseError(`--${foreign} does not belong to ${options.command}`);
  const required = options.command === "brief" ? FLAGS.brief : ["repo-root", "run-dir", "input", "costs"];
  const missing = required.find((name) => !given.includes(name));
  if (missing) throw parseError(`Missing required --${missing}`);
  if (options.command === "write" && (options.pr === undefined) === (options.branch === undefined)) {
    throw parseError("write needs exactly one of --pr and --branch");
  }
  return options;
}

function readSummary(runDir) {
  return readJson(path.join(runDir, "run-summary.json"), "pass the runDir that brief printed as --run-dir");
}

export function writeJudgeBrief({ runDir }) {
  const root = path.resolve(runDir);
  const summary = readSummary(root);
  const personas = summary.personas.map((p) => {
    const reportPath = path.join(root, "reports", `${p.id}.json`);
    const recovery = `write the report of ${p.id} with usability-report write, then run brief again`;
    parseTesterReport(readJson(reportPath, recovery), { persona: p.id, taskCount: summary.tasks.length, catalog: summary.catalog });
    return { ...p, reportPath };
  });
  const briefPath = path.join(root, "judge-brief.md");
  writeAtomic(briefPath, renderJudgeBrief({ flow: summary.flow, tasks: summary.tasks, catalog: summary.catalog, personas, driverPath: DRIVER_PATH, contractPath: CONTRACT_PATH }));
  return { ok: true, briefPath };
}

// Every capture of the run states a skipped axe run in its axe.json.
function skippedAxeRuns(runDir) {
  const captures = path.join(runDir, "captures");
  if (!existsSync(captures)) return [];
  return readdirSync(captures, { recursive: true })
    .filter((entry) => path.basename(entry) === "axe.json")
    .sort()
    .flatMap((entry) => {
      const axe = readJson(path.join(captures, entry), "remove the broken capture directory, then run write again");
      return axe?.skipped ? [{ capture: path.join("captures", path.dirname(entry)), reason: axe.reason }] : [];
    });
}

async function markLinkedIssues({ repo, pr, line, env, run }) {
  if (pr === undefined) return [{ issue: null, set: false, note: "no hold was set: the study has no linked issue" }];
  const view = await run("gh", ["pr", "view", String(pr), "--repo", repo, "--json", "closingIssuesReferences,body"], env);
  if (view.code !== 0) throw new Error(`cannot read PR #${pr}: ${view.stderr.trim()}. Recovery: run write again`);
  const issues = resolveLinkedIssuesFromPr(keepSameRepoClosingRefs(JSON.parse(view.stdout), repo));
  if (!issues.length) return [{ issue: null, set: false, note: "no hold was set: the study has no linked issue" }];
  const hold = [];
  for (const issue of issues) {
    const { body = "" } = (await viewIssue({ repo, issue, fields: "body" }, { env, run })).issue;
    if (!body.split(/\r?\n/u).includes(line)) {
      try {
        await editIssue(
          { repo, issue, body: `${body.trimEnd()}\n\n${line}\n`, addAssignees: [], removeAssignees: [], addLabels: [], removeLabels: [] },
          { env, run },
        );
      } catch (err) {
        if (err.code !== "ASSIGNED_TO_OTHER") throw err;
        hold.push({ issue, set: false, note: "no hold was set: the issue is assigned to another person" });
        continue;
      }
    }
    hold.push({ issue, set: true, note: line });
  }
  return hold;
}

const GH_TIMEOUT_MS = 30_000;
const boundedRun = (command, args, env) => runChild(command, args, env, undefined, { timeoutMs: GH_TIMEOUT_MS });

export async function writeJudgeOutput({ repoRoot, runDir, input, costs, pr }, { env = process.env, run = boundedRun } = {}) {
  const root = path.resolve(repoRoot);
  const dir = path.resolve(runDir);
  // The hold line is public and names the spike file relative to the checkout.
  if (!dir.startsWith(`${root}${path.sep}`)) throw parseError(`--run-dir ${dir} is not inside --repo-root ${root}`);
  const summary = readSummary(dir);
  const personaIds = summary.personas.map((p) => p.id);
  const judged = parseJudgeOutput(
    readJson(input, "save the JSON object that the judge returned to the --input file, then run write again"),
    { taskCount: summary.tasks.length, personaIds, catalog: summary.catalog },
  );
  for (const f of judged.findings) {
    if (f.confirmedBy === "screenshot" && !existsSync(path.resolve(dir, f.screenshot))) {
      const recovery = "have the judge name an existing screenshot or re-check the finding, then run write again";
      throw Object.assign(new Error(`finding ${f.id} names a missing screenshot ${f.screenshot}. Recovery: ${recovery}`), { recovery });
    }
  }
  const runCosts = parseRunCosts(readJson(costs, "save the costs object to the --costs file, then run write again"), personaIds);
  const axeSkipped = skippedAxeRuns(dir);

  const judgePath = path.join(dir, "judge.json");
  writeAtomic(judgePath, `${JSON.stringify(judged, null, 2)}\n`);

  const spike = buildRedesignSpike(summary, judged);
  let spikePath = null;
  let hold = [];
  if (spike) {
    const file = path.join(dir, "spike.md");
    // A second run keeps the spike that may already be in progress.
    if (!existsSync(file)) await scaffoldSpikeFile({ ...spike, out: file });
    spikePath = path.relative(root, file);
    const repo = detectRepoSlug(root);
    if (pr !== undefined && !repo) throw new Error(`cannot detect the repository of ${root}. Recovery: set the origin remote, then run write again`);
    hold = await markLinkedIssues({ repo, pr, line: `Design spike: ${spikePath}`, env, run });
  }

  const summaryPath = path.join(dir, "run-summary.json");
  writeAtomic(summaryPath, `${JSON.stringify({ ...summary, judgePath, costs: runCosts, axeSkipped, spikePath, hold }, null, 2)}\n`);
  return { ok: true, judgePath, summaryPath, spikePath, hold };
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, env = process.env, run } = {}) {
  const options = parseUsabilityJudgeCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  const result = options.command === "brief" ? writeJudgeBrief(options) : await writeJudgeOutput(options, { env, run });
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
