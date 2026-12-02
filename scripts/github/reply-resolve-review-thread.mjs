#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import process from "node:process";
import { parseArgs } from "node:util";
import { isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { parsePositiveInteger, parseAllowedRefsCsv } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { NO_OVERRIDE_BODY_REMEDY, assertWritableBody } from "@dev-loops/core/github/issue-ops";
import {
  assertFixedReplyShas,
  REPLY_DISPOSITIONS,
  replyAndMaybeResolve,
  validateResolutionMessage,
} from "./_review-thread-mutations.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { formatCliError } from "../_core-helpers.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";

export { hasCommitShaReference } from "./_review-thread-mutations.mjs";

const USAGE = `Usage: dev-loops reply-resolve-review-thread --repo <owner/name> --pr <n> --comment-id <n> --thread-id <id> --body-file <path> --disposition <fixed|deferred|rejected>

Reply to a review thread comment and resolve the thread.

Required:
  --repo <owner/name>      GitHub repository slug
  --pr <n>                 Pull request number
  --comment-id <n>         GraphQL databaseId of the comment to reply to
  --thread-id <id>         GraphQL node ID of the review thread
  --body-file <path>       Path to file containing the reply body text
  --disposition <d>        fixed, deferred or rejected. A fixed reply must contain the full
                           40-character SHA of the fixing commit, contained in the PR head

Optional:
  --allowed-refs <csv>     Explicit allowlist of issue/PR ids a deliberate cross-ref
                           may cite in this reply body (no-ids rule opens this door
                           only for an explicit, deliberate reference)

${JQ_OUTPUT_USAGE}`;

function parseError(message) {
  return Object.assign(new Error(message), { usage: USAGE });
}

function parseCliArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: "string" },
        pr: { type: "string" },
        "comment-id": { type: "string" },
        "thread-id": { type: "string" },
        "body-file": { type: "string" },
        disposition: { type: "string" },
        "allowed-refs": { type: "string" },
        help: { type: "boolean", short: "h" },
        ...JQ_OUTPUT_PARSE_OPTIONS,
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw parseError(err instanceof Error ? err.message : String(err));
  }

  if (values.help) {
    return { help: true };
  }

  if (!values.repo) throw parseError("Missing required option: --repo");
  if (!values.pr) throw parseError("Missing required option: --pr");
  if (!values["comment-id"]) throw parseError("Missing required option: --comment-id");
  if (!values["thread-id"]) throw parseError("Missing required option: --thread-id");
  if (!values["body-file"]) throw parseError("Missing required option: --body-file");
  if (!values.disposition || !REPLY_DISPOSITIONS.includes(values.disposition)) {
    throw parseError(`Missing or invalid required option: --disposition must be one of ${REPLY_DISPOSITIONS.join("|")}`);
  }

  const repoSlug = values.repo;
  parseRepoSlug(repoSlug);
  const pr = parsePositiveInteger(values.pr, "--pr", parseError);
  const commentId = parsePositiveInteger(values["comment-id"], "--comment-id", parseError);

  return {
    repo: repoSlug,
    pr,
    commentId,
    threadId: values["thread-id"],
    bodyFile: values["body-file"],
    disposition: values.disposition,
    allowedRefs: values["allowed-refs"] ? parseAllowedRefsCsv(values["allowed-refs"], "--allowed-refs", parseError) : [],
    jq: values.jq,
    fields: values.fields,
    silent: values.silent === true,
  };
}

async function run(argv) {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  // Reject a syntactically invalid --jq BEFORE the mutation below, so a
  // malformed filter can never reply/resolve the thread then fail
  // (BASE-JQ-OUTPUT-GUARANTEE would otherwise catch it after the fact ->
  // ok:false on a call that already succeeded -> a caller retry double-applies).
  const jqSyntaxError = preflightJqFilter(parsed.jq, { stderr: process.stderr });
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const fieldsError = preflightFieldsSpec(parsed.fields, { jq: parsed.jq, silent: parsed.silent });
  if (fieldsError !== undefined) return fieldsError;

  const { repo: repoSlug, pr, commentId, threadId, bodyFile, allowedRefs, disposition } = parsed;
  const rawBody = await readFile(bodyFile, "utf8");
  if (rawBody.trim().length === 0) throw new Error("--body-file must contain non-empty text");
  assertWritableBody(rawBody, `--body-file ${bodyFile}`, false, NO_OVERRIDE_BODY_REMEDY);
  validateResolutionMessage(rawBody);
  if (disposition === "fixed") {
    await assertFixedReplyShas([rawBody], { repo: repoSlug, pr }, { env: process.env, ghCommand: "gh" });
  }

  const result = await replyAndMaybeResolve(
    { repo: repoSlug, pr, commentId, threadId, body: rawBody, resolve: true, allowedRefs },
    { env: process.env, ghCommand: "gh" },
  );

  return emitResult({
    ok: true, repo: repoSlug, pr, commentId, threadId,
    replyId: result.replyId, replyUrl: result.replyUrl, resolved: true,
  }, { jq: parsed.jq, silent: parsed.silent, fields: parsed.fields });
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseCliArgs(process.argv.slice(2)).help);
  run(process.argv.slice(2)).then(
    (code) => { process.exitCode = typeof code === "number" ? code : 0; },
    (error) => {
      process.stderr.write(`${formatCliError(error)}\n`);
      process.exitCode = 1;
    },
  );
}
