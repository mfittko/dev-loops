// The read of the body of one issue, which the refinement checks and the PR body render share.
import { parseJsonText } from "../_core-helpers.mts";
import { runChild } from "../_cli-primitives.mts";

export async function fetchIssueBody(
  { repo, issue }: { repo: string; issue: number },
  { env = process.env, ghCommand = "gh", runChild: childRunner = runChild }: { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof runChild } = {},
) {
  const result = await childRunner(
    ghCommand,
    ["issue", "view", String(issue), "--repo", repo, "--json", "body"],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh command failed: ${detail}`);
  }
  const payload = parseJsonText(result.stdout, { label: "gh issue view" });
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid gh issue view payload: missing body");
  }
  return typeof payload.body === "string" ? payload.body : "";
}
