// The read of the body of one issue, which the refinement checks and the PR body render share.
import { viewIssue } from "@dev-loops/core/github/issue-ops";
import { runChild } from "../_cli-primitives.mts";

export async function fetchIssueBody(
  { repo, issue }: { repo: string; issue: number },
  { env = process.env, runChild: childRunner = runChild }: { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof runChild } = {},
) {
  let body: unknown;
  try {
    // `runChild` only counts the call here.
    body = (await viewIssue({ repo, issue, fields: "body" }, { env, runChild: childRunner })).issue.body;
  } catch (error) {
    throw new Error(`gh command failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return typeof body === "string" ? body : "";
}
