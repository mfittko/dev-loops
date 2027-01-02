/** The write of `pr create`: the fields of the planned call go to the client, with the output that `gh pr create` printed. */
import { execFileSync } from "node:child_process";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { createPullRequest, type CreatePart, type NewPullRequest } from "@dev-loops/core/github/pr-writes";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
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

type PartialCreate = Error & { result?: string; recovery: string; number: number; landed: CreatePart[]; unconfirmed: CreatePart[]; missing: CreatePart[] };

// The commands that set the parts a failed create left out.
function repairs(repo: string, number: number, missing: CreatePart[]): string {
  const copilot = (part: CreatePart) => part.kind === "reviewer" && /^@?copilot$/iu.test(part.value);
  const flags = (kind: CreatePart["kind"], flag: string) => missing.filter((part) => part.kind === kind && !copilot(part)).map((part) => ` ${flag} ${shellQuote(part.value)}`).join("");
  const labels = flags("label", "--add-label");
  const edit = flags("assignee", "--add-assignee") + flags("milestone", "--milestone");
  const people = flags("reviewer", "--request-review");
  const at = `--repo ${shellQuote(repo)}`;
  return [
    labels && `\`edit-issue.mjs ${at} --issue ${number}${labels}\` (if edit-issue.mjs refuses the command, the operator adds all still-missing labels in the GitHub UI)`,
    edit && `\`edit-pr.mjs ${at} --pr ${number}${edit}\``,
    people && `\`offer-human-handoff.mjs ${at} --pr ${number}${people}\``,
    // The human handoff cannot request Copilot, and the request is a no-op on a draft.
    missing.some(copilot) && `\`request-copilot-review.mjs ${at} --pr ${number}\` (works only after the PR is marked ready for review)`,
    ...missing.filter((part) => part.kind === "project").map((part) => `\`add-queue-item.mjs ${at} --project ${shellQuote(part.id)} --item ${number}\` (needs a Backlog column; else add the PR in the GitHub UI)`),
  ].filter(Boolean).join("; ");
}

function recovery(repo: string, { number, landed, unconfirmed, missing }: PartialCreate, boardStep?: boolean): string {
  const listed = (label: string, parts: CreatePart[]) => (parts.length ? ` ${label}: ${parts.map(({ kind, value }) => `${kind} ${value}`).join(", ")}.` : "");
  const board = boardStep ? ` The board step was skipped: run \`add-queue-item.mjs --repo ${shellQuote(repo)} --item ${number} --column 'In Progress'\`.` : "";
  return [
    `Do not rerun pr create. Landed: ${["the pull request", ...landed.map(({ kind, value }) => `${kind} ${value}`)].join(", ")}.${listed("Unconfirmed", unconfirmed)}${listed("Not landed", missing)}`,
    `Check each unconfirmed value on ${repo}#${number} in GitHub, including project membership.`,
    "Repair only values you verify are missing. Omit present or uncertain values from combined commands.",
    "If you cannot verify a value, leave it unconfirmed and do not retry it.",
    `Repairs: ${repairs(repo, number, [...unconfirmed, ...missing])}.${board}`,
  ].join(" ");
}

/** A refusal of GitHub or of a name is a message on stderr and exit 1. A lost or partial write throws with its recovery. */
export async function writePullRequest(ghArgs: string[], context: WriteContext): Promise<{ code: number; stdout: string }> {
  const { fill, dryRun, title, head: givenHead, base, repo: givenRepo, ...rest } = createFields(ghArgs);
  // `GH_REPO` names the repository for `gh` too.
  if (givenRepo === null && context.env.GH_REPO) parseRepoSlug(context.env.GH_REPO, { errorMessage: "GH_REPO must match <owner/name>" });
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
    const failed = error as PartialCreate;
    if (failed.result === "partial") failed.recovery = recovery(repo, failed, context.boardStep);
    if (failed.result !== "rejected") throw error;
    context.stderr.write(`${(error as Error).message}\n`);
    return { code: 1, stdout: "" };
  }
  if (!created.dryRun && created.readBack) context.stderr.write(`[create-pr] read-back: the answer of the create was lost, but PR #${created.number} exists for ${head}; treating the create as landed.\n`);
  context.stdout.write(`${created.dryRun ? dryRunText(fields) : created.url}\n`);
  // The board step reads a PR number from `stdout`, so a dry run, whose text holds the body, returns none.
  return { code: 0, stdout: created.dryRun ? "" : created.url };
}
