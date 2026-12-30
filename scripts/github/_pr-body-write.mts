/**
 * The guarded PR body write of edit-pr.mjs and the deferral release, and the body guard that edit-issue.mjs shares.
 */
import { resolveBodyOrFile, runChild } from "../_cli-primitives.mts";
import { CHECKBOX_ROW_RE, checklistLineScopes, detectGrillEmbedHeading } from "@dev-loops/core/loop/issue-refinement-artifact";
import {
  detectClosingKeyword,
  resolveExpectedIssueFromPrContext,
  resolveClosingRefMismatch,
} from "@dev-loops/core/github/closing-ref-guard";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { waiverLineChangeRefusal } from "../loop/adr-waiver-markers.mts";
import { editPullRequest } from "@dev-loops/core/github/pr-writes";
import { hasSpikePrMarker } from "./_spike-pr-marker.mts";

export type PrEditOptions = {
  repo?: string;
  pr?: number | string;
  title?: string;
  body?: string;
  bodyFile?: string;
  addAssignees?: string[];
  removeAssignees?: string[];
  milestone?: string;
  base?: string;
  enforceGrill?: boolean;
  allowCrossIssue?: boolean;
  allowUntick?: boolean;
  syncChecklists?: boolean;
  allowEmptyBody?: boolean;
};
export type PrContext = { headRefName?: string; closingIssuesReferences?: any; body?: string };
type ContextRead = { run: typeof runChild; ghCommand: string; env: NodeJS.ProcessEnv };
export type PrEditRuntime = {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  run?: typeof runChild;
  fetchPrContext?: (options: PrEditOptions, runtime: ContextRead) => Promise<PrContext | null>;
  currentBody?: string;
  allowTick?: boolean;
};

// Fail closed on an empty / whitespace-only file so a blank --body-file cannot
// silently clear the PR body unless --allow-empty-body (USAGE promises
// --body/--title reject empties). allowStdin: `--body-file -` reads stdin (fd 0).
export const resolveBody = (options: PrEditOptions): Promise<string> => resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody }) as Promise<string>;

// PR-only (ADR 0293): the spike no-merge marker must not change. editIssue never calls this.
function assertSpikeMarkerUnchanged({ baseline, body, subject }: { baseline: unknown; body: string; subject: string }) {
  if (typeof baseline !== "string") return; // assertBodyWriteAllowed refuses an unreadable baseline
  if (hasSpikePrMarker(baseline) && !hasSpikePrMarker(body)) throw new Error(`refusing to remove the spike no-merge marker from ${subject} or move it off the last non-empty body line.`);
  if (!hasSpikePrMarker(baseline) && hasSpikePrMarker(body)) throw new Error(`refusing to add the spike no-merge marker to ${subject}: only spike PR creation binds it.`);
}

// The shared body-write guard of edit-pr and edit-issue: the baseline body must be readable, and
// the body may not change an `adr-tripwire:allow` line or untick a
// checked row. `subject` names the target.
export function assertBodyWriteAllowed({ baseline, body, subject, viewCommand, allowUntick = false }: { baseline: unknown; body: any; subject: string; viewCommand: string; allowUntick?: boolean }) {
  if (typeof baseline !== "string") {
    throw new Error(
      `ADR-TRIPWIRE-STANDING-WAIVER: cannot read the current body of ${subject} (${viewCommand} failed), so its \`adr-tripwire:allow\` lines cannot be compared — refusing on ambiguity (fail closed).`,
    );
  }
  const waiverRefusal = waiverLineChangeRefusal({ currentBody: baseline, nextBody: body, action: "write" });
  if (waiverRefusal) throw new Error(waiverRefusal);
  const unticked = untickedRows(baseline, body);
  if (unticked.length > 0 && !allowUntick) {
    const recovery = viewCommand === "gh pr view"
      ? "Edit from the current body. Pass --allow-untick only to remove the old tick. Leave new or replacement AC/DoD rows unchecked for verification."
      : "Edit from the current body, or pass --allow-untick for a deliberate change.";
    throw new Error(`CHECKLIST-SCOPE-ONE-MODEL: refusing to untick or remove ${unticked.length} checked row(s) on ${subject} (unticked, deleted, reworded, or moved into or out of its AC/DoD scope): ${unticked.map((l) => JSON.stringify(l)).join("; ")}. ${recovery}`);
  }
}

