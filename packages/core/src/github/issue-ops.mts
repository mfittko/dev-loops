import { assertGhSuccess, runChild as defaultRunChild } from "../cli/primitives.mts";
import { assertWritableBody, NO_OVERRIDE_BODY_REMEDY, postIssueComment, resolveBodyOrFile, type WriteRuntime } from "./issue-writes.mts";
import { parseJsonText } from "./review-threads.mts";
import { parseRepoSlug, repoSlugEquals } from "./repo-slug.mts";
import { guardCommentBodyNoIssuePrIds } from "./comment-id-guard.mts";
import { extractLoneRefsIssue } from "./closing-ref-guard.mts";
import { assertGithubWriteStubbedInTestMode } from "./test-mode-write-guard.mts";
import { classifyOwnership, ownershipNeedsViewerLogin, OWNERSHIP_STATE } from "./ownership-helpers.mts";
import { readIssueList } from "./issue-reads.mts";
import type { Runtime } from "./issue-reads.mts";

type RunChild = typeof defaultRunChild;

interface GhRunDeps {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: RunChild;
}

interface LinkedPrNode {
  eventType: string;
  eventCreatedAt: string;
  pr: any;
}

interface LinkedPrCandidate {
  prNumber: number;
  prUrl: string | null;
  eventType: string;
  eventCreatedAt: string | null;
  createdAtMs: number;
}

export { open as openRepo, viewIssue, readSubIssues, VIEW_ISSUE_DEFAULT_FIELDS, ISSUE_PARENT_QUERY, buildIssueParentGhArgs } from "./issue-reads.mts";
export { createIssue, editIssue, assertWritableBody, NO_OVERRIDE_BODY_REMEDY, postIssueComment, updateIssueComment, addSubIssue, reorderSubIssue } from "./issue-writes.mts";

/**
 * Core `gh issue` operations, extracted from the thin CLI wrappers under
 * `scripts/github/*.mjs` (view/create/edit/comment/list-issue,
 * detect-linked-issue-pr) so the CLI scripts and core callers share one
 * implementation of the reads and of gh-command construction. The CLI scripts keep their own
 * arg parsing/USAGE/runCli. `./issue-reads.mts` owns the view and list reads and
 * `./issue-writes.mts` the create, edit and comment writes; this
 * module re-exports the create, edit and comment-edit writes, wraps the comment
 * post in `commentIssue` with the reference guard, normalizes the list, and owns
 * the linked-PR and ownership reads. Mirrors the
 * existing `../projects/move-queue-item.mts` /
 * `../projects/list-queue-items.mts` split (core logic + thin CLI wrapper).
 */

