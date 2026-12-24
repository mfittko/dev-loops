/**
 * Raw `gh issue` reads. This module imports only the gh transport; callers apply dev-loops policy to the result.
 */
import { assertGhSuccess, runChild as defaultRunChild } from "./run-child.mjs";
import { parseJsonText } from "./gh.mjs";
import { parseRepoSlug } from "./repo-slug.mjs";

export const ISSUE_PARENT_QUERY = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){parent{number repository{nameWithOwner}}}}}";

/**
 * gh args for one read of an issue's sub-issue parent; `gh issue view --json` has no parent field.
 * No `--jq`: gh prints empty output for a null parent, which is not JSON.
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

export async function viewIssue(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  const fields = options.fields ?? VIEW_ISSUE_DEFAULT_FIELDS;
  const result = await run(
    ghCommand,
    ["issue", "view", String(options.issue), "--repo", options.repo, "--json", fields],
    env,
  );
  assertGhSuccess(result, "gh issue view");
  const issue = parseJsonText(result.stdout, { label: "gh issue view" });
  if (issue === null || typeof issue !== "object" || Array.isArray(issue)) {
    throw new Error("gh issue view did not return a JSON object");
  }
  return { ok: true, issue };
}

/** The `gh issue list` entries as printed. As many entries as the limit can mean a cut list. */
export async function readIssueList(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  const args = [
    "issue",
    "list",
    "--repo",
    options.repo,
    "--state",
    options.state ?? "open",
    "--limit",
    String(options.limit ?? 30),
    "--json",
    "number,title,state,labels",
  ];
  for (const label of options.labels ?? []) {
    args.push("--label", label);
  }
  // `--search` narrows the result set to gh's own full-text search (title,
  // body, comments) rather than the bare paged listing — needed by a caller
  // that must find one specific issue by title without trusting that it falls
  // within the default 30-issue page.
  if (typeof options.search === "string" && options.search.length > 0) {
    args.push("--search", options.search);
  }
  const result = await run(ghCommand, args, env);
  assertGhSuccess(result, "gh issue list");
  const payload = parseJsonText(result.stdout, { label: "gh issue list" });
  if (!Array.isArray(payload)) {
    throw new Error("gh issue list did not return a JSON array");
  }
  return payload;
}
