import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { extractLoneRefsIssue } from "../github/closing-ref-guard.mjs";
import { keepSameRepoClosingRefs, selectPrClosingIssue } from "../github/issue-ops.mjs";
import { deriveLoopCiStatusFromRollup } from "./copilot-ci-status.mjs";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const SILENT_AFTER_MINUTES = 20;
const GATES = ["draft_gate", "pre_approval_gate"];
const MERGE_ACTION = "await_final_human_approval";
const DECISION_ACTIONS = ["resolve_adr_tripwire", "resolve_size_budget"];
const OPERATOR_ACTIONS = {
  [MERGE_ACTION]: "approve merge",
  resolve_adr_tripwire: "ADR tripwire decision",
  resolve_size_budget: "size budget decision",
};
/** One plain sentence for each gate action (PR_CHECKPOINT_ACTION). */
export const ACTION_TEXT = Object.freeze({
  run_draft_gate: "Waits for the draft review",
  mark_ready_for_review: "Waits to be marked ready",
  resolve_adr_tripwire: "Waits for your ADR decision",
  request_copilot_review: "Waits to ask for the Copilot review",
  wait_for_copilot_review: "Waits for the Copilot review",
  wait_for_ci: "Waits for CI",
  address_review_feedback: "Fixes review findings",
  reply_resolve_review_threads: "Answers review comments",
  rerequest_copilot_review: "Waits to ask Copilot again",
  resolve_merge_conflicts: "Waits for an update from the base branch",
  run_pre_approval_gate: "Waits for the final review",
  await_final_human_approval: "Ready to merge",
  declare_merge_ready: "Waits to be declared ready",
  reconcile_draft_gate: "Repairs the draft review record",
  report_blocked: "Cannot continue yet",
  report_done: "Work is complete",
  run_ui_e2e_suite: "Waits for the browser tests",
  record_designer_review: "Waits for the design review",
  complete_fixer_disposition: "Records the fix results",
});

const message = (error) => (error instanceof Error ? error.message : String(error));
const time = (value) => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};
const newest = (values) => values.reduce((max, ms) => (ms != null && (max === null || ms > max) ? ms : max), null);
/** The emission time of a work order execution identity `c<ms>-<hex>`, or null. */
export const emittedAt = (identity) => {
  const ms = Number(/^c(\d+)-/.exec(identity ?? "")?.[1] ?? NaN);
  return ms <= 8_640_000_000_000_000 ? ms : null; // above the Date range, toISOString() throws
};
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());

/**
 * Write one display record through a temporary file and a rename. Never throws: a failed write
 * removes the old record, so no reader takes an outdated one for the present state.
 */
export async function writeRecord(file, record, { write = writeFile } = {}) {
  const temp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await write(temp, `${JSON.stringify(record)}\n`);
    await rename(temp, file);
  } catch {
    await Promise.all([temp, file].map((target) => rm(target, { force: true }).catch(() => {})));
  }
}

/** The issues a PR text names: closing references in `repo` and a lone `Refs #N` line. */
function namedIssues(pr, repo) {
  const refs = keepSameRepoClosingRefs(pr, repo);
  const lone = extractLoneRefsIssue(pr.body ?? "");
  return { refs, all: [...(refs.closingIssuesReferences ?? []).map((ref) => ref.number), ...(lone ? [lone] : [])] };
}

function selectIssue(refs) {
  try {
    return selectPrClosingIssue(refs) ?? null;
  } catch {
    return null; // two closing issues
  }
}

const releaseOf = (milestones) => {
  const due = (m) => time(m.dueOn) ?? Infinity;
  const next = (milestones ?? []).filter((m) => m.issues?.totalCount > 0)
    .sort((a, b) => (due(a) === due(b) ? 0 : due(a) - due(b)))[0];
  return next ? { title: next.title, dueOn: next.dueOn ?? null, openCount: next.issues.totalCount, openIssues: next.issues.nodes.map(({ number, title }) => ({ number, title })) } : null;
};

/**
 * Read-only loop board. The readers are injected:
 * readOpenPrs() -> `gh pr list` objects (a rejection rejects the board),
 * readCoordinationStates() -> [{ pr, state } | { pr, error }],
 * readWorkRecords() -> { workOrders: { <n>: { executionIdentity, fileAt } }, handbacks: { <n>: record } },
 * readGateState(pr) -> the recorded gate state or null,
 * readGithub(issueNumbers) -> the GraphQL `repository` node: milestones, pullRequests and one `i<n>` per number,
 * readLaneInfo(pr) (buildLaneInfo shape or null), countRounds(pr, gate, headSha) (completed rounds).
 */
