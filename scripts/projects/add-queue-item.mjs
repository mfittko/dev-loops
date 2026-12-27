#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { runChild as _runChild, requireTokenValue } from "../_cli-primitives.mjs";
import { resolveProjectSelector, applyDevloopsBoard } from "./_resolve-project.mjs";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { loadStateColumnMap, LOGICAL_COLUMN, nonSuccessBoardColumn } from "@dev-loops/core/loop/queue-board-sync";
import { runPickupRefinementGate } from "@dev-loops/core/loop/issue-refinement-artifact";
import { ghGraphql } from "@dev-loops/core/github/gh";
import { assertIssuePromotable, editIssue } from "@dev-loops/core/github/issue-ops";
import { OWNERSHIP_STATE } from "@dev-loops/core/github/ownership-helpers";
import { placeInNextUp, contentLabelNames } from "@dev-loops/core/projects/next-up-placement";
import { resolvePriorities } from "@dev-loops/core/config";
import { readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import {
  validateProjectsRepo,
  extractStatus,
  assertOnlyNotFoundErrors,
  resolveProjectItem,
  resolveBoardProject,
  resolveStatusColumn,
  classifyQueueExitCode,
} from "@dev-loops/core/projects/projects-access";

const USAGE = `Usage: dev-loops queue add --repo <owner/name> [--project <number|id>] --item <number>
       dev-loops project add … (back-compat alias for "queue add")

Add an existing issue or PR to a GitHub Projects V2 board.

Options:
  --repo <owner/name>         Required. Repository containing the issue/PR.
  --project <number|id>       Project number (integer) or node ID. When omitted,
                              resolved from the .devloops tracker.board
                              number / title.
  --item <number>             Required. Issue or PR number to add.
  --column <name>             Initial Status column (default: "Backlog").
  --status <name>             Back-compat alias for --column.
  --next-up                   Land the item directly in the configured next_up
                              column (the normative pickup queue; "Next Up" by
                              default, honors queue.statusColumns.next_up). Sugar
                              for --column <that column>; cannot be combined with
                              a conflicting --column/--status.
  --auto                      Headless mode. When an issue targets the pickup
                              (next_up) column without the full refinement
                              matrix (Acceptance criteria checklist + DoD
                              checklist + explicit Non-goals, or a linked
                              refinement doc), or whose spec changed after its
                              latest grill (spec_changed_since_grill), divert it to the
                              non-pickup park column instead of failing. Without --auto,
                              the same case throws
                              MISSING_REFINEMENT_ARTIFACT.
  --help, -h                  Show this help.

Output (stdout):
  JSON: { ok: true, item: { itemId, issueNumber, prNumber, status, alreadyPresent },
          refinement? }
  When already present in a DIFFERENT column than requested, item also carries
  { moved: false, currentColumn, requestedColumn } — the add stays an idempotent
  no-op (use "queue move" to relocate), but signals the ignored column request.
  A present card with no Status gets the requested Status and reports
  alreadyPresent: true; a present card with a Status is never moved.
  placement (present only when the Status was written into the pickup column):
    { ok: true, afterId } once placed by priority label (level P0 first, then P1 to P3,
    then none; labels from the .devloops priorities key; arrival order inside a priority), or { ok: false, reason, recovery } when the board read
    or position write failed. The Status write stands on failure; run "queue reorder".
  refinement (present only when the pickup-column gate ran): either
    { refined: true } or, on a headless --auto divert,
    { refined: false, diverted: true, requestedColumn, parkedColumn, reason, missing }.

${JQ_OUTPUT_USAGE}

Exit codes:
  0 — success (or no-op when already present with a Status)
  1 — usage or argument error
  2 — GitHub API error / invalid --jq filter / malformed .devloops (CONFIG_ERROR)
  3 — project, field, column, or issue/PR not found
  4 — issue targets the pickup column without a refinement artifact, or whose
      spec changed after its latest grill (spec_changed_since_grill)
      (MISSING_REFINEMENT_ARTIFACT; interactive only, --auto diverts instead),
      or is assigned to another human (ASSIGNED_TO_OTHER; also under --auto)
`.trim();

function parseCliArgs(argv) {
  const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });
  const args = {};
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      project: { type: "string" },
      item: { type: "string" },
      column: { type: "string" },
      status: { type: "string" },
      "next-up": { type: "boolean" },
      auto: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  for (const token of tokens) {
    if (token.kind === "positional") {
      throw Object.assign(new Error(`Unexpected argument: ${token.value}`), { code: "INVALID_ARGS", usage: USAGE });
    }
    if (token.kind !== "option") {
      continue;
    }
    switch (token.name) {
      case "help":
        if (token.value !== undefined) {
          throw Object.assign(new Error(`Unknown flag: ${token.rawName}=${token.value}`), { code: "INVALID_ARGS", usage: USAGE });
        }
        args.help = true;
        break;
      case "repo":
        args.repo = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "project":
        args.project = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "item": {
        const raw = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        const val = Number(raw);
        if (!Number.isInteger(val) || val < 1) {
          throw Object.assign(
            new Error(`--item must be a positive integer, got "${raw}"`),
            { code: "INVALID_ITEM" },
          );
        }
        args.item = val;
        break;
      }
      case "column":
        args.column = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "status":
        // Back-compat alias for --column. Kept separate so a
        // conflicting `--column X --status Y` is rejected rather than silently
        // resolved by argv order.
        args.status = requireTokenValue(token, parseError, { flagPattern: /^-/u });
        break;
      case "next-up":
        if (token.value !== undefined) {
          throw Object.assign(new Error(`Unknown flag: ${token.rawName}=${token.value}`), { code: "INVALID_ARGS", usage: USAGE });
        }
        args.nextUp = true;
        break;
      case "auto":
        if (token.value !== undefined) {
          throw Object.assign(new Error(`Unknown flag: ${token.rawName}=${token.value}`), { code: "INVALID_ARGS", usage: USAGE });
        }
        args.auto = true;
        break;
      default: {
        if (matchJqOutputToken(token, args, (t) => requireTokenValue(t, parseError, { flagPattern: /^-/u }))) break;
        throw Object.assign(new Error(`Unknown flag: ${token.rawName}`), { code: "INVALID_ARGS", usage: USAGE });
      }
    }
  }
  return args;
}

