import { createTrackerAdapter } from "./adapter.mjs";
import { viewIssue } from "../github/issue-ops.mjs";

/**
 * The v1 built-in GitHub tracker provider (issue #1408): a facade over the
 * `gh issue view` read in `../github/issue-reads.mjs`. Registered as the default
 * provider by `./index.mjs`.
 */
export function createGithubTrackerAdapter({ env = process.env, ghCommand = "gh", run } = {}) {
  const deps = { env, ghCommand, ...(run ? { run } : {}) };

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
