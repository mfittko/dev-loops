// ARTIFACT-TRIAGE-START-ORDER: the verdict and start-confirmation comments of an issue, the one answer whether it may start automatically, and the drafts of a filing.
import { createHash } from "node:crypto";
import { PRIORITY_LEVELS, labelToLevel } from "../config/config.mjs";
import { OPERATOR_YES_OPTIONS_TEXT } from "../github/ask-merge-approval.mjs";
import { isTrustedGraphqlComment } from "../github/comment-trust.mjs";
import { assertGhSuccess, runChild } from "../cli/primitives.mjs";
import { parseRepoSlug } from "../github/repo-slug.mjs";
import { parseJsonText } from "../github/review-threads.mjs";
import { listIssues } from "../github/issue-ops.mjs";

export const TRIAGE_DECISIONS = Object.freeze(["accept", "refuse", "duplicate"]);

// The marker is the first line of the comment; a quoted marker is no verdict.
const VERDICT_MARKER_RE = /^<!-- dev-loops:triage-verdict issue=([1-9]\d*) decision=(accept|refuse|duplicate) level=(P[0-3]|none) execution=([\w-]+) -->\r?(?:\n|$)/;

export const buildTriageMarker = ({ issue, decision, level, execution }) =>
  `<!-- dev-loops:triage-verdict issue=${issue} decision=${decision} level=${level ?? "none"} execution=${execution} -->`;

/** The verdict a comment body records for `issue`, or null. An `accept` without a level is none. */
export function parseTriageVerdict(body, issue) {
  const text = String(body ?? "");
  const match = VERDICT_MARKER_RE.exec(text);
  if (!match || Number(match[1]) !== Number(issue)) return null;
  const [, , decision, level, execution] = match;
  if (decision === "accept" && level === "none") return null;
  return { decision, level: level === "none" ? null : level, execution, reason: /^Reason: (.*)$/m.exec(text)?.[1]?.trim() ?? "" };
}

// `gh issue view --json comments` drops the author type, which the trust check needs for a bot.
const TRIAGE_COMMENTS_QUERY = "query TriageComments($owner:String!,$name:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$name){issue(number:$number){comments(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{body createdAt viewerDidAuthor authorAssociation author{login __typename}}}}}}";

/** gh args that read all comment pages of an issue; parse the output with `parseTriageComments`. */
export function buildTriageCommentsGhArgs({ repo, issue }) {
  const { owner, name } = parseRepoSlug(repo);
  return ["api", "graphql", "--paginate", "--slurp", "-f", `query=${TRIAGE_COMMENTS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${issue}`];
}

/** The comment nodes of the slurped pages. An incomplete read throws, because the oldest verdict counts. */
export function parseTriageComments(pages) {
  const connections = Array.isArray(pages) ? pages.map((page) => page?.data?.repository?.issue?.comments) : [];
  if (connections.length === 0 || !connections.every((connection) => Array.isArray(connection?.nodes)) || connections.at(-1).pageInfo?.hasNextPage !== false) {
    throw new Error("gh returned an incomplete read of the issue comments");
  }
  return connections.flatMap((connection) => connection.nodes);
}

export async function readTriageComments({ repo, issue }, { env = process.env, run = runChild } = {}) {
  const result = await run("gh", buildTriageCommentsGhArgs({ repo, issue }), env);
  assertGhSuccess(result, "gh api graphql");
  return parseTriageComments(parseJsonText(result.stdout, { label: "gh api graphql" }));
}

/** The oldest verdict of a trusted author among the comment nodes (GATE-REVIEW-COMMENT-TRUST). */
export function findTriageVerdict(comments, issue) {
  const found = (comments ?? []).filter((comment) => isTrustedGraphqlComment(comment))
    .map((comment) => ({ at: String(comment.createdAt ?? ""), verdict: parseTriageVerdict(comment.body, issue) }))
    .filter((entry) => entry.verdict !== null);
  found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return found[0]?.verdict ?? null;
}

// The marker is the first line of the comment, as in the verdict comment.
export const buildStartConfirmationMarker = (issue) => `<!-- dev-loops:operator-confirmation target=issue-${issue} action=start -->`;

/** True when a comment of a trusted author (GATE-REVIEW-COMMENT-TRUST) records the operator's start confirmation of `issue`. */
export function hasStartConfirmation(comments, issue) {
  const marker = buildStartConfirmationMarker(issue);
  return (comments ?? []).some((comment) => isTrustedGraphqlComment(comment) && String(comment.body ?? "").split(/\r?\n/, 1)[0] === marker);
}

/** The recovery of a step that needs the operator yes to `question`. `command` is the rendered call that reads the yes. */
export function startConfirmationRecovery({ harness, question, command }) {
  const ask = `Ask the operator \`${question}\` with ${OPERATOR_YES_OPTIONS_TEXT}, as the only question of its call.`;
  return harness === "claude"
    ? `${ask} Ask it in an interactive session, then run \`${command}\`. When the operator already answered \`Yes\` and the hook reported nothing, update the main checkout or the plugin before you ask once more.`
    : `${ask} Then write the answer file ({"question", "option": "Yes", "answer"}) and run \`${command} --operator-answer-file <path>\`.`;
}

/**
 * `answer` is `priority_p3`, `triage_needed`, `triage_refused` or `eligible`; the first matching row wins, and a
 * start confirmation (`confirmed`) is the first row. `labels` are label names, `priorities` the resolved level-to-label
 * map. `labelLevel` is P3 when any label says P3, else the highest level a label names, else null.
 */
