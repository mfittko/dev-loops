// Merge order (record 2996, sections 3 and 6): one merge at a time for each base branch, with the v1 base refresh, a CI
// wait and the v1 merge check. A row is written before each GitHub write. A write without a result is checked on GitHub
// before it is repeated. The turn of a base is held in memory only, so a restart reads it again from GitHub.
// `pass` must not run while a pass of the controller loop runs: both act in the worktrees of the same pull requests.
import { PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/gate-actions";
import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";
import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import type { Wait } from "./loop.mts";
import type { MergePermission, Write, openClaimStore } from "./store.mts";

type Store = ReturnType<typeof openClaimStore>;
type PrTarget = { repo: string; pr: number };
type RunChild = typeof defaultRunChild;
type State = { nextAction?: string; baseFreshness?: { status?: string }; preApprovalGate?: { currentHeadClean?: boolean } };
type PrView = { state: string; baseRefName: string; headRefOid: string; headRefName: string };
type Refresh = { ok: boolean; action?: string; reason?: string; pushed?: boolean; error?: string; recovery?: string };

export type MergeOrderOptions = {
  /** The v1 operations. The caller passes them in: a library module imports no command. */
  commands: {
    refreshBase: (target: PrTarget, seams: { cwd: string; env: NodeJS.ProcessEnv; readState: (target: PrTarget) => Promise<State>; runChild: RunChild; reconcile: (target: PrTarget, seams?: object) => Promise<unknown> }) => Promise<Refresh>;
    merge: (options: { repo: string; pr: number; humanApprovedBy: string; method: "squash"; lightweight: boolean }, runtime: { cwd: string; env: NodeJS.ProcessEnv; postMergeComment: (input: any) => Promise<void> }) => Promise<any>;
    postMergeComment: (input: any) => Promise<void>;
    /** One read of the CI of the head, without a wait. */
    watchCi: (target: PrTarget) => Promise<{ status: string; ciStatus?: string }>;
    reconcile: (target: PrTarget, seams?: object) => Promise<unknown>;
  };
  /** The next-action read of the loop. It must run in this process: the gate command releases the claim at a terminal action. */
  readState: (target: PrTarget, worktree: string) => Promise<State>;
  readPr: (target: PrTarget) => Promise<PrView>;
  worktreeOf: (target: PrTarget) => string | Promise<string>;
  /** A base refresh that needs a decision about content goes to a coordinator run. */
  startRun: (target: PrTarget, worktree: string) => Promise<unknown>;
  /** The pull request numbers in board order, when a board is configured. */
  boardOrder?: (repo: string) => Promise<number[]>;
  /** The main checkout. */
  root: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  ciTimeoutMs?: number;
  runChild?: RunChild;
};

/** `next`: another pull request of this base takes its turn. `hold`: none does in this pass. */
type Turn = "next" | "hold";

const CI_TIMEOUT_MS = 30 * 60_000;
const GIT_TIMEOUT_MS = 120_000;
const RELEASE = "operator: check the pull request on GitHub, do what is missing, then release the wait.";
const MERGE_READY: string[] = [PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY];

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const keyOf = ({ repo, pr }: PrTarget): string => `${repo}#${pr}`;
const baseOf = ({ repo, base }: { repo: string; base: string }): string => `${repo}:${base}`;

export function createMergeOrder(store: Store, options: MergeOrderOptions) {
  const { commands, root, now = Date.now, ciTimeoutMs = CI_TIMEOUT_MS, runChild = defaultRunChild } = options;
  const env = options.env ?? process.env;
  /** The pull request of each base that waits for CI after its base refresh. */
  const turns = new Map<string, { pr: number; deadline: number }>();
  /** The head for which a coordinator run was asked, so the same conflict starts one run. */
  const handedOver = new Map<string, string>();
  let waits: Wait[] = [];
  let current: Promise<Wait[]> | null = null;

  const report = ({ repo, pr }: PrTarget, name: string, detail: string, recovery?: string): void =>
    void waits.push({ repo, issue: null, pr, name, detail, ...(recovery && { recovery }) });

  /** A run that is alive or waits for its confirmation owns the worktree. */
  function busy({ repo, pr }: PrTarget): boolean {
    const claim = store.controllerTargets().find((entry) => entry.repo === repo && entry.pr === pr);
    return !claim || claim.active || store.pendingRuns().some((run) => run.repo === repo && (run.pr === pr || (claim.issue !== null && run.issue === claim.issue)));
  }

  const git = async (cwd: string, args: string[]) => runChild("git", args, gitEnvNoDirOverrides(env), undefined, { cwd, timeoutMs: GIT_TIMEOUT_MS });

  /** The push of a base refresh without a result: the same commit again is safe, then the worktree follows. */
  async function settlePush(row: Write, view: PrView): Promise<void> {
    const worktree = await options.worktreeOf(row);
    if (view.headRefOid !== row.head) {
      const push = await git(worktree, ["push", "origin", `${row.head}:refs/heads/${view.headRefName}`]);
      if (push.code !== 0) {
        if (/\[rejected\]|non-fast-forward/u.test(push.stderr)) return store.endWrite(row.id, "rejected", push.stderr.trim());
        return report(row, "push_unknown", push.stderr.trim(), "operator: fix the access to the remote; the next pass pushes the same commit.");
      }
    }
    // The refresh reset the branch after the failed push.
    const branch = (await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    if (branch === view.headRefName) await git(worktree, ["merge", "--ff-only", row.head]);
    store.endWrite(row.id, "confirmed");
    turns.set(baseOf(row), { pr: row.pr, deadline: now() + ciTimeoutMs });
  }

  /** Reads GitHub for each write without a result. */
  async function settle(): Promise<void> {
    for (const row of store.openWrites()) {
      try {
        if (row.kind === "after_merge") {
          report(row, "after_merge_unproven", `The merge of this pull request is confirmed. A comment or repository action after it has no confirmed result and is not repeated${row.detail ? `: ${row.detail}` : "."}`, RELEASE);
        } else if (row.kind === "rerun") {
          await commands.reconcile(row, { env });
          store.endWrite(row.id, "confirmed");
        } else if (row.kind === "push") {
          const view = await options.readPr(row);
          // An ended pull request needs no worktree and no further push.
          if (view.state !== "OPEN") store.endWrite(row.id, view.headRefOid === row.head ? "confirmed" : "rejected", `the pull request is ${view.state}`);
          else if (busy(row)) report(row, "push_unknown", "The push of the base refresh has no result, and the controller does not touch the worktree now.", "operator: end or confirm the run of the pull request.");
          else await settlePush(row, view);
        } else {
          const view = await options.readPr(row);
          if (view.state === "MERGED") {
            // A merge that only this read confirms ran none of its later steps to a known end.
            const after = store.beginWrite({ ...row, kind: "after_merge" });
            store.endWrite(after, "unknown", "the merge command ended before it reported them");
            store.endWrite(row.id, "confirmed");
            report(row, "after_merge_unproven", "The merge is confirmed. Its comments and repository actions have no confirmed result.", RELEASE);
          } else if (view.headRefOid !== row.head) {
            // A late first request names the old head, so it merges nothing.
            store.endWrite(row.id, "rejected", "the head moved");
          } else {
            report(row, "merge_unknown", "The merge is sent and GitHub does not show it. No other pull request merges into this base until the result is clear.", "operator: wait; the merge is repeated while it keeps its permission. Otherwise check GitHub and release the wait.");
          }
        }
      } catch (error) {
        report(row, `${row.kind}_unknown`, messageOf(error), "operator: fix the cause; the next pass reads GitHub again.");
      }
    }
  }

  async function refresh(permission: MergePermission, view: PrView, worktree: string): Promise<Turn> {
    const { repo, pr, base } = permission;
    const row = (kind: "push" | "rerun", head: string) => store.beginWrite({ repo, pr, base, kind, head });
    const recorded: RunChild = async (command, args, childEnv, stdin, spawnOptions) => {
      const call = () => runChild(command, args, childEnv, stdin, spawnOptions);
      if (command !== "git" || args[0] !== "push") return call();
      const head = (await git(worktree, ["rev-parse", "HEAD"])).stdout.trim();
      const id = row("push", head);
      const pushed = await call().catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
      const present = pushed.code === 0 || (await options.readPr(permission).catch(() => null))?.headRefOid === head;
      store.endWrite(id, present ? "confirmed" : "unknown", present ? null : pushed.stderr.trim());
      return present ? { ...pushed, code: 0 } : pushed;
    };
    const result = await commands.refreshBase({ repo, pr }, {
      cwd: worktree,
      env: gitEnvNoDirOverrides(env),
      readState: (target) => options.readState(target, worktree),
      runChild: recorded,
      reconcile: async (target, seams) => {
        const id = row("rerun", view.headRefOid);
        try {
          const answer = await commands.reconcile(target, seams);
          store.endWrite(id, "confirmed");
          return answer;
        } catch (error) {
          store.endWrite(id, "unknown", messageOf(error));
          throw error;
        }
      },
    });
    if (!result.ok) {
      report(permission, "refresh_refused", result.error ?? "The base refresh was refused.", result.recovery);
      return "next";
    }
    if (result.action === "verdict_current") {
      turns.set(baseOf(permission), { pr, deadline: now() + ciTimeoutMs });
      report(permission, "wait_for_ci", "The base is refreshed, and CI runs at the new head.");
      return "hold";
    }
    // A pushed head without a current verdict is a routine action of the loop.
    if (!result.pushed) {
      handedOver.set(keyOf(permission), view.headRefOid);
      report(permission, "coordinator_required", `The base refresh needs a coordinator run (${result.reason}).`);
      await options.startRun({ repo, pr }, worktree);
    }
    return "next";
  }

  async function merge(permission: MergePermission, view: PrView): Promise<Turn> {
    const { repo, pr, base, approvedBy } = permission;
    // Read again directly before the call: the operator can withdraw until the merge is sent.
    if (!store.mergePermissions().some((entry) => entry.repo === repo && entry.pr === pr && entry.base === base && entry.approvedBy === approvedBy)) return "next";
    const open = store.openWrites().find((entry) => entry.repo === repo && entry.pr === pr && entry.kind === "merge");
    // shortcut: the row covers the whole v1 check, so a withdrawal is refused during it; a hook of merge-pr before its write would narrow this.
    const id = open?.id ?? store.beginWrite({ repo, pr, base, kind: "merge", head: view.headRefOid });
    if (open) store.endWrite(id, "sent");
    let after: number | null = null;
    let commentFailed: string | null = null;
    const confirm = (): number => {
      // The later row first: a crash between the two leaves the merge row open, never a merge without its later row.
      after ??= store.beginWrite({ repo, pr, base, kind: "after_merge", head: view.headRefOid });
      store.endWrite(id, "confirmed");
      return after;
    };
    let result: any;
    try {
      result = await commands.merge({ repo, pr, humanApprovedBy: approvedBy, method: "squash", lightweight: true }, {
        cwd: root,
        env,
        postMergeComment: async (input) => {
          confirm();
          try {
            await commands.postMergeComment(input);
          } catch (error) {
            commentFailed = messageOf(error);
            throw error;
          }
        },
      });
    } catch (error) {
      const failure = (error as { mergePrFailure?: { merged?: boolean | null; recovery?: string } }).mergePrFailure;
      if (after !== null) {
        store.endWrite(after, "unknown", messageOf(error));
        report(permission, "after_merge_unproven", messageOf(error), RELEASE);
        return "hold";
      } else if (failure?.merged === null) {
        store.endWrite(id, "unknown", messageOf(error));
        report(permission, "merge_unknown", messageOf(error), failure.recovery);
        return "hold";
      } else {
        // Every other error of the merge means that this call sent nothing. An earlier call stays without a result.
        store.endWrite(id, open ? "unknown" : "rejected", messageOf(error));
        report(permission, "merge_refused", messageOf(error), failure?.recovery ?? "operator: fix the cause; the next pass runs the merge check again.");
      }
      return "next";
    }
    if (!result.merged) {
      store.endWrite(id, open ? "unknown" : "rejected");
      report(permission, "merge_refused", "The merge check refused.", "operator: run `merge-pr --check` for the pull request.");
      return "next";
    }
    const row = confirm();
    const failed = [commentFailed, ...[result.postMerge?.deferralFollowUp, result.postMerge?.actions].filter((step) => step?.ok === false).map((step) => step.reason ?? "a repository action failed")].filter(Boolean);
    store.endWrite(row, failed.length ? "unknown" : "confirmed", failed.join("; ") || null);
    store.withdrawMerge({ repo, pr });
    if (failed.length) report(permission, "after_merge_unproven", failed.join("; "), RELEASE);
    return "hold";
  }

  /** CI of the pull request that has the turn of its base. */
  async function awaitCi(permission: MergePermission): Promise<Turn | "green"> {
    const key = baseOf(permission);
    const turn = turns.get(key);
    if (turn?.pr !== permission.pr) return "green";
    const ci = await commands.watchCi(permission);
    // A head without a check can be one whose checks are not registered yet.
    if (ci.status === "success" && ci.ciStatus !== "none") return "green";
    if (ci.status !== "failure" && now() < turn.deadline) {
      report(permission, "wait_for_ci", "CI runs at the refreshed head.");
      return "hold";
    }
    turns.delete(key);
    if (ci.status === "failure") report(permission, "ci_failed", "CI failed at the refreshed head.");
    else report(permission, "parked", "CI did not end in time. The pull request enters the order again when it ends.");
    return "next";
  }

  async function step(permission: MergePermission): Promise<Turn> {
    const { repo, pr, base } = permission;
    // A push without a result is repeated with the same commit only, so no second refresh starts over it.
    if (busy(permission) || store.openWrites().some((row) => row.kind === "push" && row.repo === repo && row.pr === pr)) return "next";
    const view = await options.readPr(permission);
    if (view.state !== "OPEN") {
      store.withdrawMerge({ repo, pr });
      return "next";
    }
    if (view.baseRefName !== base) {
      store.withdrawMerge({ repo, pr });
      report(permission, "base_changed", `The base branch is now ${view.baseRefName}, so the merge permission for ${base} ended.`, "operator: grant the merge permission again for the new base.");
      return "next";
    }
    const ci = await awaitCi(permission);
    if (ci !== "green") return ci;
    const worktree = await options.worktreeOf(permission);
    const state = await options.readState({ repo, pr }, worktree);
    const stale = state.nextAction === PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS
      && state.baseFreshness?.status === "base_stale_integrate_first" && state.preApprovalGate?.currentHeadClean === true;
    // Any other action belongs to the loop or the operator.
    if (!stale && !MERGE_READY.includes(state.nextAction ?? "")) return "next";
    // The reads took time, and a run can have started.
    if (busy(permission)) return "next";
    if (!stale) return merge(permission, view);
    return handedOver.get(keyOf(permission)) === view.headRefOid ? "next" : refresh(permission, view, worktree);
  }

  /** The permissions of one base: its turn first, then the board position, then the number. */
  async function ordered(entries: MergePermission[]): Promise<MergePermission[]> {
    const { repo } = entries[0]!;
    const board = (await options.boardOrder?.(repo)) ?? [];
    const turn = turns.get(baseOf(entries[0]!))?.pr;
    const rank = ({ pr }: MergePermission) => (pr === turn ? -1 : board.includes(pr) ? board.indexOf(pr) : board.length);
    return entries.sort((a, b) => rank(a) - rank(b) || a.pr - b.pr);
  }

  async function run(): Promise<Wait[]> {
    waits = [];
    await settle();
    const bases = Map.groupBy(store.mergePermissions(), baseOf);
    for (const key of turns.keys()) if (!bases.get(key)?.some((entry) => entry.pr === turns.get(key)!.pr)) turns.delete(key);
    for (const [key, entries] of bases) {
      const sent = store.openWrites().find((row) => row.kind === "merge" && baseOf(row) === key);
      for (const permission of await ordered(entries)) {
        if (sent && permission.pr !== sent.pr) continue;
        try {
          if ((await step(permission)) === "hold") break;
        } catch (error) {
          report(permission, "read_failed", messageOf(error), "operator: fix the cause; the next pass tries again.");
        }
      }
    }
    return waits;
  }

  return {
    /** At most one refresh or merge for each base. A call during a pass gets that pass. */
    pass: (): Promise<Wait[]> => (current ??= run().finally(() => { current = null; })),
  };
}
