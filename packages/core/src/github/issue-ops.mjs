import { readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { assertGhSuccess, resolveBodyOrFile, runChild as defaultRunChild } from "../cli/primitives.mjs";
import { parseJsonText } from "./review-threads.mjs";
import { parseRepoSlug, repoSlugEquals } from "./repo-slug.mjs";
import { guardCommentBodyNoIssuePrIds } from "./comment-id-guard.mjs";
import { extractLoneRefsIssue } from "./closing-ref-guard.mjs";
import { assertGithubWriteStubbedInTestMode } from "./test-mode-write-guard.mjs";
import { classifyOwnership, ownershipNeedsViewerLogin, OWNERSHIP_STATE } from "./ownership-helpers.mjs";
// Not loop/cli-command.mjs: release scripts load this file before any install, and it reaches yaml and zod.
import { isClaudeHarness } from "../loop/run-context.mjs";

/**
 * Core `gh issue` operations, extracted from the thin CLI wrappers under
 * `scripts/github/*.mjs` (view/create/edit/comment/list-issue,
 * detect-linked-issue-pr) so both the CLI scripts and the GitHub tracker
 * adapter (`../tracker/github-adapter.mjs`) call one implementation instead
 * of duplicating gh-command construction. The CLI scripts keep their own
 * arg parsing/USAGE/runCli; this module owns the actual `gh` calls and output
 * shaping. Mirrors the existing `../projects/move-queue-item.mjs` /
 * `../projects/list-queue-items.mjs` split (core logic + thin CLI wrapper).
 */

const ISSUE_URL_NUMBER_PATTERN = /\/issues\/(\d+)(?:\D|$)/u;

/** A coordinator unit is one closing issue; with several, `selected` must name one of them. */
export function selectPrClosingIssue(pr, selected) {
  const numbers = [...new Set((pr?.closingIssuesReferences ?? [])
    .map((issue) => issue?.number).filter((number) => Number.isInteger(number) && number > 0))]
    .sort((a, b) => a - b);
  if (numbers.length > 1) {
    if (numbers.includes(selected)) return selected;
    const error = new Error(`PR has multiple closing issues; choose one coordinator unit: ${numbers.map((number) => `#${number}`).join(", ")}`);
    error.recovery = `dev-loops loop startup --issue ${numbers[0]}`;
    throw error;
  }
  if (numbers.length === 1) return numbers[0];
  // No closing link: a lone `Refs #N [slice: <id>]` line with no closing keyword names the unit, like the draft gate's linked-issue reader.
  return extractLoneRefsIssue(typeof pr?.body === "string" ? pr.body : "");
}

/**
 * The PR with only the closing references in `repo`. A reference with no repository facts counts as local.
 * A reference whose repository lacks an owner login or a name cannot match `repo` and counts as foreign.
 */
export function keepSameRepoClosingRefs(pr, repo) {
  if (!Array.isArray(pr?.closingIssuesReferences)) return pr;
  return { ...pr, closingIssuesReferences: pr.closingIssuesReferences.filter((ref) => !ref?.repository
    || repoSlugEquals(`${ref.repository.owner?.login}/${ref.repository.name}`, repo)) };
}

export const ISSUE_PARENT_QUERY = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){parent{number repository{nameWithOwner}}}}}";

/**
 * gh args for one read of an issue's sub-issue parent; `gh issue view --json` has no parent field.
 * No `--jq`: gh prints empty output for a null parent, which is not JSON.
 */
export function buildIssueParentGhArgs({ repo, number }) {
  const { owner, name } = parseRepoSlug(repo);
  return [
    "api", "graphql",
    "-f", `query=${ISSUE_PARENT_QUERY}`,
    "-f", `owner=${owner}`,
    "-f", `name=${name}`,
    "-F", `number=${number}`,
  ];
}

/** The parent issue number from the full GraphQL response when the parent lives in `repo`, else null. */
export function parseIssueParent(response, repo) {
  const node = response?.data?.repository?.issue?.parent;
  return Number.isInteger(node?.number) && node.number > 0 && repoSlugEquals(node.repository?.nameWithOwner, repo) ? node.number : null;
}

// ── view-issue ──────────────────────────────────────────────────────────

export const VIEW_ISSUE_DEFAULT_FIELDS = "number,title,body,state,author,labels,url,createdAt,updatedAt";

