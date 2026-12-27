import { createTrackerAdapter } from "./adapter.mjs";
import { viewIssue } from "../github/issue-ops.mjs";

/**
 * The v1 built-in GitHub tracker provider: a facade over the
 * issue view read in `../github/issue-reads.mjs`. Registered as the default
 * provider by `./index.mjs`.
 */
export function createGithubTrackerAdapter(/** @type {{ env?: Record<string, string | undefined>, client?: any }} */ { env = process.env, client } = {}) {
  const deps = { env, client };

  async function getIssue({ repo, id }) {
    const { issue } = await viewIssue({ repo, issue: id, fields: "number,title,body,url,state,assignees" }, deps);
    return {
      id: issue.number,
      title: issue.title ?? "",
      body: issue.body ?? "",
      url: issue.url ?? "",
      state: typeof issue.state === "string" ? issue.state.toLowerCase() : "",
      assignees: Array.isArray(issue.assignees)
        ? issue.assignees.map((a) => (typeof a?.login === "string" ? a.login : null)).filter((l) => l !== null)
        : [],
    };
  }

  return createTrackerAdapter({ getIssue });
}