// Read the PR's own facts needed to resolve the issue it is expected to close:
// its head branch slug, its GitHub-derived closingIssuesReferences and its
// current body (the waiver-line baseline). Returns
// null when the read fails, so the caller can fail closed on ambiguity.
// Injectable via the editPr `fetchPrContext` option for tests.
async function defaultFetchPrContext(options: PrEditOptions, { run, ghCommand, env }: ContextRead): Promise<PrContext | null> {
  let result;
  try {
    result = await run(
      ghCommand,
      ["pr", "view", String(options.pr), "--repo", options.repo as string, "--json", "headRefName,closingIssuesReferences,body"],
      env,
    );
  } catch {
    return null;
  }
  if (!result || result.code !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    return { headRefName: parsed.headRefName, closingIssuesReferences: parsed.closingIssuesReferences, body: parsed.body };
  } catch {
    return null;
  }
}

// Labels of `[x]` rows in currentBody that nextBody no longer carries as `[x]`:
// unticked, deleted, reworded or moved between scopes rows, across every checkbox in the body. Counts
// per label, so one lost occurrence of a duplicated label is reported.
export function untickedRows(currentBody: string, nextBody: string, { acDodOnly = false } = {}): string[] {
  // Fence-aware and scope-keyed (CHECKLIST-SCOPE-ONE-MODEL): the key is the row's AC/DoD/other scope plus its label, from the
  // same checklistLineScopes the tick path uses. A rename inside one scope keeps the row; a heading edit that moves a
  // checked row into or out of a scope loses it. Rows inside fenced code have no scope and do not count.
  const checked = (body: string) => {
    const scopes = checklistLineScopes(body);
    return body.split(/\r?\n/u).flatMap((line, i) => {
      const scope = scopes[i];
      const m = scope === undefined || (acDodOnly && scope === null) ? null : CHECKBOX_ROW_RE.exec(line);
      const label = m?.[5].trim();
      return m && m[4] !== " " && label ? [{ key: `${scope}\u0000${label}`, label }] : [];
    });
  };
  const remaining = new Map<string, number>();
  for (const r of checked(nextBody)) remaining.set(r.key, (remaining.get(r.key) ?? 0) + 1);
  return checked(currentBody).filter((r) => {
    const left = remaining.get(r.key) ?? 0;
    if (left > 0) remaining.set(r.key, left - 1);
    return left === 0;
  }).map((r) => r.label);
}

/**
 * The body guards and the write of `editPr`. `syncBody` renders the `--sync-checklists` body from the PR context;
 * the rendered body then passes every guard below.
 */
