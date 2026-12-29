/** One pull request on Octokit, with the fields of `gh pr view --json`. */

import { getPullRequestRollup, ROLLUP_SELECTION, rollupContexts, rollupRow } from "./ci-reads.ts";
import type { GitHubClient } from "./client.ts";
import { need, PAGED_FIELDS, PR_FIELDS, prSelection, mapPr } from "./pr-fields.ts";
import { allNodes, type RepoTarget } from "./rest-reads.ts";

const ROLLUP = "statusCheckRollup";

/** True for a field that `getPullRequest` reads. */
export const isPrViewField = (name: string): boolean =>
  name === ROLLUP || Object.hasOwn(PR_FIELDS, name) || Object.hasOwn(PAGED_FIELDS, name);

/** All pages of the comments or reviews of one pull request. */
async function readPaged(client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }, name: keyof typeof PAGED_FIELDS) {
  const field = PAGED_FIELDS[name];
  const query = `query PullRequestView($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){${field.select}}}}`;
  const nodes = await allNodes(async (after) => {
    const data: any = await client.graphql(query, { owner, name: repo, pr, after });
    return need(need(need(data, "repository"), "pullRequest"), name);
  }, name);
  return field.map({ nodes });
}

export async function getPullRequest(
  client: GitHubClient,
  { owner, repo, pr, fields }: RepoTarget & { pr: number; fields: string[] },
): Promise<Record<string, unknown>> {
  const names = fields.filter((name): name is keyof typeof PAGED_FIELDS => Object.hasOwn(PAGED_FIELDS, name));
  const rest = fields.filter((name) => !Object.hasOwn(PAGED_FIELDS, name));
  const out = rest.length === 0 ? {} : await readPlain(client, { owner, repo, pr, fields: rest });
  for (const name of names) out[name] = await readPaged(client, { owner, repo, pr }, name);
  return out;
}

const GATE_PLAIN_FIELDS = ["number", "state", "isDraft", "headRefOid", "baseRefName", "mergeable", "mergeStateStatus", "body", "title", "closingIssuesReferences"];
const FILES_SELECTION = "files(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{path additions deletions}}";

/**
 * The facts of the gate detector: the plain fields, `reviews`, `files` and `statusCheckRollup`, in the shape of
 * `gh pr view --json`. One query reads all first pages, so they belong to one head. A later page that answers
 * another head is an error.
 */
export async function getPullRequestGateFacts(client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }): Promise<Record<string, unknown>> {
  const variables = { owner, name: repo, pr };
  const read = async (operation: string, selection: string, after: string | null): Promise<any> => {
    const query = `query ${operation}($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){${selection}}}}`;
    const data: any = await client.graphql(query, { ...variables, after });
    return need(need(data, "repository"), "pullRequest");
  };
  const reviews = PAGED_FIELDS.reviews;
  const node = await read("PullRequestGateFacts", [prSelection(GATE_PLAIN_FIELDS), reviews.select, FILES_SELECTION, ROLLUP_SELECTION].join(" "), null);
  refuseCutClosingReferences(node, pr);
  const all = (noun: string, selection: string, pick: (pull: any) => any) => allNodes(async (after) => {
    if (after === null) return pick(node);
    const page = await read("PullRequestGateFactsPage", `headRefOid ${selection}`, after);
    if (need(page, "headRefOid") !== node.headRefOid) throw new Error(`The head of pull request #${pr} moved during the read. Run the command again.`);
    return pick(page);
  }, noun);
  return {
    ...mapPr(node, GATE_PLAIN_FIELDS),
    reviews: reviews.map!({ nodes: await all("reviews", reviews.select!, (pull) => need(pull, "reviews")) }),
    files: await all("files", FILES_SELECTION, (pull) => need(pull, "files")),
    statusCheckRollup: (await all("checks", ROLLUP_SELECTION, rollupContexts)).map(rollupRow),
  };
}

// `gh` reads every page of the closing issues; a cut list would read as "closes nothing more".
function refuseCutClosingReferences(node: any, pr: number): void {
  if (need(need(need(node, "closingIssuesReferences"), "pageInfo"), "hasNextPage") !== false) {
    throw new Error(`Pull request #${pr} closes more than 100 issues; this read holds the first 100 only. Remove closing references from the pull request until at most 100 remain, then run the command again.`);
  }
}

async function readPlain(
  client: GitHubClient,
  { owner, repo, pr, fields }: RepoTarget & { pr: number; fields: string[] },
): Promise<Record<string, unknown>> {
  let plain = fields;
  let rollup: Record<string, unknown> = {};
  let rollupHead: string | undefined;
  if (fields.includes(ROLLUP)) {
    // The head comes from the rollup read, so the checks always belong to the head they are reported with.
    plain = fields.filter((name) => name !== ROLLUP && name !== "headRefOid");
    const read = await getPullRequestRollup(client, { owner, repo, pr });
    rollupHead = read.headRefOid;
    rollup = { [ROLLUP]: read.statusCheckRollup, ...(fields.includes("headRefOid") && { headRefOid: rollupHead }) };
  }
  if (plain.length === 0) return rollup;
  // The second query names its head too, so the other fields cannot come from a later one.
  const selected = rollupHead === undefined ? plain : [...plain, "headRefOid"];
  const query = `query PullRequestView($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){${prSelection(selected)}}}}`;
  const data: any = await client.graphql(query, { owner, name: repo, pr });
  const node = need(need(data, "repository"), "pullRequest");
  if (rollupHead !== undefined && need(node, "headRefOid") !== rollupHead) {
    throw new Error(`The head of pull request #${pr} moved during the read. Run the command again.`);
  }
  if (plain.includes("closingIssuesReferences")) refuseCutClosingReferences(node, pr);
  return { ...mapPr(node, plain), ...rollup };
}
