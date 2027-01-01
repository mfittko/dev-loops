// The recovery commands of the gate decision. The decision names a kind of GATE_REMEDIES, and that entry renders the
// command and its summary.
import { findBlockingTitleMarkers, stripBlockingTitleMarkers } from "./pr-title-markers.mts";
import { trimmedOrNull } from "./normalize.mts";
import { isSafeRepoSegment } from "../github/repo-slug.mts";

// Closed enum naming who must decide when a gate result is report_blocked.
// OPERATOR_DECISION is the catch-all for results with no runnable remedy.
export const BLOCKED_ON = Object.freeze({
  OPERATOR_DECISION: "operator_decision",
  HIGH_FINDING_PAST_CAP: "high_finding_past_cap",
  FAIL_OPEN_FINDING: "fail_open_finding",
  SECURITY_FINDING: "security_finding",
  EVIDENCE_INTEGRITY: "evidence_integrity",
  SPEC_CHANGE: "spec_change",
  OPERATOR_QUESTION: "operator_question",
});

export interface AgentRemedy {
  command: string;
  summary: string;
}

export type Remedy = { agentRemedy?: AgentRemedy; blockedOn?: string; recovery?: string };

/** The facts that name the PR of a remedy; each is checked before a command is rendered. */
interface RemedyFacts {
  repo?: string | null;
  pr?: number | null;
}

interface Target {
  repo: string;
  pr: number;
}

const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

const emitCiFixer = ({ repo, pr, head }: { repo: unknown; pr: unknown; head: string }) => `node <dev-loops-package-root>/scripts/loop/emit-fixer-work-order.mjs --repo ${repo} --pr ${pr} --head-sha ${head} --phase full --harness <claude|pi|codex> --ci-file <that file>`;

