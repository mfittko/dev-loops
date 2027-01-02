// ARTIFACT-TRIAGE-START-ORDER: the verdict and start-confirmation comments of an issue and the one answer whether it may start automatically.
import { PRIORITY_LEVELS, labelToLevel } from "../config/config.mts";
import { buildStartQuestion, OPERATOR_YES_OPTIONS_TEXT } from "../github/ask-merge-approval.mjs";
import { isTrustedGraphqlComment } from "../github/comment-trust.mts";
import { assertGhSuccess, runChild } from "../cli/primitives.mts";
import { parseRepoSlug } from "../github/repo-slug.mts";
import { parseJsonText } from "../github/review-threads.mts";

export const TRIAGE_DECISIONS = Object.freeze(["accept", "refuse", "duplicate"]);

export interface TriageVerdict {
  decision: string;
  level: string | null;
  execution: string;
  reason: string;
}

type IssueNumber = number | string;

// The marker is the first line of the comment; a quoted marker is no verdict.
const VERDICT_MARKER_RE = /^<!-- dev-loops:triage-verdict issue=([1-9]\d*) decision=(accept|refuse|duplicate) level=(P[0-3]|none) execution=([\w-]+) -->\r?(?:\n|$)/;

export const buildTriageMarker = ({ issue, decision, level, execution }: { issue: IssueNumber; decision: string; level: string | null | undefined; execution: string }) =>
  `<!-- dev-loops:triage-verdict issue=${issue} decision=${decision} level=${level ?? "none"} execution=${execution} -->`;

/** The verdict a comment body records for `issue`, or null. An `accept` without a level is none. */
export function parseTriageVerdict(body: unknown, issue: IssueNumber): TriageVerdict | null {
  const text = String(body ?? "");
  const match = VERDICT_MARKER_RE.exec(text);
  if (!match || Number(match[1]) !== Number(issue)) return null;
  // cast: a match holds all four groups.
  const [, , decision, level, execution] = match as unknown as string[];
  if (decision === "accept" && level === "none") return null;
  return { decision: decision!, level: level === "none" ? null : level!, execution: execution!, reason: /^Reason: (.*)$/m.exec(text)?.[1]?.trim() ?? "" };
}

// `gh issue view --json comments` drops the author type, which the trust check needs for a bot.
const TRIAGE_COMMENTS_QUERY = "query TriageComments($owner:String!,$name:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$name){issue(number:$number){comments(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{body createdAt viewerDidAuthor authorAssociation author{login __typename}}}}}}";

/** gh args that read all comment pages of an issue; parse the output with `parseTriageComments`. */
export function buildTriageCommentsGhArgs({ repo, issue }: { repo: string; issue: IssueNumber }) {
  const { owner, name } = parseRepoSlug(repo);
  return ["api", "graphql", "--paginate", "--slurp", "-f", `query=${TRIAGE_COMMENTS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${issue}`];
}

/** The comment nodes of the slurped pages. An incomplete read throws, because the oldest verdict counts. */
export function parseTriageComments(pages: any): any[] {
  const connections: any[] = Array.isArray(pages) ? pages.map((page) => page?.data?.repository?.issue?.comments) : [];
  if (connections.length === 0 || !connections.every((connection) => Array.isArray(connection?.nodes)) || connections.at(-1).pageInfo?.hasNextPage !== false) {
    throw new Error("gh returned an incomplete read of the issue comments");
  }
  return connections.flatMap((connection) => connection.nodes);
}

export async function readTriageComments({ repo, issue }: { repo: string; issue: IssueNumber }, { env = process.env, run = runChild }: { env?: NodeJS.ProcessEnv; run?: typeof runChild } = {}) {
  const result = await run("gh", buildTriageCommentsGhArgs({ repo, issue }), env);
  assertGhSuccess(result, "gh api graphql");
  return parseTriageComments(parseJsonText(result.stdout, { label: "gh api graphql" }));
}

/** The oldest verdict of a trusted author among the comment nodes (GATE-REVIEW-COMMENT-TRUST). */
export function findTriageVerdict(comments: any[] | null | undefined, issue: IssueNumber): TriageVerdict | null {
  const found = (comments ?? []).filter((comment) => isTrustedGraphqlComment(comment))
    .map((comment) => ({ at: String(comment.createdAt ?? ""), verdict: parseTriageVerdict(comment.body, issue) }))
    .filter((entry) => entry.verdict !== null);
  found.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return found[0]?.verdict ?? null;
}

// The marker is the first line of the comment, as in the verdict comment.
export const buildStartConfirmationMarker = (issue: IssueNumber) => `<!-- dev-loops:operator-confirmation target=issue-${issue} action=start -->`;

/** True when a comment of a trusted author (GATE-REVIEW-COMMENT-TRUST) records the operator's start confirmation of `issue`. */
export function hasStartConfirmation(comments: any[] | null | undefined, issue: IssueNumber) {
  const marker = buildStartConfirmationMarker(issue);
  return (comments ?? []).some((comment) => isTrustedGraphqlComment(comment) && String(comment.body ?? "").split(/\r?\n/, 1)[0] === marker);
}

/** The recovery of a start that needs the operator yes. `command` is the rendered `issue triage --confirm` call of this issue. */
export function startConfirmationRecovery({ harness, repo, issue, command }: { harness: string; repo: string; issue: IssueNumber; command: string }) {
  const ask = `Ask the operator \`${buildStartQuestion({ repo, issue })}\` with ${OPERATOR_YES_OPTIONS_TEXT}, as the only question of its call.`;
  return harness === "claude"
    ? `${ask} Ask it in an interactive session, then run \`${command}\`. When the operator already answered \`Yes\` and the hook reported nothing, update the main checkout or the plugin before you ask once more.`
    : `${ask} Then write the answer file ({"question", "option": "Yes", "answer"}) and run \`${command} --operator-answer-file <path>\`.`;
}

/**
 * `answer` is `priority_p3`, `triage_needed`, `triage_refused` or `eligible`; the first matching row wins, and a
 * start confirmation (`confirmed`) is the first row. `labels` are label names, `priorities` the resolved level-to-label
 * map. `labelLevel` is P3 when any label says P3, else the highest level a label names, else null.
 */
export function decideTriageEligibility({ labels = [], verdict = null, priorities, confirmed = false }: { labels?: string[]; verdict?: Partial<TriageVerdict> | null; priorities?: Parameters<typeof labelToLevel>[1]; confirmed?: boolean }) {
  const levels = labels.map((label) => labelToLevel(label, priorities)).filter(Boolean);
  const labelLevel = levels.includes("P3") ? "P3" : PRIORITY_LEVELS.find((level) => levels.includes(level)) ?? null;
  const answer = confirmed ? "eligible"
    : labelLevel === "P3" || verdict?.level === "P3" ? "priority_p3"
      : !verdict ? "triage_needed"
        : verdict.decision !== "accept" ? "triage_refused" : "eligible";
  return { answer, labelLevel };
}
