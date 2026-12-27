/** One pull request on Octokit, with the fields of `gh pr view --json`. */

import { getPullRequestRollup } from "./ci-reads.ts";
import type { GitHubClient } from "./client.ts";
import { need, PR_FIELDS, prSelection, mapPr } from "./pr-fields.ts";
import type { RepoTarget } from "./rest-reads.ts";

const ROLLUP = "statusCheckRollup";

/** True for a field that `getPullRequest` reads. */
export const isPrViewField = (name: string): boolean => name === ROLLUP || Object.hasOwn(PR_FIELDS, name);

export async function getPullRequest(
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
  // `gh` reads every page of the closing issues; a cut list would read as "closes nothing more".
  const selection = prSelection(selected).replace("closingIssuesReferences(first:100){", "closingIssuesReferences(first:100){pageInfo{hasNextPage} ");
  const query = `query PullRequestView($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){pullRequest(number:$pr){${selection}}}}`;
  const data: any = await client.graphql(query, { owner, name: repo, pr });
  const node = need(need(data, "repository"), "pullRequest");
  if (rollupHead !== undefined && need(node, "headRefOid") !== rollupHead) {
    throw new Error(`The head of pull request #${pr} moved during the read. Run the command again.`);
  }
  if (plain.includes("closingIssuesReferences") && need(need(need(node, "closingIssuesReferences"), "pageInfo"), "hasNextPage") !== false) {
    throw new Error(`Pull request #${pr} closes more than 100 issues; this read holds the first 100 only.`);
  }
  return { ...mapPr(node, plain), ...rollup };
}