const GATE_REMEDIES = Object.freeze({
  // The close-only step for open defer, reject, evidence-only and pr_body gate threads: the same-head clean repost runs `closeGateThreadsOfCleanPost`.
  closeGateThreads: ({ repo, pr, gate, headSha }: Target & { gate: string; headSha: string | null }) => ({
    command: `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict --repo ${repo} --pr ${pr} --gate ${gate} --verdict clean --head-sha ${headSha} --findings-ledger '<${gate} ledger of this head>' --findings-summary '<text>'`,
    summary: `Repost the clean ${gate} verdict at the current head, with the judged findings log of this head for the ${gate} (written by write-gate-findings-log with --judge-verdict) as the ledger: the post closes the defer, reject, evidence-only and pr_body gate threads and opens no new round.`,
  }),
  // Failing CI routes to a ci-failure fixer order (emit-fixer-work-order.mjs --ci-file), fed by the wait-pr-checks result of the red head.
  fixCi: ({ repo, pr, head }: Target & { head: string }) => ({
    command: `node <dev-loops-package-root>/scripts/github/wait-pr-checks.mjs --repo ${repo} --pr ${pr} --timeout 0`,
    summary: `Read the red head's checks, save that JSON to a file, then emit the CI fixer order: ${emitCiFixer({ repo, pr, head })} (add --act-list-file <act list> --gate <the round's gate> when a round's act list is unposted). Then apply each \`prBodyItems\` entry the emitter prints with scripts/github/edit-pr.mjs (GATE-EXEC-THREAD-DISPOSITION). Re-run gate coordination once CI is green.`,
  }),
  waitCi: ({ repo, pr }: Target) => ({
    command: `node <dev-loops-package-root>/scripts/github/wait-pr-checks.mjs --repo ${repo} --pr ${pr} --timeout 600`,
    summary: "Wait for the head checks to confirm CI, then re-run gate coordination. When the wait result lists `checkStateMismatches` and carries a `recovery` (rerun-failed-ci.mjs --check-state-mismatch), run that `recovery` once for the head, then wait again; hand back when the mismatch recurs after that rerun.",
  }),
  titleMarker: ({ repo, pr, title }: Target & { title: string }) => ({
    command: `node <dev-loops-package-root>/cli/index.mjs pr edit --repo ${repo} --pr ${pr} --title ${shellQuote(title)}`,
    summary: "Remove the merge-blocking marker from the PR title.",
  }),
  fetchRefs: ({ pr }: Target) => ({
    command: `git fetch origin && node <dev-loops-package-root>/cli/index.mjs loop startup --pr ${pr}`,
    summary: "Fetch the base and head refs, then re-run startup so the size budget and ADR tripwire re-evaluate.",
  }),
  actListFixer: ({ repo, pr, gate, headSha, operatorCleared }: Target & { gate: string; headSha: string | null; operatorCleared: boolean }) => ({
    command: `node <dev-loops-package-root>/scripts/loop/emit-fixer-work-order.mjs --repo ${repo} --pr ${pr} --head-sha ${headSha} --phase full --act-list-file <judge-pass --out> --gate ${gate} --harness <claude|pi|codex>${operatorCleared ? " --operator-focus-file <operator focus file>" : ""}`,
    summary: "Emit the fixer work order for the open act list (the judge-pass --out file of this head's round) and dispatch it. Then apply each `prBodyItems` entry the emitter prints with scripts/github/edit-pr.mjs (GATE-EXEC-THREAD-DISPOSITION).",
  }),
  verifyPreApprovalActs: ({ repo, pr, headSha }: Target & { headSha: string | null }) => ({
    command: `dev-loops-run --repo-root <checkout> cli/index.mjs gate verify-pre-approval-acts --repo ${repo} --pr ${pr} --head-sha ${headSha}`,
    summary: "Plan the scoped pre-approval act verification at this draft head, then follow Verify prior pre-approval acts on a draft PR in skills/docs/gate-fixer-contract.md.",
  }),
  closeConvergedThreads: ({ reviewedHead, operatorFocus }: Target & { reviewedHead: string; operatorFocus: boolean }) => ({
    command: `node <dev-loops-package-root>/scripts/github/close-gate-findings.mjs --ledger '<draft_gate ledger of head ${reviewedHead}>' --allowed-refs '<governing issue number>'${operatorFocus ? " --operator-focus-file '<operator focus file>'" : ""}`,
    summary: "Close the remaining gate threads of the converged draft_gate round with the findings log of its reviewed head. Leave out --allowed-refs only when the PR closes no issue. When a thread stays open, report blocked.",
  }),
  postLowOnly: ({ repo, pr, headSha, fixedHeadSha, operatorFocus }: Target & { headSha: string; fixedHeadSha: string; operatorFocus: boolean }) => ({
    command: `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict --repo ${repo} --pr ${pr} --gate draft_gate --verdict clean --head-sha ${headSha} --findings-ledger '<draft_gate ledger of head ${headSha}>' --findings-summary '<text>' --next-action "mark ready for review"${operatorFocus ? " --operator-focus-file '<operator focus file>'" : ""} --execution-mode fanout_fanin --converged-json '<path to a file holding {"fixerCommit":"${fixedHeadSha}"}>'`,
    summary: "Post the low-only converged draft_gate verdict (GATE-EXEC-NO-DEAD-END). Edit the PR body first through scripts/github/edit-pr.mjs when the round holds a PR-body item.",
  }),
  postDeferredDraft: ({ repo, pr, headSha, operatorClosed }: Target & { headSha: string; operatorClosed: boolean }) => ({
    command: `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict --repo ${repo} --pr ${pr} --gate draft_gate --verdict clean --head-sha ${headSha} --findings-ledger '<draft_gate ledger of this round>' --findings-summary '<text>' --next-action "mark ready for review"${operatorClosed ? " --operator-focus-file '<operator focus file>'" : ""} --execution-mode fanout_fanin`,
    summary: "Post the clean draft_gate verdict for the round whose every open act item the operator deferred or rejected, or the coordinator declined (GATE-EXEC-OPERATOR-FOCUS, GATE-EXEC-THREAD-DISPOSITION); once it exists, the ready flip is legal.",
  }),
  postBodyOnly: ({ repo, pr, headSha, carried }: Target & { headSha: string; carried: boolean }) => ({
    command: `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict --repo ${repo} --pr ${pr} --gate draft_gate --verdict clean --head-sha ${headSha} --findings-ledger '<draft_gate ledger of the act list round>' --findings-summary '<text>' --next-action "mark ready for review" --execution-mode fanout_fanin --converged-json '<path to a file holding { fixerCommit${carried ? ` (${headSha})` : ""}, actList, bodyOnly: true }>'`,
    summary: "Edit the PR body through scripts/github/edit-pr.mjs, then post the body-only converged draft_gate verdict (ADR 0271, ADR 0332); that verdict is the proof for ready-for-review and the ADR waiver.",
  }),
  convertToDraft: ({ repo, pr }: Target) => ({
    command: `node <dev-loops-package-root>/cli/index.mjs pr convert-to-draft --repo ${repo} --pr ${pr}`,
    summary: "Convert the PR to draft, then run the full draft_gate round.",
  }),
  postDeferredPreApproval: ({ repo, pr, headSha, operatorClosed }: Target & { headSha: string; operatorClosed: boolean }) => ({
    command: `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict --repo ${repo} --pr ${pr} --gate pre_approval_gate --verdict clean --head-sha ${headSha} --findings-ledger '<pre_approval_gate ledger of this round>' --findings-summary '<text>' --next-action "await final human approval"${operatorClosed ? " --operator-focus-file '<operator focus file>'" : ""} --execution-mode fanout_fanin`,
    summary: "Post the clean pre_approval_gate verdict for the round whose every open act item the operator deferred or rejected, or the coordinator declined (GATE-EXEC-OPERATOR-FOCUS, GATE-EXEC-THREAD-DISPOSITION).",
  }),
});

