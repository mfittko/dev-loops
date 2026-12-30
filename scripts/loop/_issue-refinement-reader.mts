// The read of the body of one issue, which the refinement checks and the PR body render share.
import { viewIssue } from "@dev-loops/core/github/issue-ops";
import type { runChild } from "../_cli-primitives.mts";

export async function fetchIssueBody(
  { repo, issue }: { repo: string; issue: number },
  // `ghCommand` and `runChild` are accepted and unused: callers pass their whole context.
  { env = process.env }: { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof runChild } = {},
) {
  let body: unknown;
  try {
    body = (await viewIssue({ repo, issue, fields: "body" }, { env })).issue.body;
  } catch (error) {
    throw new Error(`gh command failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return typeof body === "string" ? body : "";
}
