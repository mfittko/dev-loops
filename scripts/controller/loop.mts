// The controller loop (record 2996, sections 4 and 6): per managed target, read the state, run one action, and read
// again at the next pass. It stores no phase and no next action. A wait that it must not retry is held in memory,
// and a held pull request is read only to see its end. A failed read, a refused drop, several closing issues, a
// start that another run blocks and a repeated run are read again. The count of repeated runs is in memory too.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { keepSameRepoClosingRefs, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/gate-actions";
import { ROUTINE_NEXT_ACTIONS } from "../loop/_coordinator-handback.mts";
import type { Target } from "../loop/_pr-claim-rules.mts";
import { startCoordinatorRun, type HarnessCause, type Options, type Outcome, type Started } from "./coordinator-run.mts";
import { operatorRefusal } from "./lock.mts";
import type { openClaimStore } from "./store.mts";

type Store = ReturnType<typeof openClaimStore>;
type Managed = ReturnType<Store["controllerTargets"]>[number];
type PrTarget = { repo: string; pr: number };
/** Why nothing runs for a target. `name` is a next action, a refusal or one of the names of this file. */
export type Wait = { repo: string; issue: number | null; pr: number | null; name: string; detail: string; recovery?: string };
export type LoopOptions = Pick<Options, "commands" | "claudeBin" | "env"> & {
  /** The next-action read. It must run in this process: the gate command releases the claim at a terminal action. The caller sets the time limit of this read. */
  readState: (target: PrTarget, worktree: string) => Promise<{ nextAction?: string; reason?: string; recovery?: string | null; preApprovalGate?: { currentHeadClean?: boolean } }>;
  /** The GitHub read of a pull request, with `closingIssuesReferences`, `body` and `headRefOid`. */
  readPr: (target: PrTarget) => Promise<unknown>;
  /** `read` asks for a state read only. A run starts only in the answer without it, which is never the main checkout. */
  worktreeOf: (target: Target, read?: boolean) => string | Promise<string>;
};

/** A start without a state read: the resume of the operator, which can confirm a run, or a run for the merge order. */
type Direct = { resumes?: string };

/** A bind adds a pull request to the claim of an issue, so the issue number names that claim for its whole life. */
const keyOf = ({ repo, issue, pr }: Managed): string => (issue === null ? `${repo}#pr${pr}` : `${repo}#issue${issue}`);
const waitOf = ({ repo, issue, pr }: Managed, name: string, detail: string, recovery?: string): Wait =>
  ({ repo, issue, pr, name, detail, ...(recovery && { recovery }) });
/** A stored wait text holds no head, and the reasons of the state read in `packages/core` name one. */
const withoutHead = (text: string): string => text.replace(/\bhead [0-9a-f]{40,64}\b/g, "the current head").replace(/\b[0-9a-f]{40,64}\b/g, "an earlier head");
/** A recovery is a command or an exact grant question, so a rewritten head breaks it. One with a commit id is replaced as a whole. */
const storedRecovery = (recovery: string, { repo, pr }: PrTarget): string => /\b[0-9a-f]{40,64}\b/.test(recovery)
  ? `operator: run \`dev-loops loop gate-coordination --repo ${repo} --pr ${pr}\`; it prints the exact recovery for the current head.` : recovery;
const matches = (claim: Managed, target: Target): boolean => claim.repo === target.repo && (target.pr === undefined ? claim.issue === target.issue : claim.pr === target.pr);
const refused = (target: Target, name: string, detail: string, recovery?: string): Wait =>
  waitOf({ repo: target.repo, issue: target.issue ?? null, pr: target.pr ?? null, active: false }, name, detail, recovery);
const notManaged = (target: Target): Wait => refused(target, "not_managed", "The controller does not manage this target.", "operator: run `start` for it.");