type Kind = keyof typeof GATE_REMEDIES;

// An agentRemedy needs a real repo and integer PR; otherwise the result names the operator.
// The repo must be a plain owner/name slug and the PR positive: the command is run by an agent.
const isPlainRepoSlug = (repo: unknown) => typeof repo === "string"
  && /^[\w.-]+\/[\w.-]+$/.test(repo)
  && repo.split("/").every(isSafeRepoSegment);

/** The agentRemedy of the named kind for this PR, or the operator when the facts form no command. */
export function gateRemedy<K extends Kind>(input: RemedyFacts, kind: K, args: Omit<Parameters<(typeof GATE_REMEDIES)[K]>[0], keyof Target>): Remedy {
  // `!`: isPlainRepoSlug proved a string repo, Number.isInteger a number.
  if (isPlainRepoSlug(input.repo) && Number.isInteger(input.pr) && input.pr! > 0) {
    // Cast: `args` holds the parameters of this kind without the target, which is added here.
    const render = GATE_REMEDIES[kind] as (params: object) => AgentRemedy;
    return { agentRemedy: render({ ...args, repo: input.repo!, pr: input.pr! }) };
  }
  return { blockedOn: BLOCKED_ON.OPERATOR_DECISION };
}

// The command an agent can run to clear a report_blocked CI result.
export function ciAgentRemedy(input: RemedyFacts & { currentHeadSha?: string | null }, ciStatus: string): Remedy {
  if (ciStatus !== "failure") return gateRemedy(input, "waitCi", {});
  const head = trimmedOrNull(input.currentHeadSha) ?? "<sha>";
  const remedy = gateRemedy(input, "fixCi", { head });
  // The recovery advances the loop: the wait command only saves the red head's checks, and the CI fixer order clears the block.
  return remedy.agentRemedy ? { ...remedy, recovery: `route fix_ci_failure: run ${remedy.agentRemedy.command}, save that JSON to a file, then run ${emitCiFixer({ repo: input.repo, pr: input.pr, head })}` } : remedy;
}

export const NO_CI_RESULT_ANSWER = "This head has no usable CI result: either no check is registered, or a check was cancelled."
  + " Run `node <dev-loops-package-root>/scripts/github/wait-pr-checks.mjs --repo <owner/name> --pr <number> --timeout 600` once, with each `reissue` that it returns; do not use `--timeout 0`, because it reads only once."
  + " Only two results show a head without a check: `settled: true` with `ciStatus: \"none\"`, and, with `ci.headsNeverCheckless: true` in `.devloops`, `status: \"timeout\"` with `ciStatus: \"none\"`, no `reissue` and no check on the head. After any other result, handle the check that exists, and run a cancelled check again."
  + " After either of these two results, do not wait again. When the repository has a CI workflow, find out why it did not run and leave the CI settings unchanged."
  + " When the repository has no CI workflow, report blocked and ask the operator to choose: add a CI workflow, or run without CI. Then make the chosen change in a pull request."
  + " To run without CI, that pull request sets four keys together in `.devloops`: `gates.draft.requireCi: false`, `gates.preApproval.requireCi: false`, `validation.mode: local` and `merge.requireCi: false`.";

// A wait_for_ci result keeps the remedy command, never the operator-decision fallback of a missing repo or PR.
export const waitRemedy = (remedy: Remedy) => (remedy.agentRemedy ? { agentRemedy: remedy.agentRemedy } : {});

// Strip the merge-blocking markers (see pr-title-markers.mts) and name the title edit.
export function titleMarkerAgentRemedy(input: RemedyFacts & { prTitle?: string | null }): Remedy {
  const title = stripBlockingTitleMarkers(input.prTitle);
  // edit-pr.mjs rejects a --title value that starts with "--", even when shell-quoted.
  if (!title || title.startsWith("--") || findBlockingTitleMarkers(title).length > 0) {
    return { blockedOn: BLOCKED_ON.OPERATOR_DECISION };
  }
  return gateRemedy(input, "titleMarker", { title });
}
