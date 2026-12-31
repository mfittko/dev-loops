// The controller loop (record 2996, sections 4 and 6): per managed target, read the state, run one action, and read
// again at the next pass. It stores no phase and no next action. A wait that it must not retry is held in memory,
// and a held pull request is read only to see its end. A failed read, a refused drop, several closing issues and a
// start that another run blocks are tried again.
import { keepSameRepoClosingRefs, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/gate-actions";
import { ROUTINE_NEXT_ACTIONS } from "../loop/_coordinator-handback.mts";
import type { Target } from "../loop/_pr-claim-rules.mts";
import { startCoordinatorRun, type Options, type Outcome, type Started } from "./coordinator-run.mts";
import type { openClaimStore } from "./store.mts";

type Store = ReturnType<typeof openClaimStore>;
type Managed = ReturnType<Store["controllerTargets"]>[number];
type PrTarget = { repo: string; pr: number };
/** Why nothing runs for a target. `name` is a next action, a refusal or one of the names of this file. */
export type Wait = { repo: string; issue: number | null; pr: number | null; name: string; detail: string; recovery?: string };
export type LoopOptions = Pick<Options, "commands" | "claudeBin" | "env"> & {
  /** The next-action read. It must run in this process: the gate command releases the claim at a terminal action. The caller sets the time limit of this read. */
  readState: (target: PrTarget, worktree: string) => Promise<{ nextAction?: string; reason?: string; recovery?: string | null }>;
  /** The GitHub read of a pull request, with `closingIssuesReferences` and `body`. */
  readPr: (target: PrTarget) => Promise<unknown>;
  worktreeOf: (target: Target) => string | Promise<string>;
};

/** A bind adds a pull request to the claim of an issue, so the issue number names that claim for its whole life. */
const keyOf = ({ repo, issue, pr }: Managed): string => (issue === null ? `${repo}#pr${pr}` : `${repo}#issue${issue}`);
const waitOf = ({ repo, issue, pr }: Managed, name: string, detail: string, recovery?: string): Wait =>
  ({ repo, issue, pr, name, detail, ...(recovery && { recovery }) });

export function createControllerLoop(store: Store, options: LoopOptions) {
  const running = new Map<string, { run: Started; settled: Promise<void> }>();
  const held = new Map<string, Wait>();
  let current: Promise<Wait[]> | null = null;
  let closed = false;

  function track(key: string, claim: Managed, run: Started): void {
    const hold = (name: string, detail: string) => void held.set(key, waitOf(claim, name, detail));
    const settled = run.done.then(
      (outcome: Outcome) => {
        // A run without a packet waits in the store, so it needs no hold here.
        if (!outcome.ok) return;
        const { packet } = outcome;
        if (packet.openQuestions?.length) hold("open_questions", JSON.stringify(packet.openQuestions));
        else if (claim.pr === null && packet.pr == null) hold("pre_pr_handback", `Run ${outcome.runId} handed back without a pull request (next action ${packet.nextAction}).`);
      },
      (error: Error) => hold("run_failed", error.message),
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
    if (claim.pr === null || claim.active) return wait;
    const target = { repo: claim.repo, pr: claim.pr };
    try {
      const { nextAction } = await options.readState(target, await options.worktreeOf(target));
      return nextAction === PR_CHECKPOINT_ACTION.REPORT_DONE ? drop(claim, target) : wait;
    } catch {
      return wait;
    }
  }

  /** One action for an idle target. Returns why it waits, or null when it started a run or left the controller. */
  async function act(key: string, claim: Managed): Promise<Wait | null> {
    const hold = (name: string, detail: string): Wait => {
      const wait = waitOf(claim, name, detail);
      held.set(key, wait);
      return wait;
    };
    const target: Target = claim.pr === null ? { repo: claim.repo, issue: claim.issue as number } : { repo: claim.repo, pr: claim.pr };
    let worktree: string;
    let linkedIssue: number | null = null;
    try {
      worktree = await options.worktreeOf(target);
      // An issue without a pull request has no gate state: its action is a coordinator.
      if (claim.pr !== null) {
        const prTarget = { repo: claim.repo, pr: claim.pr };
        const { nextAction, reason, recovery } = await options.readState(prTarget, worktree);
        if (!nextAction) return waitOf(claim, "read_failed", "The state read named no next action.");
        if (nextAction === PR_CHECKPOINT_ACTION.REPORT_DONE) return drop(claim, prTarget);
        if (nextAction === PR_CHECKPOINT_ACTION.WAIT_FOR_CI || !(ROUTINE_NEXT_ACTIONS as readonly string[]).includes(nextAction)) {
          return waitOf(claim, nextAction, reason || `The next action is ${nextAction}.`, recovery ?? undefined);
        }
        const answer = (await options.readPr(prTarget)) as { closingIssuesReferences?: unknown; body?: unknown } | null | undefined;
        // An incomplete answer would read as "no linked issue" and skip the block of that issue's run.
        if (!Array.isArray(answer?.closingIssuesReferences) || typeof answer.body !== "string") return waitOf(claim, "read_failed", "The pull request read named no closing references or no body.");
        const facts = keepSameRepoClosingRefs(answer, claim.repo);
        try {
          linkedIssue = selectPrClosingIssue(facts, claim.issue ?? undefined) ?? null;
        } catch (error) {
          return waitOf(claim, "several_closing_issues", (error as Error).message, "operator: leave one closing reference on the pull request on GitHub; the next pass reads it again.");
        }
      }
    } catch (error) {
      return waitOf(claim, "read_failed", (error as Error).message);
    }
    if (closed) return null;
    try {
      const run = await startCoordinatorRun(store, target, { commands: options.commands, claudeBin: options.claudeBin, env: options.env, worktree, linkedIssue });
      if (!run.ok) {
        const wait = waitOf(claim, run.error as string, run.message as string, run.recovery);
        // The blocking run can end or be confirmed without a change of this claim, so the next pass tries again.
        if (run.error !== "run_active" && run.error !== "unconfirmed_run") held.set(key, wait);
        return wait;
      }
      track(key, claim, run);
      return null;
    } catch (error) {
      return hold("start_failed", (error as Error).message);
    }
  }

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
      const pending = unconfirmed.find((run) => run.repo === claim.repo && ((claim.pr !== null && run.pr === claim.pr) || (claim.issue !== null && run.issue === claim.issue)));
      const kept = held.get(key);
      const wait = pending ? waitOf(claim, "unconfirmed_run", pending.message, pending.recovery)
        : kept ? await recheck(claim, kept)
          : claim.active ? waitOf(claim, "run_active", "A run that this loop did not start holds the claim.") : await act(key, claim);
      if (wait) waits.push(wait);
    }
    return waits;
  }

  /** Resolves when no run of this loop is left. */
  const settled = async (): Promise<void> => void (await Promise.all([...running.values()].map((entry) => entry.settled)));

  return {
    /** One read and at most one action per target. A call during a pass gets that pass, so no target starts twice. */
    pass: (): Promise<Wait[]> => {
      if (closed) return Promise.resolve([]);
      current ??= readAll().finally(() => { current = null; });
      return current;
    },
    settled,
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
      if (failed[0]) throw new Error(failed[0][1].detail);
    },
  };
}