/** A coordinator unit is one closing issue; with several, `selected` must name one of them. */
export function selectPrClosingIssue(pr: any, selected?: number) {
  const numbers = [...new Set<number>((pr?.closingIssuesReferences ?? [])
    .map((issue: any) => issue?.number).filter((number: number) => Number.isInteger(number) && number > 0))]
    .sort((a, b) => a - b);
  if (numbers.length > 1) {
    // cast: `includes` only compares, so an absent `selected` matches no number
    if (numbers.includes(selected as number)) return selected;
    const error: Error & { recovery?: string } = new Error(`PR has multiple closing issues; choose one coordinator unit: ${numbers.map((number) => `#${number}`).join(", ")}`);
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
export function keepSameRepoClosingRefs(pr: any, repo: string) {
  if (!Array.isArray(pr?.closingIssuesReferences)) return pr;
  return { ...pr, closingIssuesReferences: pr.closingIssuesReferences.filter((ref: any) => !ref?.repository
    || repoSlugEquals(`${ref.repository.owner?.login}/${ref.repository.name}`, repo)) };
}

/** The parent issue number from the full GraphQL response when the parent lives in `repo`, else null. */
export function parseIssueParent(response: any, repo: string) {
  const node = response?.data?.repository?.issue?.parent;
  return Number.isInteger(node?.number) && node.number > 0 && repoSlugEquals(node.repository?.nameWithOwner, repo) ? node.number : null;
}

// ── comment-issue ───────────────────────────────────────────────────────

export function resolveCommentBody(options: { body?: string; bodyFile?: string }) {
  return resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, emptyBodyRemedy: NO_OVERRIDE_BODY_REMEDY });
}

export async function commentIssue(options: any, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue comment", { env });
  // `body` is the text; a caller that takes a file reads it first with resolveCommentBody.
  const { body } = options;
  if (typeof body !== "string") throw new Error("issue comment needs a body text");
  assertWritableBody(body, "--body", false, NO_OVERRIDE_BODY_REMEDY);
  // ISSUE/PR-ID GUARD (#1731): a generated comment body must never emit a raw
  // issue/PR id (fail-closed unless explicitly allowlisted). `allowedRefs` is
  // the ONLY sanctioned escape for a deliberate cross-reference, threaded from
  // the generic CLI writers' --allowed-refs option.
  guardCommentBodyNoIssuePrIds(body, { ref: "issue comment body", allowedRefs: options.allowedRefs, standingAuthorization: options.standingAuthorization === true });
  const { comment: _row, ...result } = await postIssueComment({ repo: options.repo, issue: options.issue, body }, { env, run, client, signal });
  return result;
}

// ── list-issues ─────────────────────────────────────────────────────────

// Returns a well-typed issue, or null if the gh entry is missing/invalid in
// any required field.
export function normalizeIssue(raw: any) {
  if (!Number.isInteger(raw?.number) || typeof raw?.title !== "string" || typeof raw?.state !== "string") {
    return null;
  }
  return {
    number: raw.number,
    title: raw.title,
    // gh reports issue state UPPERCASE (OPEN/CLOSED); normalize to lowercase.
    state: raw.state.toLowerCase(),
    labels: Array.isArray(raw?.labels)
      ? raw.labels.map((l: any) => (typeof l?.name === "string" ? l.name : null)).filter((n: string | null) => n !== null)
      : [],
  };
}

export async function listIssues(options: Parameters<typeof readIssueList>[0], runtime: Runtime = {}) {
  const entries = await readIssueList(options, runtime);
  return { ok: true, issues: entries.map(normalizeIssue).filter((issue) => issue !== null) };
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

function buildLinkedPrQueryArgs({ owner, name, issue, after }: { owner: string; name: string; issue: number; after: string | null }) {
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

function readLinkedPrTimelineConnection(payload: any) {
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

function normalizeLinkedPrNode(node: any): LinkedPrNode | null {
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

function compareStableStrings(left: string, right: string) {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function normalizeRepoSlugForComparison(repo: unknown) {
  return typeof repo === "string" ? repo.trim().toLowerCase() : "";
}

function normalizeSameRepoCandidate(candidate: LinkedPrNode, repo: string, wantedState: string): LinkedPrCandidate | null {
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

export function selectLinkedIssuePr(candidates: LinkedPrCandidate[]) {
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

export async function detectLinkedIssuePr({ repo, issue }: { repo: string; issue: number }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild }: GhRunDeps = {}) {
  const { owner, name } = parseRepoSlug(repo);
  const candidates: LinkedPrCandidate[] = [];
  const closedUnmergedCandidates: LinkedPrCandidate[] = [];
  let after: string | null = null;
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

function buildLinkedPrBatchQueryArgs({ owner, name, issues }: { owner: string; name: string; issues: number[] }) {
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
export async function detectLinkedIssuePrs({ repo, issues }: { repo: string; issues: number[] }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild }: GhRunDeps = {}) {
  const { owner, name } = parseRepoSlug(repo);
  const result = new Map<number, number | null>();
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
      const candidates: LinkedPrCandidate[] = [];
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
export async function fetchAssignees(target: { kind: string; number: number | string }, repo: string, { env, runChild }: { env?: NodeJS.ProcessEnv; runChild: RunChild }) {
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

export async function resolveViewerLogin({ env, runChild }: { env?: NodeJS.ProcessEnv; runChild: RunChild }) {
  const result = await runChild("gh", ["api", "user"], env);
  if (result.code !== 0) {
    throw new Error(
      `Unable to resolve the current GitHub viewer login (gh api user failed: ${result.stderr.trim() || `exit code ${result.code}`}); cannot verify or claim single-contributor ownership — fail closed. Check \`gh auth status\` and retry.`,
    );
  }
  let login;
  try {
    login = JSON.parse(result.stdout)?.login;
  } catch (err: any) {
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
export async function assertIssuePromotable({ issueNumber, repo, env, runChild }: { issueNumber: number; repo: string; env?: NodeJS.ProcessEnv; runChild: RunChild }) {
  const assignees = await fetchAssignees({ kind: "issue", number: issueNumber }, repo, { env, runChild });
  if (assignees.some((a: any) => typeof a?.login !== "string" || a.login.length === 0)) {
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
