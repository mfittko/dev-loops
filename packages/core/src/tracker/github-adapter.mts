import { createTrackerAdapter } from "./adapter.mts";
import type { TrackerRef } from "./adapter.mts";
import { viewIssue } from "../github/issue-ops.mts";

/**
 * The v1 built-in GitHub tracker provider: a facade over the
 * issue view read in `../github/issue-reads.mts`. Registered as the default
 * provider by `./index.mts`.
 */
export function createGithubTrackerAdapter({ env = process.env, client }: { env?: Record<string, string | undefined>; client?: any } = {}) {
  const deps = { env, client };

  async function getIssue({ repo, id }: TrackerRef) {
    const { issue } = await viewIssue({ repo, issue: id, fields: "number,title,body,url,state,assignees" }, deps);
    return {
      id: issue.number,
      title: issue.title ?? "",
      body: issue.body ?? "",
      url: issue.url ?? "",
      state: typeof issue.state === "string" ? issue.state.toLowerCase() : "",
      assignees: Array.isArray(issue.assignees)
        ? issue.assignees.map((a: any) => (typeof a?.login === "string" ? a.login : null)).filter((l: string | null) => l !== null)
        : [],
    };
  }

  return createTrackerAdapter({ getIssue });
}