export async function viewIssue(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  const fields = options.fields ?? VIEW_ISSUE_DEFAULT_FIELDS;
  const result = await run(
    ghCommand,
    ["issue", "view", String(options.issue), "--repo", options.repo, "--json", fields],
    env,
  );
  assertGhSuccess(result, "gh issue view");
  const issue = parseJsonText(result.stdout, { label: "gh issue view" });
  if (issue === null || typeof issue !== "object" || Array.isArray(issue)) {
    throw new Error("gh issue view did not return a JSON object");
  }
  return { ok: true, issue };
}

// ── create-issue ────────────────────────────────────────────────────────

// Build the `gh issue create` args. A --body-file path is forwarded straight
// to gh so large bodies avoid command-length limits.
export function buildCreateArgs(options) {
  const args = ["issue", "create", "--repo", options.repo, "--title", options.title];
  if (options.body !== undefined) {
    args.push("--body", options.body);
  } else {
    args.push("--body-file", options.bodyFile);
  }
  if (options.milestone !== undefined) {
    args.push("--milestone", options.milestone);
  }
  for (const l of options.labels ?? []) {
    args.push("--label", l);
  }
  for (const u of options.assignees ?? []) {
    args.push("--assignee", u);
  }
  return args;
}

// Reject a --body-file path that does not RESOLVE (following symlinks) to a
// regular file. The CLI layer's literal-string rejections (`-`, `/dev/stdin`,
// `/dev/fd/N`, ...) only catch known stdin-device spellings; a symlink to one
// of those devices (or to /dev/null, a FIFO, etc.) dodges that regex yet still
// reads as empty/non-file when `gh` re-reads the same path with stdin ignored.
// `statSync` follows symlinks, so this closes that gap regardless of path shape.
function assertRegularFilePath(path) {
  if (!statSync(path).isFile()) {
    throw new Error(`--body-file must be a regular file: ${path}`);
  }
}

// Read (for validation only — the actual gh call still forwards the path, see
// buildCreateArgs) and reject a --body-file that isn't a regular file or whose
// content is empty/whitespace-only. This is the real guard behind the CLI's
// stdin-device rejection: `gh` is spawned with stdin ignored, so it re-reads
// the same path fresh — this validates what gh will actually see, not just the
// path's literal spelling.
export async function resolveCreateBody(options) {
  if (options.bodyFile === undefined) return options.body;
  assertRegularFilePath(options.bodyFile);
  return await readFile(options.bodyFile, "utf8");
}

/** The bases of a filing (ARTIFACT-TRIAGE-START-ORDER). Only `issue create` passes one, after the checks of that basis. */
export const FILING_BASES = Object.freeze(["finding", "operator", "epic", "recurring"]);

export async function createIssue(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  if (!FILING_BASES.includes(options.basis)) {
    const launcher = isClaudeHarness(env) ? "dev-loops-run --repo-root <checkout> " : "node <dev-loops-package-root>/";
    const command = `${launcher}cli/index.mjs issue create --repo <owner/name> --draft <path>`;
    throw Object.assign(new Error(`an issue is filed only through the filing command (ARTIFACT-TRIAGE-START-ORDER): \`${command}\``), { recovery: `save the draft as JSON {title, body, milestone?}, then run \`${command}\`` });
  }
  assertGithubWriteStubbedInTestMode(run, "issue create", { env });
  const body = await resolveCreateBody(options);
  if (typeof body !== "string" || body.trim().length === 0) {
    const source = options.bodyFile !== undefined ? `--body-file ${options.bodyFile}` : "--body";
    throw new Error(`issue body resolved empty from ${source} — refusing to create a bodyless issue`);
  }
  assertWritableBody(body, options.bodyFile !== undefined ? `--body-file ${options.bodyFile}` : "--body", false, NO_OVERRIDE_BODY_REMEDY);
  const args = buildCreateArgs(options);
  const result = await run(ghCommand, args, env);
  assertGhSuccess(result, "gh issue create");
  // gh prints the created issue URL to stdout.
  const url = (result.stdout ?? "").trim();
  const match = ISSUE_URL_NUMBER_PATTERN.exec(url);
  if (!match) {
    throw new Error(`gh issue create returned no parseable issue URL: ${url || "<empty>"}`);
  }
  return { ok: true, issueNumber: Number(match[1]), url };
}

