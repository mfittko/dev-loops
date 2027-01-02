#!/usr/bin/env node
/**
 * The route side of the usability study judge: `brief` writes the judge input of a
 * run, `write` validates the judge output, completes the run summary and, for a
 * redesign spike, seeds the spike file and marks the linked issue.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keepSameRepoClosingRefs, viewIssue } from "@dev-loops/core/github/issue-ops";
import { viewPr } from "@dev-loops/core/github/pr-reads";
import { detectRepoSlug } from "@dev-loops/core/github/repo-slug";
import { buildRedesignSpike, designSpikeFiles, parseJudgeOutput, parseRunCosts, renderJudgeBrief } from "@dev-loops/core/loop/usability-judge";
import { parseTesterReport } from "@dev-loops/core/loop/usability-report";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePositiveInteger, runChild } from "../_cli-primitives.mts";
import { editIssue } from "../github/edit-issue.mts";
import { JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell } from "../lib/jq-output.mts";
import { scaffoldSpikeFile } from "../refine/_spike-scaffold.mts";
import { validateSpikeExplorationSections, validateSpikeFile } from "../refine/_spike-file-validator.mts";
import { resolveLinkedIssuesFromPr } from "./detect-pr-gate-coordination-state.mts";
import { camelCase, parseSubcommandArgs, readJson, writeAtomic, type RunSummary, type SubcommandOptions } from "./usability-report.mts";

const USAGE = `Usage:
  usability-judge.mjs brief --run-dir <p>
  usability-judge.mjs write --repo-root <p> --run-dir <p> --input <p> --costs <p> (--pr <n> | --branch <name>)
brief writes judge-brief.md into the run directory. Every persona needs its report first.
write validates the judge output, writes judge.json and completes run-summary.json. A
cluster routed to a redesign spike seeds spike.md in the run directory. With --pr, write
then adds the line "Design spike: <path>" to the body of each issue that the PR closes, or
that its "Refs #<n> [slice: <id>]" line names, which holds implementation on that issue.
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

const parseError = (message: string) => buildParseError(USAGE)(message);
const driverPath = () => fileURLToPath(new URL("./usability-driver.mts", import.meta.url));
const contractPath = () => fileURLToPath(new URL("../../skills/docs/usability-study-contract.md", import.meta.url));

const FLAGS = {
  brief: ["run-dir"],
  write: ["repo-root", "run-dir", "input", "costs", "pr", "branch"],
};

interface JudgeArgs extends SubcommandOptions {
  repoRoot?: string;
  runDir?: string;
  input?: string;
  costs?: string;
  pr?: number;
  branch?: string;
}

export function parseUsabilityJudgeCliArgs(argv: string[]) {
  const options: JudgeArgs = { help: false };
  parseSubcommandArgs(argv, {
    flags: FLAGS,
    required: { brief: FLAGS.brief, write: ["repo-root", "run-dir", "input", "costs"] },
    parseError,
    options,
    assign: (name, value) => {
      if (name === "pr") options.pr = parsePositiveInteger(value, "--pr", parseError);
      else Object.assign(options, { [camelCase(name)]: value });
    },
  });
  if (!options.help && options.command === "write" && (options.pr === undefined) === (options.branch === undefined)) {
    throw parseError("write needs exactly one of --pr and --branch");
  }
  return options;
}

function readSummary(runDir: string): RunSummary {
  return readJson(path.join(runDir, "run-summary.json"), "pass the runDir that brief printed as --run-dir");
}

export function writeJudgeBrief({ runDir }: { runDir: string }) {
  const root = path.resolve(runDir);
  const summary = readSummary(root);
  const personas = summary.personas.map((p) => {
    const reportPath = path.join(root, "reports", `${p.id}.json`);
    const recovery = `write the report of ${p.id} with usability-report write, then run brief again`;
    parseTesterReport(readJson(reportPath, recovery), { persona: p.id, taskCount: summary.tasks.length, catalog: summary.catalog });
    return { ...p, reportPath };
  });
  const briefPath = path.join(root, "judge-brief.md");
  writeAtomic(briefPath, renderJudgeBrief({ flow: summary.flow, tasks: summary.tasks, catalog: summary.catalog, personas, stubs: summary.stubs, driverPath: driverPath(), contractPath: contractPath() }));
  return { ok: true, briefPath };
}

// Every capture of the run states a skipped axe run in its axe.json.
function skippedAxeRuns(runDir: string) {
  const captures = path.join(runDir, "captures");
  if (!existsSync(captures)) return [];
  return readdirSync(captures, { recursive: true, encoding: "utf8" })
    .filter((entry) => path.basename(entry) === "axe.json")
    .sort()
    .flatMap((entry) => {
      const axe = readJson(path.join(captures, entry), "remove the broken capture directory, then run write again");
      return axe?.skipped ? [{ capture: path.join("captures", path.dirname(entry)), reason: axe.reason }] : [];
    });
}

// `hold` starts with the set entries of earlier writes, so a note must not deny them.
type Hold = NonNullable<RunSummary["hold"]>;
type Run = typeof runChild;

const noHold = (hold: Hold, reason: string) => ({ issue: null, set: false, note: `no ${hold.some((h) => h.set) ? "new " : ""}hold was set: ${reason}` });

// Keeps one entry per issue in `hold` and records it, so a later failure keeps the held issues on file.
async function markLinkedIssues({ repo, pr, spikePath, hold, record, env, run }: { repo: string; pr?: number; spikePath: string; hold: Hold; record: () => void; env: NodeJS.ProcessEnv; run: Run }) {
  if (pr === undefined) return hold.push(noHold(hold, "the study has no linked issue"));
  const view = await viewPr({ repo, pr, fields: "closingIssuesReferences,body" }, { env, signal: AbortSignal.timeout(GH_TIMEOUT_MS) })
    .catch((error: Error) => { throw new Error(`cannot read PR #${pr}: ${error.message}. Recovery: run write again`, { cause: error }); });
  const issues: number[] = resolveLinkedIssuesFromPr(keepSameRepoClosingRefs(view.pr, repo));
  if (!issues.length) return hold.push(noHold(hold, "the PR has no closing reference and no Refs slice line"));
  const line = `Design spike: ${spikePath}`;
  for (const issue of issues) {
    let entry = { issue, set: true, note: line };
    try {
      const { body = "" } = (await viewIssue({ repo, issue, fields: "body" }, { env, signal: AbortSignal.timeout(GH_TIMEOUT_MS) })).issue;
      if (!designSpikeFiles(body).includes(spikePath)) {
        const next = `${body.trimEnd()}\n\n${line}\n`;
        if (designSpikeFiles(next).includes(spikePath)) {
          await editIssue(
            { repo, issue, body: next, addAssignees: [], removeAssignees: [], addLabels: [], removeLabels: [] },
            { env, run },
          );
        } else {
          entry = { issue, set: false, note: "no hold was set: an unclosed code fence in the issue body hides the line; close the fence, then run write again" };
        }
      }
    } catch (error) {
      const err = error as Error & { code?: unknown };
      if (err.code !== "ASSIGNED_TO_OTHER") {
        const recovery = "run write again";
        throw Object.assign(new Error(`cannot set the hold of spike ${spikePath} on issue #${issue}: ${err.message}. Recovery: ${recovery}`, { cause: err }), { recovery });
      }
      entry = { issue, set: false, note: "no hold was set: the issue is assigned to another person" };
    }
    const at = hold.findIndex((h) => h.issue === issue);
    if (at < 0) hold.push(entry);
    else hold[at] = entry;
    record();
  }
}

// The spike of an earlier write of this run. A file that exit-spike would refuse stops write.
function readEarlierSpike(file: string) {
  let content = "";
  try {
    content = readFileSync(file, "utf8");
  } catch {
    // A directory or an unreadable file fails the section check below.
  }
  if (!validateSpikeExplorationSections(content).ok) {
    const recovery = `repair or remove ${file}, then run write again`;
    throw Object.assign(new Error(`${file} is not a valid spike file. Recovery: ${recovery}`), { recovery });
  }
  return content;
}

const GH_TIMEOUT_MS = 30_000;
const boundedRun: Run = (command, args, env) => runChild(command, args, env, undefined, { timeoutMs: GH_TIMEOUT_MS });

export async function writeJudgeOutput({ repoRoot, runDir, input, costs, pr }: { repoRoot: string; runDir: string; input: string; costs: string; pr?: number; branch?: string }, { env = process.env, run = boundedRun }: { env?: NodeJS.ProcessEnv; run?: Run } = {}) {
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
    if (f.confirmedBy === "screenshot" && !statSync(path.resolve(dir, f.screenshot!), { throwIfNoEntry: false })?.isFile()) {
      const recovery = "have the judge name an existing screenshot or re-check the finding, then run write again";
      throw Object.assign(new Error(`finding ${f.id} names a missing screenshot ${f.screenshot}. Recovery: ${recovery}`), { recovery });
    }
  }
  const runCosts = parseRunCosts(readJson(costs, "save the costs object to the --costs file, then run write again"), personaIds);
  const axeSkipped = skippedAxeRuns(dir);

  const spike = buildRedesignSpike(summary, judged);
  const file = path.join(dir, "spike.md");
  const earlier = existsSync(file);
  // A second run keeps the spike that may already be in progress. A Recommendation concludes it.
  const concluded = Boolean(spike) && earlier && validateSpikeFile(readEarlierSpike(file)).ok;

  const judgePath = path.join(dir, "judge.json");
  writeAtomic(judgePath, `${JSON.stringify(judged, null, 2)}\n`);
  if (spike && !earlier) await scaffoldSpikeFile({ ...spike, out: file });

  const spikePath = spike || earlier ? path.relative(root, file) : null;
  const hold = (summary.hold ?? []).filter((h) => h.set);
  const noNewHold = (reason: string) => ({ issue: null, set: false, note: `no new hold was set: ${reason}` });
  if (concluded) hold.push(noNewHold(`${spikePath} already has a Recommendation; an existing "Design spike: ${spikePath}" line on the linked issue holds it until the line is removed`));
  else if (!spike && earlier) {
    hold.push(noNewHold(`this output routes no cluster to a redesign spike, but an earlier write seeded ${spikePath}; a "Design spike: ${spikePath}" line on the linked issue still holds it until the line is removed`));
  }

  const summaryPath = path.join(dir, "run-summary.json");
  const record = () => writeAtomic(summaryPath, `${JSON.stringify({ ...summary, judgePath, costs: runCosts, axeSkipped, spikePath, hold }, null, 2)}\n`);
  // Costs and the spike path are on file before any GitHub step can fail.
  record();
  if (spike && !concluded) {
    const repo = detectRepoSlug(root);
    if (pr !== undefined && !repo) throw new Error(`cannot detect the repository of ${root}. Recovery: set the origin remote, then run write again`);
    // `!`: repo is read only with a PR, and the line above refused a PR without a repo.
    await markLinkedIssues({ repo: repo!, pr, spikePath: spikePath!, hold, record, env, run });
    record();
  }
  return { ok: true, judgePath, summaryPath, spikePath, hold };
}

interface Seams {
  run?: Run;
}

const SHELL: CommandShell<JudgeArgs, object, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseUsabilityJudgeCliArgs,
  // The parser requires the flags of each subcommand.
  operate: (options, { env, run }: CommandContext & Seams) => (options.command === "brief"
    ? writeJudgeBrief(options as JudgeArgs & { runDir: string })
    : writeJudgeOutput(options as JudgeArgs & { repoRoot: string; runDir: string; input: string; costs: string }, { env, run })),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