export async function writePrEdit(
  options: PrEditOptions,
  { env = process.env, ghCommand = "gh", run = runChild, fetchPrContext = defaultFetchPrContext, currentBody, allowTick = false, syncBody }: PrEditRuntime & { syncBody?: (options: PrEditOptions, readPrContext: () => Promise<PrContext | null>) => Promise<string> } = {},
) {
  assertGithubWriteStubbedInTestMode(run, "pr edit/close", { env });
  // ADR-TRIPWIRE-STANDING-WAIVER: a body edit may not add, change or remove an
  // `adr-tripwire:allow` line. `currentBody` lets a caller
  // that just read the body (checkbox ticking) skip the baseline fetch.
  let prContext: PrContext | null | undefined;
  const readPrContext = async () => {
    if (prContext === undefined) prContext = await fetchPrContext(options, { run, ghCommand, env });
    return prContext;
  };
  if (options.syncChecklists && syncBody) options = { ...options, body: await syncBody(options, readPrContext) };
  // CLOSING-REF-BRANCH-MISMATCH: when the edit sets a body carrying a
  // `Closes`/`Fixes` reference, refuse it when that reference disagrees with the
  // issue the PR is expected to close (resolved from its branch slug, else its
  // closingIssuesReferences) so a swapped body cannot silently re-point the PR
  // at the wrong issue. A body with no closing reference, a PR with no
  // resolvable issue (issue-less), and --allow-cross-issue all pass. Resolving
  // the body here also consumes `--body-file -` (stdin) once; it is forwarded
  // inline so the grill check and the write never re-read the exhausted fd 0.
  let guardBody: string | undefined;
  if (options.body !== undefined || options.bodyFile !== undefined) {
    guardBody = await resolveBody(options);
    const baseline = typeof currentBody === "string" ? currentBody : (await readPrContext())?.body;
    // ADR 0293: the spike marker guard applies to every PR body write.
    assertSpikeMarkerUnchanged({ baseline, body: guardBody, subject: `PR #${options.pr}` });
    assertBodyWriteAllowed({ baseline, body: guardBody, subject: `PR #${options.pr}`, viewCommand: "gh pr view", allowUntick: options.allowUntick });
    if (allowTick !== true) {
      // assertBodyWriteAllowed refused a baseline that is no string.
      const ticked = untickedRows(guardBody, baseline as string, { acDodOnly: true });
      if (ticked.length > 0) {
        throw new Error(`CHECKLIST-SCOPE-ONE-MODEL: refusing to add ${ticked.length} checked row(s) to Acceptance criteria or Definition of done on PR #${options.pr}: ${ticked.map((label) => JSON.stringify(label)).join("; ")}. Leave the boxes unchecked for the pre_approval verdict poster; on a PR with no linked issue, hand the verified labels to the operator, who runs tick-verified-checkboxes.mjs. Agents never tick.`);
      }
    }
    if (!options.allowCrossIssue && detectClosingKeyword(guardBody)) {
      const ctx = await readPrContext();
      if (ctx === null) {
        throw new Error(
          `CLOSING-REF-BRANCH-MISMATCH: cannot verify the issue PR #${options.pr} is expected to close (gh pr view failed), so the body's closing reference cannot be checked — refusing on ambiguity (fail closed). Pass --allow-cross-issue to record a deliberate cross-issue reference.`,
        );
      }
      const refusal = resolveClosingRefMismatch({
        body: guardBody,
        expectedIssue: resolveExpectedIssueFromPrContext(ctx),
        allowCrossIssue: false,
      });
      if (refusal) throw new Error(refusal);
    }
    // GRILL-SUBLOOP-NO-EMBED-SYNTHESIS: behind the --enforce-grill opt-in,
    // refuse to write a body that embeds grill transcript/synthesis/Q&A headings
    // (the raw Q&A and synthesis belong in an ephemeral tmp artifact, not the
    // durable PR body). Judgment-bound grill clauses stay agent-level.
    const heading = options.enforceGrill ? detectGrillEmbedHeading(guardBody) : null;
    if (heading !== null) {
      throw new Error(
        `GRILL-SUBLOOP-NO-EMBED-SYNTHESIS: PR body embeds grill material under heading \`## ${heading}\`; ` +
        `the raw grill transcript/synthesis/Q&A must stay in an ephemeral tmp artifact, not the durable PR body.`,
      );
    }
  }
  try {
    return await editPullRequest({ ...options, body: guardBody }, { env, ghCommand, runChild: run });
  } catch (error: any) {
    if (error.unconfirmed) error.recovery = `Read PR #${options.pr} with view-pr.mjs and rerun edit-pr only when the change is missing.`;
    throw error;
  }
}