// ── edit-issue ──────────────────────────────────────────────────────────

export function resolveEditBody(options) {
  return resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody });
}

/** The `null`-refusal recovery of a writer that has no `--allow-empty-body` flag. */
export const NO_OVERRIDE_BODY_REMEDY = " Fix the body source and retry.";

// A body that is empty or only `null` is the signature of a failed read written
// back (an unextracted `--jq` result). Refuse it unless the caller opts in.
export function assertWritableBody(body, source, allowEmptyBody = false, remedy = " Pass --allow-empty-body to write it anyway.") {
  if (allowEmptyBody) return;
  if (body.trim().length === 0) throw new Error(`${source} is empty`);
  if (body.trim() === "null") {
    throw new Error(`${source} is only \`null\`; a failed read written back would wipe the body.${remedy}`);
  }
}

// Build the `gh issue edit` args and the parallel `edited` list (which fields
// were touched) so callers get a stable summary without re-reading the issue.
export async function buildEditArgs(options) {
  const args = ["issue", "edit", String(options.issue), "--repo", options.repo];
  const edited = [];
  if (options.title !== undefined) {
    args.push("--title", options.title);
    edited.push("title");
  }
  const body = await resolveEditBody(options);
  if (body !== undefined) {
    if (options.bodyFile !== undefined && options.bodyFile !== "-") {
      args.push("--body-file", options.bodyFile);
    } else {
      args.push("--body", body);
    }
    edited.push("body");
  }
  for (const u of options.addAssignees ?? []) {
    args.push("--add-assignee", u);
  }
  if ((options.addAssignees ?? []).length > 0) edited.push("add-assignee");
  for (const u of options.removeAssignees ?? []) {
    args.push("--remove-assignee", u);
  }
  if ((options.removeAssignees ?? []).length > 0) edited.push("remove-assignee");
  for (const l of options.addLabels ?? []) {
    args.push("--add-label", l);
  }
  if ((options.addLabels ?? []).length > 0) edited.push("add-label");
  for (const l of options.removeLabels ?? []) {
    args.push("--remove-label", l);
  }
  if ((options.removeLabels ?? []).length > 0) edited.push("remove-label");
  if (options.milestone !== undefined) {
    args.push("--milestone", options.milestone);
    edited.push("milestone");
  }
  return { args, edited };
}

// gh's own --reason values are space-separated ("not planned"), but the
// CLI-facing flag value stays the underscore form (`not_planned`) since it's
// stable and shell-friendly without quoting; map it here at the gh-args
// boundary rather than changing the public flag value.
const REASON_ARG_BY_CLI_VALUE = { not_planned: "not planned" };

// Build the `gh issue close`/`gh issue reopen` args for a --state change. Kept
// as a separate `gh` call from `gh issue edit` — that command has no --state
// flag, so a state change is its own invocation, run after the edit call.
export function buildStateChangeArgs(options) {
  if (options.state === "closed") {
    const args = ["issue", "close", String(options.issue), "--repo", options.repo];
    if (options.reason !== undefined) {
      args.push("--reason", REASON_ARG_BY_CLI_VALUE[options.reason] ?? options.reason);
    }
    return args;
  }
  if (options.state !== "open") {
    // Fail closed: this is an exported seam, so an unexpected state must never
    // silently degrade into a reopen.
    throw new Error(`invalid state ${JSON.stringify(options.state)} — expected "open" or "closed"`);
  }
  return ["issue", "reopen", String(options.issue), "--repo", options.repo];
}

export async function editIssue(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue edit/close", { env });
  const { args, edited } = await buildEditArgs(options);
  // Skip the edit call entirely when --state is the only change requested —
  // `gh issue edit` with no field flags errors ("no changed fields").
  if (edited.length > 0) {
    assertGhSuccess(await run(ghCommand, args, env), "gh issue edit");
  }
  if (options.state !== undefined) {
    const stateArgs = buildStateChangeArgs(options);
    const result = await run(ghCommand, stateArgs, env);
    try {
      assertGhSuccess(result, `gh issue ${options.state === "closed" ? "close" : "reopen"}`);
    } catch (error) {
      // Surface the edits that DID land before the state change failed, so a
      // caller (or a human reading the error) knows the field edits are not
      // rolled back — only the state change itself failed.
      const landed = edited.length > 0 ? ` after edits were applied: ${edited.join(", ")}` : "";
      throw new Error(`state change failed${landed} — ${error.message}`);
    }
    edited.push("state");
  }
  return { ok: true, repo: options.repo, issue: options.issue, edited };
}