export function decideTriageEligibility({ labels = [], verdict = null, priorities, confirmed = false }) {
  const levels = labels.map((label) => labelToLevel(label, priorities)).filter(Boolean);
  const labelLevel = levels.includes("P3") ? "P3" : PRIORITY_LEVELS.find((level) => levels.includes(level)) ?? null;
  const answer = confirmed ? "eligible"
    : labelLevel === "P3" || verdict?.level === "P3" ? "priority_p3"
      : !verdict ? "triage_needed"
        : verdict.decision !== "accept" ? "triage_refused" : "eligible";
  return { answer, labelLevel };
}

// ── filing (The order of filing) ────────────────────────────────────────

/** The first line of the comment of a filing without a verdict, and the yes line below a verdict marker. */
export const FILING_CONFIRMATION_LINE = "Operator confirmation to file this issue.";

const DRAFT_KEYS = ["title", "body", "milestone"];
const SEARCH_LIMIT = 20_000;
const SEARCH_TIMEOUT_MS = 60_000;
const CLOSED_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

/** `{ title, body, milestone }` of a draft file. An unknown key or an unusable value throws. */
export function parseIssueDraft(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("the draft is not valid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("the draft is not a JSON object");
  const unknown = Object.keys(data).filter((key) => !DRAFT_KEYS.includes(key));
  if (unknown.length > 0) throw new Error(`the draft has the unknown key(s) ${unknown.join(", ")}; the allowed keys are ${DRAFT_KEYS.join(", ")}`);
  const filled = (value) => typeof value === "string" && value.trim() !== "";
  const line = (value) => filled(value) && !/[\r\n]/u.test(value);
  if (!line(data.title)) throw new Error('the draft needs a one-line, non-empty string "title"');
  // GitHub refuses a longer title at the creation, after the judge and the yes.
  if ([...data.title.trim()].length > 256) throw new Error('the draft "title" holds at most 256 characters');
  if (!filled(data.body) ||data.body.trim() === "null") throw new Error('the draft needs a non-empty string "body"');
  if ([...data.body].length > 65536) throw new Error('the draft "body" holds at most 65536 characters');
  if (data.milestone !== undefined && !line(data.milestone)) throw new Error('the draft "milestone" is a one-line, non-empty string or is left out');
  return { title: data.title.trim(), body: data.body, milestone: data.milestone?.trim() ?? null };
}

export const draftDigest = ({ title, body, milestone }) => createHash("sha256").update(JSON.stringify([title, body, milestone ?? null])).digest("hex");

/** True when an issue holds the title and the body of a draft. GitHub may change line ends and trailing space. */
export const sameIssueText = (issue, draft) => {
  const norm = (text) => String(text ?? "").replace(/\r\n/gu, "\n").trimEnd();
  return String(issue.title).trim() === draft.title && norm(issue.body) === norm(draft.body);
};

/**
 * Every open issue and every issue closed in the last 90 days. It throws when the read fails, takes more than 60
 * seconds, reaches the limit or holds an unusable row, because an incomplete list can hide a duplicate.
 */
export async function searchFiledIssues({ repo }, { env = process.env, run = runChild, now = Date.now() } = {}) {
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const bounded = async (command, args, childEnv) => {
    const result = await run(command, args, childEnv, undefined, { remainingMs: () => deadline - Date.now() });
    if (result.timedOut) throw new Error(`gh issue list timed out after ${SEARCH_TIMEOUT_MS / 1000}s`);
    return result;
  };
  const { issues, returned } = await listIssues({ repo, state: "all", limit: SEARCH_LIMIT, closedAt: true }, { env, run: bounded });
  if (returned >= SEARCH_LIMIT) throw new Error(`gh issue list returned ${returned} issues, which reaches the limit of the search`);
  if (issues.length !== returned) throw new Error("gh issue list returned an unusable row");
  return issues.filter((issue) => issue.state === "open" || !(Date.parse(issue.closedAt) < now - CLOSED_WINDOW_MS));
}

function titleTokens(title) {
  const subject = title.toLowerCase().trim().replace(/^[a-z]+(?:\([^)]*\))?!?:/, "");
  return new Set(subject.split(/[^a-z0-9]+/).filter((token) => token.length >= 4 && /[a-z]/.test(token)));
}

/** Issues with an equal title, or whose title tokens overlap the draft title (Jaccard >= 0.5). Best match first. */
export function duplicateCandidates(title, issues) {
  const wanted = titleTokens(title);
  return issues
    .map((issue) => {
      const tokens = titleTokens(issue.title);
      const shared = [...wanted].filter((token) => tokens.has(token)).length;
      const equalTitle = issue.title.trim().toLowerCase() === title.trim().toLowerCase();
      const overlap = equalTitle ? 2 : shared === 0 ? 0 : shared / (wanted.size + tokens.size - shared);
      return { number: issue.number, title: issue.title, state: issue.state, equalTitle, overlap };
    })
    .filter((candidate) => candidate.overlap >= 0.5)
    .sort((a, b) => b.overlap - a.overlap || a.number - b.number)
    .map(({ overlap, ...candidate }) => candidate);
}

/**
 * The drafts file of one filing. Its sha256 is its name, so the operator yes binds the content and the level of each
 * draft. Every body line is quoted, so a body cannot pose as another draft.
 */
export function renderDraftsFile({ repo, basis, drafts }) {
  return [
    `# Issue drafts for ${repo}`, "", `Basis: ${basis}`,
    ...drafts.flatMap((draft, index) => [
      "", `## Draft ${index + 1}`, "",
      `Title: ${draft.title}`,
      `Level: ${draft.level ?? "none"}`,
      // A named milestone is quoted, so a milestone named "none" differs from no milestone.
      `Milestone: ${draft.milestone ? JSON.stringify(draft.milestone) : "none"}`,
      "", ...draft.body.split(/\r\n|\r|\n/u).map((line) => `> ${line}`),
    ]),
    "",
  ].join("\n");
}