export function createControllerLoop(store: Store, options: LoopOptions) {
  const running = new Map<string, { run: Started; settled: Promise<void> }>();
  const held = new Map<string, Wait>();
  /** Per target: the head and next action of its last routine start, and how many runs of them ended with a packet. */
  const repeats = new Map<string, { at: string; ended: number }>();
  /** By run ID: why the harness could not work. The wait is open while one of these runs is unconfirmed. */
  const causes = new Map<string, HarnessCause>();
  let current: Promise<Wait[]> | null = null;
  let closed = false;

  /** The named wait of the runs that ended for a missing login or a used-up quota. */
  function harnessWait(claim: Managed, runs: ReturnType<Store["pendingRuns"]>): Wait {
    // The first run names the wait, and the text names every distinct cause.
    const { name } = causes.get(runs[0]!.runId)!;
    const details = [...new Set(runs.map((run) => causes.get(run.runId)!.detail))];
    const named = runs.map((run) => `Run ${run.runId} (start commit ${run.startCommit}${run.clean ? "" : ", with uncommitted changes"}, worktree ${run.worktree})`);
    return waitOf(claim, name, `${details.join(" ")} ${named.join(", ")} ended for ${details.length > 1 ? "these causes" : "this"}, and commands of such a run can still work. The controller starts no coordinator until the operator confirms the end.`,
      "operator: log in or wait for the reset, check that no command of these runs is left, then run `dev-loops controller resume`. It confirms all of them; with --pr or --issue it confirms one.");
  }

  /** `count` is the repeat count that this run adds to. A run for the merge order or a resume has none. */
  function track(key: string, claim: Managed, run: Started, count?: { ended: number }): void {
    const hold = (name: string, detail: string, recovery?: string) => void held.set(key, waitOf(claim, name, detail, recovery));
    const settled = run.done.then(
      (outcome: Outcome) => {
        // A run without a packet waits in the store, so it needs no hold here. Its harness cause is kept in memory.
        if (!outcome.ok) return void (outcome.cause && causes.set(outcome.runId, outcome.cause));
        if (count) count.ended += 1;
        const { packet } = outcome;
        if (packet.openQuestions?.length) hold("open_questions", JSON.stringify(packet.openQuestions));
        else if (claim.pr === null && packet.pr == null) hold("pre_pr_handback", `Run ${outcome.runId} handed back without a pull request.`);
      },
      (error: Error) => hold("run_failed", `The end of run ${run.runId} of ${claim.pr === null ? `issue ${claim.repo}#${claim.issue}` : `PR ${claim.repo}#${claim.pr}`} could not be recorded: ${error.message}.`,
        "operator: stop the controller with Ctrl-C, start it with `dev-loops controller run`, then confirm with `resume`."),
    ).finally(() => void running.delete(key));
    running.set(key, { run, settled });
  }

  /** Drops the claim of an ended pull request. A refusal is not held, so the next pass tries again. */
  function drop(claim: Managed, target: PrTarget): Wait | null {
    const dropped = store.drop(target);
    return dropped.ok ? null : waitOf(claim, dropped.error as string, dropped.message as string, dropped.recovery);
  }

  /** A held target starts nothing. Its pull request can still end, and then the claim is dropped. */
  async function recheck(claim: Managed, kept: Wait): Promise<Wait | null> {
    const wait = { ...kept, issue: claim.issue, pr: claim.pr };
    // An unrecorded run end keeps its claim until the shutdown names it.
    if (claim.pr === null || claim.active || kept.name === "run_failed") return wait;
    const target = { repo: claim.repo, pr: claim.pr };
    try {
      const { nextAction } = await options.readState(target, await options.worktreeOf(target, true));
      return nextAction === PR_CHECKPOINT_ACTION.REPORT_DONE ? drop(claim, target) : wait;
    } catch {
      return wait;
    }
  }

  /** One action for an idle target. Returns why it waits, or null when it started a run or left the controller. */
  async function act(key: string, claim: Managed, direct?: Direct): Promise<Wait | null> {
    const hold = (name: string, detail: string): Wait => {
      const wait = waitOf(claim, name, detail);
      held.set(key, wait);
      return wait;
    };
    const target: Target = claim.pr === null ? { repo: claim.repo, issue: claim.issue as number } : { repo: claim.repo, pr: claim.pr };
    let worktree: string;
    let linkedIssue: number | null = null;
    let at: string | null = null;
    try {
      // An issue without a pull request has no gate state: its action is a coordinator.
      if (claim.pr !== null) {
        const prTarget = { repo: claim.repo, pr: claim.pr };
        let next: string | undefined;
        if (!direct) {
          const { nextAction, reason, recovery, preApprovalGate } = await options.readState(prTarget, await options.worktreeOf(target, true));
          if (!nextAction) return waitOf(claim, "read_failed", "The state read named no next action.");
          if (nextAction === PR_CHECKPOINT_ACTION.REPORT_DONE) return drop(claim, prTarget);
          // The merge order refreshes this base itself, so the text names no manual integration.
          if (nextAction === PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS && preApprovalGate?.currentHeadClean === true) {
            return waitOf(claim, "stale_base", "The pull request needs its base integrated, and its verdict is clean. The controller refreshes the base once the pull request has a merge permission.");
          }
          if (nextAction === PR_CHECKPOINT_ACTION.WAIT_FOR_CI || !(ROUTINE_NEXT_ACTIONS as readonly string[]).includes(nextAction)) {
            const stored = recovery ? storedRecovery(recovery, prTarget) : undefined;
            // A reason can hold the recovery (a refused gate round), so it is replaced there too, before the commit ids go.
            const said = recovery && stored ? reason?.replaceAll(recovery, () => stored) : reason;
            return waitOf(claim, nextAction, withoutHead(said || "The state read gave no reason, and the controller starts no run for this step."), stored);
          }
          next = nextAction;
        }
        const answer = (await options.readPr(prTarget)) as { closingIssuesReferences?: unknown; body?: unknown; headRefOid?: unknown } | null | undefined;
        // An incomplete answer would read as "no linked issue" and skip the block of that issue's run.
        if (!Array.isArray(answer?.closingIssuesReferences) || typeof answer.body !== "string") return waitOf(claim, "read_failed", "The pull request read named no closing references or no body.");
        const facts = keepSameRepoClosingRefs(answer, claim.repo);
        try {
          linkedIssue = selectPrClosingIssue(facts, claim.issue ?? undefined) ?? null;
        } catch (error) {
          return waitOf(claim, "several_closing_issues", (error as Error).message, "operator: leave one closing reference on the pull request on GitHub; the next pass reads it again.");
        }
        if (next) {
          at = `${answer.headRefOid} ${next}`;
          const count = repeats.get(key);
          // Not held: a new head or another next action must still start.
          if (count?.at === at && count.ended >= 2) {
            return waitOf(claim, "repeated_run", "Two runs in a row ended with a packet and moved nothing, so no third one starts.", "operator: check why the pull request does not move, then confirm with `resume`.");
          }
        }
      }
      worktree = await options.worktreeOf(target);
    } catch (error) {
      return waitOf(claim, "read_failed", (error as Error).message);
    }
    // Null means "started" to a direct caller.
    if (closed) return direct ? waitOf(claim, "controller_stopping", "The controller is stopping, so it started no run.", "operator: start it with `controller run`, then repeat the command.") : null;
    // Every start of the loop and of the merge order passes here. Only the resume of such a run starts during the wait.
    const waiting = store.pendingRuns().filter((run) => causes.has(run.runId));
    if (waiting.length > 0 && !causes.has(direct?.resumes ?? "")) return harnessWait(claim, waiting);
    try {
      const run = await startCoordinatorRun(store, target, { commands: options.commands, claudeBin: options.claudeBin, env: options.env, worktree, linkedIssue, resumes: direct?.resumes });
      if (!run.ok) {
        const wait = waitOf(claim, run.error as string, run.message as string, run.recovery);
        // The blocking run can end or be confirmed without a change of this claim, so the next pass tries again.
        if (run.error !== "run_active" && run.error !== "unconfirmed_run") held.set(key, wait);
        return wait;
      }
      if (at !== null && repeats.get(key)?.at !== at) repeats.set(key, { at, ended: 0 });
      track(key, claim, run, at === null ? undefined : repeats.get(key));
      return null;
    } catch (error) {
      return hold("start_failed", (error as Error).message);
    }
  }

  const pendingOf = (claim: Managed, unconfirmed: ReturnType<Store["pendingRuns"]>) =>
    unconfirmed.find((run) => run.repo === claim.repo && ((claim.pr !== null && run.pr === claim.pr) || (claim.issue !== null && run.issue === claim.issue)));

  async function readAll(): Promise<Wait[]> {
    const claims = store.controllerTargets();
    const managed = new Set(claims.map(keyOf));
    for (const key of held.keys()) if (!managed.has(key)) held.delete(key);
    const unconfirmed = store.pendingRuns();
    // Taken with the two reads above: a run that ends during this pass is still this loop's run in them.
    const busy = new Set(running.keys());
    const waits: Wait[] = [];
    for (const claim of claims) {
      if (closed) break;
      const key = keyOf(claim);
      if (busy.has(key)) continue;
      const pending = pendingOf(claim, unconfirmed);
      const kept = held.get(key);
      const wait = pending ? (causes.has(pending.runId) ? harnessWait(claim, [pending]) : waitOf(claim, "unconfirmed_run", `${pending.message} Its output is in ${path.join(store.dir, "runs", `${pending.runId}.log`)}.`, pending.recovery))
        : kept ? await recheck(claim, kept)
          : claim.active ? waitOf(claim, "run_active", "A run that this loop did not start holds the claim.") : await act(key, claim);
      if (wait) waits.push(wait);
    }
    return waits;
  }

  /** Resolves when no run of this loop is left. */
  const settled = async (): Promise<void> => void (await Promise.all([...running.values()].map((entry) => entry.settled)));
  const claimOf = (target: Target): Managed | undefined => store.controllerTargets().find((claim) => matches(claim, target));

  return {
    /** One read and at most one action per target. A call during a pass gets that pass, so no target starts twice. */
    pass: (): Promise<Wait[]> => {
      if (closed) return Promise.resolve([]);
      current ??= readAll().finally(() => { current = null; });
      return current;
    },
    settled,
    /** The held waits, with the present numbers of their claims. */
    heldWaits: (): Wait[] => store.controllerTargets().flatMap((claim) => {
      const kept = held.get(keyOf(claim));
      return kept ? [{ ...kept, issue: claim.issue, pr: claim.pr }] : [];
    }),
    /** Takes the target into the controller. The next pass acts on it. */
    manage: (target: Target): Wait | null => {
      if (claimOf(target)) return null;
      const runId = `ctl-start-${randomUUID()}`;
      const claimed = store.controllerManage(target, { runId });
      return claimed.ok ? null : refused(target, claimed.error as string, claimed.message as string, claimed.recovery);
    },
    /**
     * The operator confirms. It releases the open writes, the repeat count and each held wait of the target, except
     * the wait for an end that could not be recorded. `runId` is the run that the operator confirms: when it still
     * waits for its confirmation, one new run starts. A run that came to wait later is not confirmed, and a write
     * above `writeId` is not released. The writes of a pull request can outlive its claim.
     */
    resume: async (target: Target, runId: string | null = null, writeId?: number): Promise<Wait | null> => {
      const claim = claimOf(target);
      const pr = target.pr ?? claim?.pr;
      const released = pr != null && store.releaseWrites({ repo: target.repo, pr }, writeId) > 0;
      if (!claim) return released ? null : notManaged(target);
      const key = keyOf(claim);
      repeats.delete(key);
      if (held.get(key)?.name !== "run_failed") held.delete(key);
      const pending = pendingOf(claim, store.pendingRuns().filter((run) => run.runId === runId));
      return pending && !running.has(key) && !held.has(key) ? act(key, claim, { resumes: pending.runId }) : null;
    },
    /** A run for the merge order, outside the next-action routing. A held wait and an unconfirmed run start nothing. */
    startRun: async (target: PrTarget): Promise<{ ok: boolean; error?: string; message?: string; recovery?: string }> => {
      const claim = claimOf(target);
      if (closed || !claim) return { ok: false, error: "not_started", message: "The controller stops, or does not manage this pull request." };
      const key = keyOf(claim);
      const wait = running.has(key) ? refused(target, "run_active", "A run of this pull request still runs.") : held.get(key) ?? await act(key, claim, {});
      return wait ? { ok: false, error: wait.name, message: wait.detail, recovery: wait.recovery } : { ok: true };
    },
    /** Ends the coordinator of the target. Its run then waits for the confirmation. */
    stop: async (target: Target): Promise<Wait | null> => {
      const claim = claimOf(target);
      const entry = claim && running.get(keyOf(claim));
      if (!entry) return refused(target, "no_run", "No run of this controller runs for the target.", "operator: run `status` to see what it waits for.");
      await entry.run.stop();
      return null;
    },
    /** Starts nothing more. The runs go on. */
    close: (): void => { closed = true; },
    stopRuns: (): Promise<unknown> => Promise.allSettled([...running.values()].map(({ run }) => run.stop())),
    runCount: (): number => running.size,
    /** Starts nothing more, then waits for the coordinators or stops them, as the operator chooses. */
    shutdown: async (mode: "wait" | "stop"): Promise<void> => {
      closed = true;
      const ends = () => Promise.allSettled([...running.values()].map(({ run }) => (mode === "stop" ? run.stop() : run.done)));
      // Taken before the wait for the pass: a run that ends during it leaves `running`.
      const present = ends();
      // A start that is under way ends first, so its run is in `running`. Its own caller gets its error.
      await current?.catch(() => {});
      await present;
      await ends();
      await settled();
      // No pass can read a hold after this, so a failed end is thrown once, also when its run ended before this call.
      const failed = [...held].filter(([, wait]) => wait.name === "run_failed");
      for (const [key] of failed) held.delete(key);
      if (failed.length === 0) return;
      throw operatorRefusal(
        `${failed.map(([, wait]) => wait.detail).join(" ")} The next start of the controller shows each of these runs as interrupted.`,
        "Start the controller with `dev-loops controller run`, then confirm each named run with `resume`.",
      );
    },
  };
}
