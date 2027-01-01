/** The write of `pr create`: the fields of the planned call go to the client, with the output that `gh pr create` printed. */
import { execFileSync } from "node:child_process";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { createPullRequest, type NewPullRequest } from "@dev-loops/core/github/pr-writes";
import { detectRepoSlug } from "@dev-loops/core/github/repo-slug";
import type { runChild as RunChild } from "../_cli-primitives.mts";
import { gitEnvNoDirOverrides, originHostTest } from "../loop/_repo-root-resolver.mts";
import type { Sink } from "../lib/jq-output.mts";
import { createFields } from "./_pr-create-plan.mts";

interface WriteContext { cwd: string; env: NodeJS.ProcessEnv; runChild?: typeof RunChild; stdout: Sink; stderr: Sink; boardStep?: boolean }

const git = (args: string[], { cwd, env }: WriteContext) =>
  execFileSync("git", args, { cwd, env: gitEnvNoDirOverrides(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();

// The title that `gh pr create --fill*` takes from the commits: the only or the first subject, else the branch name.
function filledTitle(mode: "first" | "all", base: string, head: string, context: WriteContext): string {
  const branch = head.replace(/^[^:]*:/u, "");
  const log = (ref: string) => git(["log", "--reverse", "--format=%s", `origin/${base}..${ref}`, "--"], context).split("\n").filter(Boolean);
  let subjects: string[];
  try { subjects = log(branch); } catch { subjects = log(`origin/${branch}`); }
  if (subjects.length === 0) throw new Error(`--fill found no commit in origin/${base}..${branch}; pass --title <text>`);
  return mode === "first" || subjects.length === 1 ? subjects[0]! : branch.replace(/[-_]/gu, " ");
}

function dryRunText(fields: NewPullRequest): string {
  const lists = [["labels", fields.labels], ["reviewers", fields.reviewers], ["assignees", fields.assignees], ["milestones", fields.milestone ? [fields.milestone] : []], ["projects", fields.projects]] as const;
  return [
    "Would have created a Pull Request with:", `title:\t${fields.title}`, `draft:\t${fields.draft}`, `base:\t${fields.base}`, `head:\t${fields.head}`,
    ...lists.flatMap(([name, values]) => (values?.length ? [`${name}:\t${values.join(", ")}`] : [])),
    `maintainerCanModify:\t${fields.maintainerCanModify}`, "body:", fields.body,
  ].join("\n");
}

/** A refusal of GitHub or of a name is a message on stderr and exit 1. A lost or partial write throws with its recovery. */
export async function writePullRequest(ghArgs: string[], context: WriteContext): Promise<{ code: number; stdout: string }> {
  const { fill, dryRun, title, head: givenHead, base, repo: givenRepo, ...rest } = createFields(ghArgs);
  // `GH_REPO` names the repository for `gh` too.
  const repo = givenRepo ?? (context.env.GH_REPO || detectRepoSlug(context.cwd, originHostTest(context.env)));
  if (!repo) throw new Error("cannot resolve the repository from origin; pass --repo <owner/name>");
  const head = givenHead || git(["rev-parse", "--abbrev-ref", "HEAD"], context);
  if (head === "HEAD") throw new Error("the checkout has no current branch; pass --head <branch>");
  // `!`: the plan injects a base and requires a title or --fill*.
  const fields: NewPullRequest = { ...rest, repo, head, base: base!, draft: true, title: title || filledTitle(fill!, base!, head, context) };
  let created;
  try {
    created = await createPullRequest(fields, { env: context.env, runChild: context.runChild, dryRun });
  } catch (error) {
    const failed = error as Error & { result?: string; recovery: string; number?: number };
    if (failed.result === "partial" && context.boardStep) failed.recovery += ` The board step was skipped: run \`add-queue-item.mjs --repo ${shellQuote(repo)} --item ${failed.number} --column 'In Progress'\`.`;
    if (failed.result !== "rejected") throw error;
    context.stderr.write(`${(error as Error).message}\n`);
    return { code: 1, stdout: "" };
  }
  if (!created.dryRun && created.readBack) context.stderr.write(`[create-pr] read-back: the answer of the create was lost, but PR #${created.number} exists for ${head}; treating the create as landed.\n`);
  const stdout = created.dryRun ? dryRunText(fields) : created.url;
  context.stdout.write(`${stdout}\n`);
  return { code: 0, stdout };
}
