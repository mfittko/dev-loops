// Shared loop PR-aggregation helpers used by conductor-monitor.mjs. Spawns
// `gh`, so this lives at the scripts level rather than in @dev-loops/core.
import { assertGhSuccess, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseJsonText } from "../_core-helpers.mts";

export const OPEN_PR_LIST_LIMIT = 1000;

export async function listOpenPrs({ repo }: { repo: string }, { env, ghCommand, runChild = defaultRunChild }: { env?: NodeJS.ProcessEnv; ghCommand: string; runChild?: typeof defaultRunChild }) {
  const result = await runChild(
    ghCommand,
    [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--limit",
      String(OPEN_PR_LIST_LIMIT),
      "--json",
      "number,title,url,isDraft,headRefName,author",
    ],
    env,
  );
  assertGhSuccess(result);
  const payload = parseJsonText(result.stdout);
  if (!Array.isArray(payload)) {
    throw new Error("Invalid gh pr list payload: expected an array");
  }
  return payload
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
