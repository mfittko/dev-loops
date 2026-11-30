#!/usr/bin/env node
import process from "node:process";
import { ghSync } from "@dev-loops/core/github/gh-call-log";
import { parseArgs } from "node:util";
import { interpretTrackerLoopState } from "@dev-loops/core/loop/tracker-first-loop-state";
import { buildParseError, formatCliError } from "../_core-helpers.mjs";
import { requireTokenValue } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const USAGE = `Usage: detect-tracker-first-loop-state.mjs --repo <owner/name> --issue <number>
Detect tracker-first loop state for a GitHub issue.
Options:
  --repo <owner/name>   GitHub repository slug
  --issue <number>      GitHub issue number
  --help, -h            Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;
const parseError = buildParseError(USAGE);

function showHelp() {
  process.stdout.write(USAGE);
  process.exit(0);
}

function parseCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      issue: { type: "string" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  const opts = { repo: null, issue: null };
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      if (token.value !== undefined) {
        throw parseError(`unknown argument: ${token.rawName}=${token.value}`);
      }
      showHelp();
    }
    if (token.name === "repo" || token.name === "issue") {
      opts[token.name] = requireTokenValue(token, parseError);
      continue;
    }
    if (matchJqOutputToken(token, opts, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  return opts;
}

async function main() {
  const rawOpts = parseCliArgs(process.argv.slice(2));
  if (!rawOpts.repo || !rawOpts.issue) {
    process.stderr.write(
      JSON.stringify({ ok: false, error: "--repo and --issue required" }) + "\n"
    );
    process.exitCode = 1;
    return;
  }
  const repo = rawOpts.repo;
  const issue = rawOpts.issue;
  let rawState = "";
  let prContext = null;
  try {
    const issueJson = ghSync(
      ["issue", "view", String(issue), "--repo", repo, "--json", "state,title", "--jq", ".state"],
      { encoding: "utf8" }
    ).trim();
    rawState = issueJson;
    try {
      const prJson = ghSync(
        ["pr", "list", "--repo", repo, "--search", `${issue} in:body`, "--state", "open", "--json", "number,state,headRefName", "--jq", ".[0]"],
        { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }
      ).trim();
      if (prJson) prContext = JSON.parse(prJson);
    } catch {
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      JSON.stringify({ ok: false, error: `gh command failed: ${message}` }) + "\n"
    );
    process.exitCode = 1;
    return;
  }
  const result = interpretTrackerLoopState({ trackerState: rawState, prContext });
  process.exitCode = emitResult(result, { jq: rawOpts.jq, silent: rawOpts.silent, fields: rawOpts.fields });
}
const isDirectRun =
  process.argv[1] && process.argv[1].includes("detect-tracker-first-loop-state.mjs");
if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`${formatCliError(err, { usage: USAGE })}\n`);
    process.exitCode = 1;
  });
}
export { main };