// ── GraphQL fragments ────────────────────────────────────────────────────

// Resolve an issue or PR's GraphQL node ID by number
const RESOLVE_CONTENT_NODE_ID = [
  "query($owner:String!, $repo:String!, $number:Int!) {",
  "  repository(owner:$owner, name:$repo) {",
  "    issueOrPullRequest(number:$number) {",
  "      ... on Issue { id __typename labels(first:50) { nodes { name } } }",
  "      ... on PullRequest { id __typename labels(first:50) { nodes { name } } }",
  "    }",
  "  }",
  "}"
].join("\n");

const ADD_PROJECT_ITEM = [
  "mutation($projectId:ID!, $contentId:ID!) {",
  "  addProjectV2ItemById(input:{projectId:$projectId, contentId:$contentId}) {",
  "    item {",
  "      id",
  "    }",
  "  }",
  "}"
].join("\n");

const UPDATE_ITEM_FIELD = [
  "mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!, $optionId:String!) {",
  "  updateProjectV2ItemFieldValue(input:{projectId:$projectId, itemId:$itemId, fieldId:$fieldId, value:{singleSelectOptionId:$optionId}}) {",
  "    projectV2Item {",
  "      id",
  "    }",
  "  }",
  "}"
].join("\n");

// ── Main logic ──────────────────────────────────────────────────────────