export async function buildLoopBoard({ now = Date.now(), repo, humanMergeOnly, readOpenPrs, readCoordinationStates, readWorkRecords, readGateState, readGithub, readLaneInfo, countRounds }) {
  const prs = await readOpenPrs();
  const claims = new Map((await readCoordinationStates()).map((entry) => [entry.pr, entry]));
  const { workOrders, handbacks } = await readWorkRecords();
  const open = new Set(prs.map((pr) => pr.number));

  const recent = (ms) => ms != null && now - ms < WINDOW_MS;
  /** Latest work order and hand-backs of one change, over the numbers of its PR and issues. */
  const changeRecords = (pr, issues) => {
    const named = Object.keys(handbacks).map(Number).filter((n) => pr !== null && handbacks[n].pr === pr);
    const numbers = [...new Set([pr, ...issues, ...named].filter((n) => n !== null))];
    const orders = numbers.flatMap((n) => workOrders[n] ?? []);
    const workAt = newest(orders.map((o) => emittedAt(o.executionIdentity) ?? o.fileAt));
    // A hand-back that names a PR belongs only to that PR.
    const all = numbers.flatMap((n) => handbacks[n] ?? []).filter((h) => pr === null || h.pr === null || h.pr === pr);
    // A hand-back counts only while no newer work order exists.
    const counting = all
      .filter((h) => emittedAt(h.executionIdentity) >= (workAt ?? 0))
      .sort((a, b) => emittedAt(b.executionIdentity) - emittedAt(a.executionIdentity))[0] ?? null;
    return {
      workAt,
      // An order without an execution identity has only its file time: it lists the change and is no event.
      eventAt: newest(orders.map((o) => emittedAt(o.executionIdentity))),
      handbackAt: newest(all.map((h) => time(h.at))),
      counting,
      questions: counting?.openQuestions ?? [],
      handbackIssue: named.find((n) => n !== pr) ?? null,
    };
  };

  const linked = new Set();
  const changes = prs.map((pr) => {
    const { refs, all } = namedIssues(pr, repo);
    for (const n of all) linked.add(n);
    const textIssue = selectIssue(refs);
    // Two closing issues name no one issue, and the records of each still belong to the PR.
    const records = changeRecords(pr.number, textIssue === null ? all : [textIssue]);
    const issue = textIssue ?? ((refs.closingIssuesReferences?.length ?? 0) > 1 ? null : records.handbackIssue);
    if (issue !== null) linked.add(issue);
    return { pr, number: pr.number, issue, records };
  });
  const issueChanges = Object.keys(workOrders).map(Number)
    // A number with a claim file is a PR number.
    .filter((n) => !open.has(n) && !claims.has(n) && !linked.has(n))
    .map((n) => ({ pr: null, number: n, issue: n, records: changeRecords(null, [n]) }))
    .filter(({ number, records }) => {
      // A counting hand-back that names a PR which is not open ends the change.
      const ended = records.counting?.pr != null;
      const activeOrder = recent(emittedAt(workOrders[number].executionIdentity) ?? workOrders[number].fileAt);
      return !ended && (activeOrder || records.questions.length > 0);
    });

  const github = await readGithub(issueChanges.map((change) => change.number)).catch(() => null);
  const mergedAfter = ({ number, records }) => (github?.pullRequests?.nodes ?? []).some((merged) => {
    const { all } = namedIssues({ body: merged.body, closingIssuesReferences: merged.closingIssuesReferences?.nodes ?? [] }, repo);
    return all.includes(number) && time(merged.mergedAt) > (records.workAt ?? 0);
  });
  for (const change of issueChanges) {
    const node = github?.[`i${change.number}`] ?? null;
    if (node && (node.__typename !== "Issue" || node.state !== "OPEN")) continue;
    if (mergedAfter(change)) continue;
    changes.push({ ...change, node });
  }

  const readUnit = async ({ pr, number, issue, records, node }) => {
    const prNumber = pr?.number ?? null;
    const entry = prNumber === null ? undefined : claims.get(prNumber);
    const run = entry?.state?.activeRun ?? null;
    const claimed = recent(time(run?.updatedAt ?? run?.claimedAt)) || (entry?.state?.history ?? []).some((e) => recent(time(e?.at)));
    const here = prNumber === null || Boolean(entry?.error) || claimed || recent(records.workAt) || records.questions.length > 0;
    const active = here ? run : null;
    let error = entry?.error;
    let lane = null;
    if (here && prNumber !== null && !error) {
      try {
        lane = await readLaneInfo(prNumber);
      } catch (failure) {
        error = message(failure);
      }
    }
    const headSha = pr?.headRefOid ?? null;
    const gate = prNumber === null ? null : await readGateState(prNumber);
    const present = gate !== null && gate.headSha === headSha ? gate : null;
    // A gate decision counts only when it was read after the latest work order.
    const decides = present && time(present.readAt) > (records.workAt ?? 0) ? present : null;
    const change = prNumber === null ? `issue-${number}` : `pr-${number}`;

    let decision = null;
    if (records.questions.length > 0) {
      const [first, ...more] = records.questions;
      decision = { id: `${change}:question:${records.counting.executionIdentity}`, text: more.length ? `${first.question} and ${more.length} more` : first.question, since: records.counting.at };
    } else if (decides && (decides.blockedOn || DECISION_ACTIONS.includes(decides.nextAction))) {
      decision = { id: `${change}:blocked:${headSha}`, text: decides.reason, since: decides.readAt };
    } else if (decides?.nextAction === MERGE_ACTION && humanMergeOnly) {
      decision = { id: `${change}:merge:${headSha}`, text: "Approve the merge", since: decides.readAt };
    }

    const claimAt = newest([lane?.lastActivityAt, run?.updatedAt, run?.claimedAt, ...(entry?.state?.history ?? []).map((e) => e?.at)].map(time));
    const lastEventAt = newest([records.eventAt, records.handbackAt, time(gate?.readAt), claimAt]);
    const freshClaim = Boolean(active) && !lane?.stale;
    const base = pr?.baseRefName ?? "the base branch";
    const ciPending = deriveLoopCiStatusFromRollup(pr?.statusCheckRollup).status === "pending";
    const behind = ["BEHIND", "DIRTY"].includes(pr?.mergeStateStatus);
    const ready = present?.nextAction === MERGE_ACTION;
    const wait = ciPending ? "waits for CI" : behind ? `waits for an update from ${base}` : ready ? "ready to merge" : null;
    const silentMinutes = here && !freshClaim && lastEventAt !== null ? (now - lastEventAt) / 60_000 : 0;
    const actionText = ACTION_TEXT[present?.nextAction];
    const [state, stateText] = decision ? ["decision", "Your decision is needed"]
      : silentMinutes > SILENT_AFTER_MINUTES ? ["silent", `Silent for ${Math.floor(silentMinutes)} min${wait ? `, ${wait}` : ""}`]
      : ciPending ? ["waits_ci", "Waits for CI"]
      : behind ? ["waits_base", `Waits for an update from ${base}`]
      : ready ? ["ready_to_merge", "Ready to merge"]
      : freshClaim ? ["running", actionText ?? "Work runs"]
      : here && (records.eventAt !== null || records.counting) ?["hands_over", "Changes hands: a new coordinator starts"]
      : ["unknown", actionText ?? "No review state yet"];

    let rounds = null;
    if (here && headSha) {
      rounds = {};
      for (const name of GATES) rounds[name] = await countRounds(prNumber, name, headSha).catch(() => null);
    }
    const title = pr ? pr.title?.replace(/^\w+(\([^)]*\))?!?:\s*/, "").replace(/\s*\([^()]*\)\s*$/, "") : node?.title;

    const actions = [];
    if (decides) {
      const action = decides.nextAction === "report_blocked" && decides.blockedOn ? "unblock" : OPERATOR_ACTIONS[decides.nextAction];
      if (action) actions.push({ pr: prNumber, action, detail: action === "unblock" ? `${decides.blockedOn}: ${decides.reason}` : decides.reason, source: "gate-coordination" });
    }
    if (active && lane?.stale) actions.push({ pr: prNumber, action: "check or take over stale run", detail: `no activity for ${lane.ageMinutes} min`, source: "runner-coordination" });

    const unit = {
      pr: prNumber,
      issue,
      title: title || (pr ? `PR ${number}` : `issue ${number}`),
      url: (pr ?? node)?.url ?? null,
      author: (pr ?? node)?.author?.login ?? null,
      where: here ? "here" : "elsewhere",
      step: !pr ? "build" : state === "ready_to_merge" ? "merge" : pr.isDraft ? "draft_review" : "final_review",
      claim: { runId: active?.runId ?? null, active: Boolean(active), claimedAt: active?.claimedAt ?? null },
      idleSeconds: lane?.lastActivityAt ? Math.max(0, Math.floor((now - Date.parse(lane.lastActivityAt)) / 1000)) : null,
      lifecycleState: gate?.lifecycleState ?? null,
      nextAction: gate?.nextAction ?? null,
      rounds,
      headSha,
      mergeStateStatus: pr?.mergeStateStatus ?? null,
      stateReadAt: gate?.readAt ?? null,
      stateOfOldHead: gate ? gate.headSha !== headSha : null,
      lastEventAt: iso(lastEventAt),
      decision,
      state,
      stateText,
      ...(error ? { error } : {}),
    };
    return { unit, actions, number };
  };

  const reads = (await Promise.all(changes.map(readUnit))).sort((a, b) => a.number - b.number);
  const rank = ({ unit }) => (unit.state === "decision" ? 0 : unit.state === "silent" ? 1 : 2);
  const since = ({ unit }) => time(unit.decision?.since) ?? 0;
  const ordered = [...reads].sort((a, b) => rank(a) - rank(b) || since(a) - since(b) || a.number - b.number);
  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    silentAfterMinutes: SILENT_AFTER_MINUTES,
    release: releaseOf(github?.milestones?.nodes),
    units: ordered.map((read) => read.unit),
    operatorActions: reads.flatMap((read) => read.actions),
  };
}