// ── comment-issue ───────────────────────────────────────────────────────

export function resolveCommentBody(options) {
  return resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, emptyBodyRemedy: NO_OVERRIDE_BODY_REMEDY });
}

export async function commentIssue(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue comment", { env });
  const body = await resolveCommentBody(options);
  // ISSUE/PR-ID GUARD (#1731): a generated comment body must never emit a raw
  // issue/PR id (fail-closed unless explicitly allowlisted). `allowedRefs` is
  // the ONLY sanctioned escape for a deliberate cross-reference, threaded from
  // the generic CLI writers' --allowed-refs option.
  guardCommentBodyNoIssuePrIds(body, { ref: "issue comment body", allowedRefs: options.allowedRefs, standingAuthorization: options.standingAuthorization === true });
  const result = await run(
    ghCommand,
    ["issue", "comment", String(options.issue), "--repo", options.repo, "--body", body],
    env,
  );
  assertGhSuccess(result, "gh issue comment");
  const commentUrl = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .pop() ?? null;
  if (commentUrl === null || !/^https?:\/\//u.test(commentUrl)) {
    throw new Error(`gh issue comment did not return a comment URL (got: ${result.stdout.trim() || "<empty>"})`);
  }
  return { ok: true, repo: options.repo, issue: options.issue, commentUrl };
}

// ── list-issues ─────────────────────────────────────────────────────────

// Returns a well-typed issue, or null if the gh entry is missing/invalid in
// any required field.
export function normalizeIssue(raw) {
  if (!Number.isInteger(raw?.number) || typeof raw?.title !== "string" || typeof raw?.state !== "string") {
    return null;
  }
  return {
    number: raw.number,
    title: raw.title,
    // gh reports issue state UPPERCASE (OPEN/CLOSED); normalize to lowercase.
    state: raw.state.toLowerCase(),
    labels: Array.isArray(raw?.labels)
      ? raw.labels.map((l) => (typeof l?.name === "string" ? l.name : null)).filter((n) => n !== null)
      : [],
  };
}

export async function listIssues(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  const args = [
    "issue",
    "list",
    "--repo",
    options.repo,
    "--state",
    options.state ?? "open",
    "--limit",
    String(options.limit ?? 30),
    "--json",
    options.closedAt ? "number,title,state,labels,closedAt" : "number,title,state,labels",
  ];
  for (const label of options.labels ?? []) {
    args.push("--label", label);
  }
  // `--search` narrows the result set to gh's own full-text search (title,
  // body, comments) rather than the bare paged listing — needed by a caller
  // that must find one specific issue by title without trusting that it falls
  // within the default 30-issue page.
  if (typeof options.search === "string" && options.search.length > 0) {
    args.push("--search", options.search);
  }
  const result = await run(ghCommand, args, env);
  assertGhSuccess(result, "gh issue list");
  const payload = parseJsonText(result.stdout, { label: "gh issue list" });
  if (!Array.isArray(payload)) {
    throw new Error("gh issue list did not return a JSON array");
  }
  const issues = payload.map(normalizeIssue).filter((issue) => issue !== null);
  if (!options.closedAt) return { ok: true, issues };
  // `returned` is the raw row count: a caller that needs a complete list compares it with its limit and with `issues`.
  const closedAt = new Map(payload.map((raw) => [raw?.number, raw?.closedAt]));
  return { ok: true, returned: payload.length, issues: issues.map((issue) => ({ ...issue, closedAt: closedAt.get(issue.number) ?? null })) };
}

// ── detect-linked-issue-pr ──────────────────────────────────────────────

const LINKED_PR_NODES_LINES = [
  "        nodes {",
  "          __typename",
  "          ... on ConnectedEvent {",
  "            createdAt",
  "            subject {",
  "              __typename",
  "              ... on PullRequest {",
  "                number",
  "                state",
  "                url",
  "                repository { nameWithOwner }",
  "              }",
  "            }",
  "          }",
  "          ... on CrossReferencedEvent {",
  "            createdAt",
  "            willCloseTarget",
  "            source {",
  "              __typename",
  "              ... on PullRequest {",
  "                number",
  "                state",
  "                url",
  "                repository { nameWithOwner }",
  "              }",
  "            }",
  "          }",
  "        }",
];

