// Shared loop PR-aggregation helpers used by conductor-monitor.mjs. Reads
// GitHub, so this lives at the scripts level rather than in @dev-loops/core.
import "@dev-loops/core/config/gh-settings"; // request pacing for this read
import { createGitHubClient, listPullRequests } from "@dev-loops/core/github/rest-reads";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";

export const OPEN_PR_LIST_LIMIT = 1000;

export async function listOpenPrs({ repo }: { repo: string }, { env }: { env?: NodeJS.ProcessEnv } = {}) {
  const { owner, name } = parseRepoSlug(repo);
  const rows = await listPullRequests(await createGitHubClient({ env }), {
    owner, repo: name, state: "open", limit: OPEN_PR_LIST_LIMIT, fields: ["number", "title", "url", "isDraft", "headRefName", "author"],
  });
  return (rows as any[])
    .map((pr) => ({
      number: Number.isInteger(pr?.number) ? pr.number : null,
      title: typeof pr?.title === "string" ? pr.title : "",
      url: typeof pr?.url === "string" ? pr.url : null,
      isDraft: Boolean(pr?.isDraft),
      headRefName: typeof pr?.headRefName === "string" ? pr.headRefName : null,
      authorLogin: typeof pr?.author?.login === "string" ? pr.author.login : null,
    }))
    .filter((pr) => pr.number !== null)
    .sort((left, right) => left.number - right.number);
}
