#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  formatCliError,
  isDirectCliRun,
  parseJsonText,
  parseReviewThreads,
  parseUnresolvedThreadBodies,
  readInput,
} from "../_core-helpers.mjs";
import { parseArgs } from "node:util";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { readReviewThreads, REVIEW_THREADS_QUERY } from "@dev-loops/core/github/pr-reads";
import { isGhBinaryMissing, restGraphqlJson } from "./_gh-rest-fallback.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";
export { REVIEW_THREADS_QUERY };
const HELP = `Usage: capture-review-threads.mjs [--input <path> | --repo <owner/name> --pr <number>] [--unresolved --bodies] [--output <path>]
Capture review threads from a GitHub PR or from a local JSON snapshot.
Modes:
  --input <path>                Read JSON snapshot from file
  (no mode flag)                Read JSON snapshot from stdin
  --repo <owner/name> --pr <n>  Fetch live review threads from GitHub PR
Options:
  --unresolved --bodies
                    Emit the fix-loop working set instead of the full capture:
                    only unresolved threads, each as
                    { threadId, path, line, isOutdated, bodies: [...] } with the
                    thread's trusted comment bodies in thread order (an untrusted
                    comment is dropped from bodies; plus the summary block).
                    Resolved threads are absent, and an unresolved thread with no
                    trusted comment appears in skippedUntrusted, not threads.
                    The two flags are only
                    valid together; the default output shape is unchanged when
                    they are omitted. Canonical loop re-entry read — no
                    post-processing needed beyond --jq '.threads[]'.
                    The output also carries skippedUntrusted (always emitted,
                    an empty array included; list-review-threads omits it when
                    empty): [ { threadId, authors, remedy } ] for unresolved
                    threads with no trusted comment (ADR 0238), with logins and
                    no text. summary adds skippedUntrustedThreads and counts
                    only trusted threads as unresolvedThreads. The default
                    capture adds per-thread untrusted/untrustedAuthors and a
                    per-comment trusted flag; an untrusted comment's body is
                    empty. It also adds pendingDraft (true, present only on a
                    thread of a PENDING review).
  --output <path>   Write JSON output to file in addition to stdout
  --help, -h        Show this help
${JQ_OUTPUT_USAGE}
Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
  3   Comment trust config refused (stderr JSON with a state field)
`;
export function parseCaptureCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      input: { type: "string" },
      output: { type: "string" },
      repo: { type: "string" },
      pr: { type: "string" },
      unresolved: { type: "boolean" },
      bodies: { type: "boolean" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    inputPath: undefined,
    outputPath: undefined,
    repo: undefined,
    pr: undefined,
    unresolved: false,
    bodies: false,
    help: false,
    jq: undefined,
    silent: false,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw new Error(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "input") {
      options.inputPath = requireTokenValue(token);
      continue;
    }
    if (token.name === "output") {
      options.outputPath = requireTokenValue(token);
      continue;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token);
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token));
      continue;
    }
    if (token.name === "unresolved" || token.name === "bodies") {
      if (token.value !== undefined) {
        throw new Error(`${token.rawName} is a bare flag and takes no value (got "${token.value}")`);
      }
      options[token.name] = true;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t))) continue;
    throw new Error(`Unknown argument: ${token.rawName}`);
  }
  if (options.unresolved !== options.bodies) {
    throw new Error("--unresolved and --bodies are only valid together (the working-set view has one shape)");
  }
  const hasLiveArgs = options.repo !== undefined || options.pr !== undefined;
  const hasCompleteLiveArgs = options.repo !== undefined && options.pr !== undefined;
  if (hasLiveArgs && !hasCompleteLiveArgs) {
    throw new Error("Live GitHub capture requires both --repo <owner/name> and --pr <number>");
  }
  if (options.inputPath && hasCompleteLiveArgs) {
    throw new Error("Choose exactly one input source: --input <path>, stdin, or live --repo/--pr");
  }
  return options;
}
// Bounds the pagination walk (10k threads at 100/page). A payload cycling
// cursors or inventing fresh ones forever must fail closed, not loop or grow
// the accumulator without ceiling.
const MAX_REVIEW_THREAD_PAGES = 100;