export const LINKED_ISSUE_PR_QUERY = [
  "query($owner:String!, $name:String!, $issue:Int!, $after:String) {",
  "  repository(owner:$owner, name:$name) {",
  "    issue(number:$issue) {",
  "      timelineItems(first:100, after:$after, itemTypes:[CONNECTED_EVENT, CROSS_REFERENCED_EVENT]) {",
  "        pageInfo {",
  "          hasNextPage",
  "          endCursor",
  "        }",
  ...LINKED_PR_NODES_LINES,
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

function buildLinkedPrQueryArgs({ owner, name, issue, after }) {
  const args = [
    "api",
    "graphql",
    "--field",
    `owner=${owner}`,
    "--field",
    `name=${name}`,
    "-F",
    `issue=${issue}`,
    "--field",
    `query=${LINKED_ISSUE_PR_QUERY}`,
  ];
  if (typeof after === "string" && after.length > 0) {
    args.push("--field", `after=${after}`);
  }
  return args;
}

function readLinkedPrTimelineConnection(payload) {
  const connection = payload?.data?.repository?.issue?.timelineItems;
  if (!connection || typeof connection !== "object") {
    throw new Error("Invalid linked-PR GraphQL payload: missing data.repository.issue.timelineItems");
  }
  const nodes = Array.isArray(connection.nodes) ? connection.nodes : [];
  const pageInfo = connection.pageInfo ?? {};
  return {
    nodes,
    hasNextPage: Boolean(pageInfo.hasNextPage),
    endCursor: typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null,
  };
}

function normalizeLinkedPrNode(node) {
  if (!node || typeof node !== "object") {
    return null;
  }
  if (node.__typename === "ConnectedEvent") {
    return {
      eventType: "CONNECTED_EVENT",
      eventCreatedAt: node.createdAt,
      pr: node.subject,
    };
  }
  if (node.__typename === "CrossReferencedEvent") {
    // Only a cross-reference that will CLOSE this issue owns its board status.
    // A bare body-mention (willCloseTarget:false, e.g. "part of #X") must not
    // create board-ownership linkage (#1130).
    if (node.willCloseTarget !== true) {
      return null;
    }
    return {
      eventType: "CROSS_REFERENCED_EVENT",
      eventCreatedAt: node.createdAt,
      pr: node.source,
    };
  }
  return null;
}

function compareStableStrings(left, right) {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function normalizeRepoSlugForComparison(repo) {
  return typeof repo === "string" ? repo.trim().toLowerCase() : "";
}

function normalizeSameRepoCandidate(candidate, repo, wantedState) {
  const pr = candidate?.pr;
  const number = pr?.number;
  const state = pr?.state;
  const url = pr?.url;
  const nameWithOwner = pr?.repository?.nameWithOwner;
  if (!Number.isInteger(number) || number <= 0) {
    return null;
  }
  if (
    state !== wantedState
    || normalizeRepoSlugForComparison(nameWithOwner) !== normalizeRepoSlugForComparison(repo)
  ) {
    return null;
  }
  const createdAtMs = Date.parse(candidate.eventCreatedAt);
  if (!Number.isFinite(createdAtMs)) {
    return null;
  }
  return {
    prNumber: number,
    prUrl: typeof url === "string" ? url : null,
    eventType: candidate.eventType,
    eventCreatedAt: typeof candidate.eventCreatedAt === "string" ? candidate.eventCreatedAt : null,
    createdAtMs,
  };
}

export function selectLinkedIssuePr(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }
  const sorted = [...candidates].sort((left, right) => {
    const leftPriority = left.eventType === "CONNECTED_EVENT" ? 0 : 1;
    const rightPriority = right.eventType === "CONNECTED_EVENT" ? 0 : 1;
    if (leftPriority !== rightPriority) {
      return leftPriority - rightPriority;
    }
    if (left.createdAtMs !== right.createdAtMs) {
      return right.createdAtMs - left.createdAtMs;
    }
    if (left.prNumber !== right.prNumber) {
      return right.prNumber - left.prNumber;
    }
    return compareStableStrings(String(left.prUrl ?? ""), String(right.prUrl ?? ""));
  });
  return sorted[0] ?? null;
}

export async function detectLinkedIssuePr({ repo, issue }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const { owner, name } = parseRepoSlug(repo);
  const candidates = [];
  const closedUnmergedCandidates = [];
  let after = null;
  while (true) {
    const result = await runChild(
      ghCommand,
      buildLinkedPrQueryArgs({ owner, name, issue, after }),
      env,
    );
    assertGhSuccess(result);
    const payload = parseJsonText(result.stdout);
    const { nodes, hasNextPage, endCursor } = readLinkedPrTimelineConnection(payload);
    for (const node of nodes) {
      const normalizedNode = normalizeLinkedPrNode(node);
      if (!normalizedNode) {
        continue;
      }
      const normalizedCandidate = normalizeSameRepoCandidate(normalizedNode, repo, "OPEN");
      if (normalizedCandidate) {
        candidates.push(normalizedCandidate);
      }
      const closedUnmergedCandidate = normalizeSameRepoCandidate(normalizedNode, repo, "CLOSED");
      if (closedUnmergedCandidate) {
        closedUnmergedCandidates.push(closedUnmergedCandidate);
      }
    }
    if (!hasNextPage) {
      break;
    }
    if (!endCursor) {
      throw new Error("Invalid linked-PR GraphQL payload: pageInfo.hasNextPage is true but endCursor is missing");
    }
    after = endCursor;
  }
  const selected = selectLinkedIssuePr(candidates);
  const selectedClosedUnmerged = selectLinkedIssuePr(closedUnmergedCandidates);
  if (!selected) {
    return {
      ok: true,
      repo,
      issue,
      hasOpenLinkedPr: false,
      prNumber: null,
      prUrl: null,
      hasPriorClosedUnmergedPr: selectedClosedUnmerged !== null,
      priorClosedUnmergedPrNumber: selectedClosedUnmerged?.prNumber ?? null,
      priorClosedUnmergedPrUrl: selectedClosedUnmerged?.prUrl ?? null,
    };
  }
  return {
    ok: true,
    repo,
    issue,
    hasOpenLinkedPr: true,
    prNumber: selected.prNumber,
    prUrl: selected.prUrl,
    selection: {
      eventType: selected.eventType,
      eventCreatedAt: selected.eventCreatedAt,
    },
  };
}

const LINKED_PR_BATCH_CHUNK = 50;

function buildLinkedPrBatchQueryArgs({ owner, name, issues }) {
  const aliases = issues.map((n) => [
    `  i${n}: issue(number:${n}) {`,
    "    timelineItems(first:100, itemTypes:[CONNECTED_EVENT, CROSS_REFERENCED_EVENT]) {",
    "      pageInfo { hasNextPage }",
    ...LINKED_PR_NODES_LINES,
    "    }",
    "  }",
  ].join("\n"));
  const query = ["query($owner:String!, $name:String!) {", "  repository(owner:$owner, name:$name) {", ...aliases, "  }", "}"].join("\n");
  return ["api", "graphql", "--field", `owner=${owner}`, "--field", `name=${name}`, "--field", `query=${query}`];
}

// Batched detectLinkedIssuePr: one aliased query per 50 issues. Returns Map<issue, selected open PR number | null>.
// An errored alias, or a chunk whose stdout carries no `data`, leaves those issues out of the map.
export async function detectLinkedIssuePrs({ repo, issues }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const { owner, name } = parseRepoSlug(repo);
  const result = new Map();
  const validIssues = [...new Set(issues.filter((n) => Number.isInteger(n) && n > 0))];
  for (let start = 0; start < validIssues.length; start += LINKED_PR_BATCH_CHUNK) {
    const chunk = validIssues.slice(start, start + LINKED_PR_BATCH_CHUNK);
    let payload;
    try {
      const out = await runChild(ghCommand, buildLinkedPrBatchQueryArgs({ owner, name, issues: chunk }), env);
      // gh exits non-zero when one alias errors, but stdout still carries the partial `data`.
      payload = parseJsonText(out.stdout);
    } catch {
      continue;
    }
    const repository = payload?.data?.repository;
    if (!repository || typeof repository !== "object") continue;
    for (const n of chunk) {
      const connection = repository[`i${n}`]?.timelineItems;
      if (!connection) continue;
      if (connection.pageInfo?.hasNextPage) {
        try {
          result.set(n, (await detectLinkedIssuePr({ repo, issue: n }, { env, ghCommand, runChild })).prNumber);
        } catch {
          // Leave this issue out of the map: it stays inert.
        }
        continue;
      }
      const candidates = [];
      for (const node of Array.isArray(connection.nodes) ? connection.nodes : []) {
        const normalized = normalizeLinkedPrNode(node);
        const candidate = normalized && normalizeSameRepoCandidate(normalized, repo, "OPEN");
        if (candidate) candidates.push(candidate);
      }
      result.set(n, selectLinkedIssuePr(candidates)?.prNumber ?? null);
    }
  }
  return result;
}

// ── single-contributor ownership reads ─────────────────────────────────

// Fetch the target's current assignees via `gh`. The viewer login is resolved
// separately and only when a non-copilot assignee is present, keeping the
// copilot/empty cases immune to viewer-login resolution failures.
export async function fetchAssignees(target, repo, { env, runChild }) {
  const viewArgs = target.kind === "pr" ? ["pr", "view"] : ["issue", "view"];
  const result = await runChild("gh", [...viewArgs, String(target.number), "--repo", repo, "--json", "assignees"], env);
  if (result.code !== 0) {
    throw new Error(`gh ${viewArgs.join(" ")} ${target.number} failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
  }
  const payload = JSON.parse(result.stdout);
  if (!Array.isArray(payload?.assignees)) {
    throw new Error(`gh ${viewArgs.join(" ")} ${target.number} returned no assignees array; cannot verify ownership — fail closed.`);
  }
  return payload.assignees;
}

export async function resolveViewerLogin({ env, runChild }) {
  const result = await runChild("gh", ["api", "user"], env);
  if (result.code !== 0) {
    throw new Error(
      `Unable to resolve the current GitHub viewer login (gh api user failed: ${result.stderr.trim() || `exit code ${result.code}`}); cannot verify or claim single-contributor ownership — fail closed. Check \`gh auth status\` and retry.`,
    );
  }
  let login;
  try {
    login = JSON.parse(result.stdout)?.login;
  } catch (err) {
    throw new Error(`Unable to parse gh api user output while resolving the viewer login: ${err.message}`);
  }
  if (typeof login !== "string" || login.length === 0) {
    throw new Error("gh api user returned no login; cannot verify or claim single-contributor ownership — fail closed.");
  }
  return login;
}

/**
 * QUEUE-NEXT-UP-OWNERSHIP: read an issue's assignees before it enters the
 * pickup column. Throws `ASSIGNED_TO_OTHER` when another human is assigned
 * (alone or alongside the viewer); otherwise returns the ownership state so
 * the caller can claim an `unassigned` issue. A `copilot-swe-agent` assignee
 * classifies the issue as Copilot-owned also when a human is co-assigned, as
 * in the startup ownership gate: no refusal and no viewer login read.
 */
export async function assertIssuePromotable({ issueNumber, repo, env, runChild }) {
  const assignees = await fetchAssignees({ kind: "issue", number: issueNumber }, repo, { env, runChild });
  if (assignees.some((a) => typeof a?.login !== "string" || a.login.length === 0)) {
    throw new Error(`QUEUE-NEXT-UP-OWNERSHIP: issue #${issueNumber} has assignees without a login; cannot verify ownership — fail closed.`);
  }
  const viewerLogin = ownershipNeedsViewerLogin(assignees) ? await resolveViewerLogin({ env, runChild }) : null;
  const ownership = classifyOwnership(assignees, viewerLogin);
  if (ownership.state === OWNERSHIP_STATE.ASSIGNED_TO_OTHER) {
    throw Object.assign(
      new Error(
        `QUEUE-NEXT-UP-OWNERSHIP: issue #${issueNumber} is assigned to ${ownership.foreignLogins.join(", ")}; the loop does not move another contributor's issue into the pickup column. Ask the assignee to unassign the issue, or review its PR with \`dev-loops loop startup --pr <pr> --review\`.`,
      ),
      { code: "ASSIGNED_TO_OTHER" },
    );
  }
  return ownership.state;
}