async function main(args, { env = process.env, runChild, cwd = process.cwd() } = {}) {
  const child = runChild ?? _runChild;
  const repo = validateProjectsRepo(args.repo);
  const [owner, repoName] = repo.split("/");
  const selector = resolveProjectSelector(args);
  const itemNumber = args.item;
  if (!Number.isInteger(itemNumber) || itemNumber < 1) {
    throw Object.assign(new Error("--item is required and must be a positive integer"), { code: "INVALID_ITEM" });
  }
  if (args.column != null && args.status != null && args.column.trim() !== args.status.trim()) {
    throw Object.assign(
      new Error(`Conflicting --column ("${args.column}") and --status ("${args.status}") — pass only one (prefer --column).`),
      { code: "INVALID_ARGS", usage: USAGE },
    );
  }
  // --next-up is sugar for --column <resolved next_up display name> (the
  // normative pickup queue), resolved through the SAME statusColumns
  // mapping board-sync uses so a renamed Next Up column agrees with
  // an explicit --column of the same configured name.
  const { columnNames, error: configError } = loadStateColumnMap(cwd);
  const nextUpColumn = columnNames[LOGICAL_COLUMN.NEXT_UP];
  const explicitColumn = args.column ?? args.status ?? null;
  // Fail CLOSED on a malformed `.devloops` for the pickup column: the default priority labels could
  // misplace the card. An unparseable file hides a renamed pickup column, so this covers only
  // --next-up and the default name "Next Up". It runs before the flag comparison below, which would
  // otherwise report that fallback name as a conflict.
  if (configError && (args.nextUp || explicitColumn?.trim() === nextUpColumn)) {
    throw Object.assign(
      new Error(`could not resolve next_up column (config read/parse error: ${configError})`),
      { code: "CONFIG_ERROR" },
    );
  }
  if (args.nextUp && explicitColumn != null && explicitColumn.trim() !== nextUpColumn) {
    throw Object.assign(
      new Error(`Conflicting --next-up and --column/--status ("${explicitColumn}") — pass only one.`),
      { code: "INVALID_ARGS", usage: USAGE },
    );
  }
  const targetStatus = (args.nextUp ? nextUpColumn : (explicitColumn ?? "Backlog")).trim();
  if (!targetStatus) {
    throw Object.assign(new Error("--column must not be empty"), { code: "INVALID_STATUS" });
  }
  // Refuses a malformed `priorities` key before any write into the pickup column.
  const priorities = targetStatus === nextUpColumn ? resolvePriorities(readDevloopsSettings(cwd).priorities) : undefined;

  // 1. Resolve the project, its Status field and the target column
  const project = await resolveBoardProject({ owner, selector, env, runChild: child });
  const { statusField, option: targetOption } = await resolveStatusColumn({ project, column: targetStatus, env, runChild: child });

  // 2. Check if the item is already on the board, from the item's own projectItems
  // (not the whole-board listing, which lags and pages by board position).
  let existing = null;
  try {
    existing = await resolveProjectItem({
      projectId: project.id,
      projectTitle: project.title,
      repo,
      itemRef: { kind: "number", value: itemNumber },
      env,
      runChild: child,
    });
  } catch (err) {
    // ITEM_NOT_FOUND, or a GRAPHQL_ERROR made only of FORBIDDEN errors (other
    // boards the token cannot read), means "not present". Any other GraphQL error
    // is unverified: rethrow, since the add below would move a present item.
    const onlyForbidden = err?.code === "GRAPHQL_ERROR" && err.errors?.length > 0 && err.errors.every((e) => e?.type === "FORBIDDEN");
    if (err?.code !== "ITEM_NOT_FOUND" && !onlyForbidden) throw err;
  }

  // A present card with a Status is never moved; one with none falls through
  // to set the requested Status (skipping the add).
  if (existing && extractStatus(existing) !== null) {
    const existingStatus = extractStatus(existing);
    let issueNumber = null;
    let prNumber = null;
    if (existing.content) {
      if (existing.content.__typename === "Issue") issueNumber = existing.content.number;
      else prNumber = existing.content.number;
    }
    // Stay an idempotent no-op (never move an already-present item — that is
    // `queue move`'s job), but when the requested column differs from where the
    // item actually sits, surface an explicit moved:false signal so callers
    // detect the ignored request instead of silently assuming placement.
    const differentColumn = existingStatus !== null && existingStatus !== targetStatus;
    return {
      ok: true,
      item: {
        itemId: existing.id,
        issueNumber,
        prNumber,
        status: existingStatus,
        alreadyPresent: true,
        ...(differentColumn
          ? { moved: false, currentColumn: existingStatus, requestedColumn: targetStatus }
          : {}),
      },
    };
  }

  // 5. Resolve content node ID (issue or PR)
  const contentPayload = await ghGraphql(RESOLVE_CONTENT_NODE_ID, {
    owner,
    repo: repoName,
    number: itemNumber,
  }, env, child, { allowErrors: true });
  assertOnlyNotFoundErrors(contentPayload);
  const repoData = contentPayload?.data?.repository;
  const fullResult = repoData?.issueOrPullRequest;
  if (!fullResult) {
    throw Object.assign(
      new Error(`Issue or PR #${itemNumber} not found in "${repo}"`),
      { code: "CONTENT_NOT_FOUND" },
    );
  }

  const labels = contentLabelNames({ content: fullResult });
  let contentId = fullResult.id;
  let issueNumber = fullResult.__typename === "Issue" ? itemNumber : null;
  let prNumber = fullResult.__typename === "PullRequest" ? itemNumber : null;

  // 5b. Refinement-artifact gate: shift the draft-gate check
  // LEFT to enqueue time so an un-refined issue never lands in the Next Up
  // pickup column. Scoped to issues (not PRs) targeting the pickup column —
  // create-pr.mjs auto-enqueues PRs into In Progress, which never trips this.
  let refinement;
  let effectiveTargetOption = targetOption;
  let effectiveTargetStatus = targetStatus;
  if (issueNumber !== null && targetStatus === nextUpColumn) {
    const decision = await runPickupRefinementGate({ issueNumber, repo, env, runChild: child, auto: !!args.auto, repoRoot: cwd });
    // QUEUE-NEXT-UP-OWNERSHIP: refuse another human's issue before any divert or
    // write. Claim an unassigned issue only when it lands in the pickup column.
    const ownership = await assertIssuePromotable({ issueNumber, repo, env, runChild: child });
    if (ownership === OWNERSHIP_STATE.UNASSIGNED && decision.action !== "divert") {
      await editIssue({ repo, issue: issueNumber, addAssignees: ["@me"] }, { env, run: child });
    }
    if (decision.action === "divert") {
      const parkedColumn = nonSuccessBoardColumn(cwd);
      if (parkedColumn === nextUpColumn) {
        // A non-success park column equal to the pickup column would divert the
        // un-refined item straight back into Next Up, defeating the gate. Fail
        // closed on that misconfiguration rather than parking into pickup.
        throw Object.assign(
          new Error(`Park column "${parkedColumn}" (queue.nonSuccessStatus) is the pickup column; cannot divert an un-refined item into Next Up.`),
          { code: "INVALID_STATUS" },
        );
      }
      const parkedOption = statusField.options.find((o) => o.name === parkedColumn);
      if (!parkedOption) {
        const available = statusField.options.map((o) => o.name).join(", ");
        throw Object.assign(
          new Error(`Park column "${parkedColumn}" (queue.nonSuccessStatus) not found in Status field. Available: ${available}`),
          { code: "COLUMN_NOT_FOUND" },
        );
      }
      effectiveTargetOption = parkedOption;
      effectiveTargetStatus = parkedColumn;
      refinement = {
        refined: false,
        diverted: true,
        requestedColumn: nextUpColumn,
        parkedColumn,
        reason: decision.reason,
        missing: decision.missing,
      };
    } else {
      refinement = { refined: true };
    }
  }

  // 6. Add item to project
  const addPayload = existing ? null : await ghGraphql(ADD_PROJECT_ITEM, {
    projectId: project.id,
    contentId,
  }, env, child);

  const newItem = existing ?? addPayload?.data?.addProjectV2ItemById?.item;
  if (!newItem) {
    throw Object.assign(new Error("Failed to add item to project"), { code: "MUTATION_FAILED" });
  }

  // 7. Set initial Status
  const updatePayload = await ghGraphql(UPDATE_ITEM_FIELD, {
    projectId: project.id,
    itemId: newItem.id,
    fieldId: statusField.id,
    optionId: effectiveTargetOption.id,
  }, env, child, { rawFields: ["optionId"] });

  const updated = updatePayload?.data?.updateProjectV2ItemFieldValue?.projectV2Item;
  if (!updated) {
    throw Object.assign(new Error("Failed to set initial Status on new item"), { code: "MUTATION_FAILED" });
  }

  // QUEUE-NEXT-UP-PRIORITY-ORDER: place the card by priority. The Status write stands on failure.
  const placement = effectiveTargetStatus === nextUpColumn
    ? await placeInNextUp({ projectId: project.id, itemId: newItem.id, repo, nextUpColumn, labels, priorities, env, runChild: child })
    : null;

  return {
    ok: true,
    item: {
      itemId: newItem.id,
      issueNumber,
      prNumber,
      status: effectiveTargetStatus,
      alreadyPresent: Boolean(existing),
    },
    ...(refinement ? { refinement } : {}),
    ...(placement ? { placement } : {}),
  };
}

// ── CLI entrypoint ──────────────────────────────────────────────────────

async function runCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, cwd = process.cwd(), runChild } = {}) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    stdout.write(USAGE);
    return;
  }
  const outputError = preflightFieldsSpec(args.fields, { jq: args.jq, silent: args.silent, stderr }) ?? preflightJqFilter(args.jq, { stderr });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }

  // Resolve the board from .devloops when --project is absent.
  applyDevloopsBoard(args, cwd);

  try {
    const result = await main(args, { env, runChild, cwd });
    process.exitCode = emitResult(result, { jq: args.jq, silent: args.silent, fields: args.fields, stdout, stderr });
  } catch (err) {
    stderr.write(JSON.stringify({ ok: false, error: err.message, code: err.code ?? "UNKNOWN" }) + "\n");
    process.exitCode = classifyQueueExitCode(err);
  }
}

if (isDirectCliRun(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(JSON.stringify({ ok: false, error: error.message, code: error.code ?? "UNKNOWN" }) + "\n");
    process.exitCode = 2;
  });
}

export { main, parseCliArgs, runCli };
