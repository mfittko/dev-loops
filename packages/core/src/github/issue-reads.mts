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
export function buildIssueParentGhArgs({ repo, number }: { repo: string; number: number | string }) {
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

export type Runtime = { env?: Record<string, string | undefined>; client?: Awaited<ReturnType<typeof createGitHubClient>>; signal?: AbortSignal; runChild?: any };

export const open = async (repo: string, { env = process.env, client, signal }: Runtime) => {
  const { owner, name } = parseRepoSlug(repo);
  return { client: client ?? await createGitHubClient({ env, signal }), target: { owner, repo: name } };
};

/**
 * `open` for one read of a caller that counts its GitHub calls: it hangs `countCalls` on its `runChild`,
 * and the reads start no child. shortcut: a read with several pages counts once; count in the client's hook
 * when a budget needs each request.
 */
export const counted = (repo: string, runtime: Runtime) => {
  runtime.runChild?.countCalls?.(1);
  return open(repo, runtime);
};

/** `signal` is a deadline for the whole read. */
export async function viewIssue(options: { repo: string; issue: number | string; fields?: string }, runtime: Runtime = {}): Promise<{ ok: true; issue: any }> {
  const fields = (options.fields ?? VIEW_ISSUE_DEFAULT_FIELDS).split(",");
  const { client, target } = await open(options.repo, runtime);
  return { ok: true, issue: await getIssue(client, { ...target, number: Number(options.issue), fields }) };
}

export async function readSubIssues(options: { repo: string; issue: number }, runtime: Runtime = {}) {
  const { client, target } = await open(options.repo, runtime);
  return listSubIssues(client, { ...target, issue: Number(options.issue) });
}

/** The issues with `number,title,state,labels`. As many entries as the limit can mean a cut list. */
export async function readIssueList(options: { repo: string; state?: "open" | "closed" | "all"; limit?: number; labels?: string[] }, runtime: Runtime = {}) {
  const { client, target } = await open(options.repo, runtime);
  return listIssues(client, {
    ...target,
    state: options.state ?? "open",
    limit: options.limit ?? 30,
    labels: options.labels,
    fields: ["number", "title", "state", "labels"],
  });
}
