/**
 * Raw issue reads. This module imports only the GitHub transport; callers apply dev-loops policy to the result.
 */
import { parseRepoSlug } from "./repo-slug.mts";
import { createGitHubClient, getIssue, listIssues, listSubIssues } from "./ci-issue-transport.mts";

export const ISSUE_PARENT_QUERY = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){parent{number repository{nameWithOwner}}}}}";

/**
 * gh args for one read of an issue's sub-issue parent; `gh issue view --json` has no parent field.
 * No `--jq`: gh prints empty output for a null parent, which is not JSON.
 * The one caller runs synchronously, so this read stays on `gh`.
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

export const VIEW_ISSUE_DEFAULT_FIELDS = "number,title,body,state,author,labels,url,createdAt,updatedAt";

/** @typedef {{ env?: Record<string, string | undefined>, client?: any, signal?: AbortSignal }} Runtime */

/**
 * @param {string} repo
 * @param {Runtime} runtime
 */
export const open = async (repo, { env = process.env, client, signal }) => {
  const { owner, name } = parseRepoSlug(repo);
  return { client: client ?? await createGitHubClient({ env, signal }), target: { owner, repo: name } };
};

/**
 * `signal` is a deadline for the whole read.
 *
 * @returns {Promise<{ ok: true, issue: any }>}
 */
export async function viewIssue(options, runtime = {}) {
  const fields = (options.fields ?? VIEW_ISSUE_DEFAULT_FIELDS).split(",");
  const { client, target } = await open(options.repo, runtime);
  return { ok: true, issue: await getIssue(client, { ...target, number: Number(options.issue), fields }) };
}

export async function readSubIssues(options, runtime = {}) {
  const { client, target } = await open(options.repo, runtime);
  return listSubIssues(client, { ...target, issue: Number(options.issue) });
}

/** The issues with `number,title,state,labels`. As many entries as the limit can mean a cut list. */
export async function readIssueList(options, runtime = {}) {
  const { client, target } = await open(options.repo, runtime);
  return listIssues(client, {
    ...target,
    state: options.state ?? "open",
    limit: options.limit ?? 30,
    labels: options.labels,
    fields: ["number", "title", "state", "labels"],
  });
}