function readThreadsConnection(payload) {
  const connection = payload?.data?.repository?.pullRequest?.reviewThreads ?? payload?.data?.node?.reviewThreads;
  if (connection && typeof connection === "object" && !Array.isArray(connection)) {
    if (!Array.isArray(connection.nodes)) {
      // nodes: null arrives only alongside a field-level error; fail closed
      // rather than reporting a false-green empty working set.
      throw new Error("Could not find review threads in payload");
    }
    const pageInfo = connection.pageInfo ?? {};
    return {
      nodes: connection.nodes,
      hasNextPage: Boolean(pageInfo.hasNextPage),
      endCursor: typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null,
    };
  }
  // Legacy/snapshot shapes (plain array, { threads }, { reviewThreads } — the
  // same candidates parseReviewThreads accepts): a single page, no pagination.
  const candidates = [payload, payload?.threads, payload?.reviewThreads, payload?.reviewThreads?.nodes];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return { nodes: candidate, hasNextPage: false, endCursor: null };
    }
  }
  throw new Error("Could not find review threads in payload");
}

// Falls back to a direct GraphQL POST (GH_TOKEN/GITHUB_TOKEN) ONLY when spawning
// the `gh` binary itself fails (ENOENT — not on PATH), so a gh-less session can
// still verify review-thread resolution state (#1358). Any other `gh` failure
// (auth, rate limit) surfaces as a real error, unchanged.
//
// Paginates past 100 threads (resolved threads consume the same page budget, so
// the working-set view must walk every page to honor "exactly the unresolved
// threads"). Returns the merged raw thread-node array, which the parsers accept
// directly.
export async function fetchGithubReviewThreadsPayload(
  target,
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {},
) {
  return readReviewThreads(target, {
    query: REVIEW_THREADS_QUERY,
    maxPages: MAX_REVIEW_THREAD_PAGES,
    readPage: readThreadsConnection,
    fallback: { when: isGhBinaryMissing, read: restGraphqlJson },
    env,
    ghCommand,
    runChild,
  });
}
function createSuccessPayload(source, result, outputPath) {
  return {
    ok: true,
    source,
    ...(outputPath ? { outputPath } : {}),
    ...result,
  };
}
async function writeOutputFile(outputPath, payload) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(payload)}\n`, "utf8");
}
export async function runCli(
  argv = process.argv.slice(2),
  {
    stdin = process.stdin,
    stdout = process.stdout,
    env = process.env,
    ghCommand = "gh",
  } = {},
) {
  const options = parseCaptureCliArgs(argv);
  if (options.help) {
    stdout.write(HELP);
    return;
  }
  const parse = options.unresolved ? parseUnresolvedThreadBodies : parseReviewThreads;
  let source;
  let parsed;
  if (options.repo && options.pr !== undefined) {
    source = {
      type: "github",
      repo: options.repo,
      pr: options.pr,
    };
    parsed = parse(await fetchGithubReviewThreadsPayload(
      { repo: options.repo, pr: options.pr },
      { env, ghCommand },
    ));
  } else if (options.inputPath) {
    source = {
      type: "input",
      inputPath: options.inputPath,
    };
    parsed = parse(parseJsonText(await readInput({ inputPath: options.inputPath, stdin })));
  } else {
    source = { type: "stdin" };
    parsed = parse(parseJsonText(await readInput({ stdin })));
  }
  const payload = createSuccessPayload(source, parsed, options.outputPath);
  if (options.outputPath) {
    await writeOutputFile(options.outputPath, payload);
  }
  return emitResult(payload, { jq: options.jq, silent: options.silent, fields: options.fields, stdout });
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseCaptureCliArgs(process.argv.slice(2)).help);
  runCli().then((code) => {
    if (typeof code === "number") {
      process.exitCode = code;
    }
  }).catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
