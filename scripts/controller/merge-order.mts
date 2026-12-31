// Merge order (record 2996, sections 3 and 6): one merge at a time for each base branch, with the v1 base refresh, a CI
// wait and the v1 merge check. A row is written before each GitHub write. A write without a result is checked on GitHub
// before it is repeated. The turn of a base is held in memory only, so a restart orders the base again.
// `pass` must not run while a pass of the controller loop runs: both act in the worktrees of the same pull requests.
import { keepSameRepoClosingRefs, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/gate-actions";
import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";
import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mts";
import type { Wait } from "./loop.mts";
import type { MergePermission, Write, openClaimStore } from "./store.mts";

type Store = ReturnType<typeof openClaimStore>;
type PrTarget = { repo: string; pr: number };
type RunChild = typeof defaultRunChild;
type State = { nextAction?: string; preApprovalGate?: { currentHeadClean?: boolean } };
/** `closingIssuesReferences` and `body` name the linked issue, whose run can block the worktree. */
type PrView = { state: string; baseRefName: string; headRefOid: string; headRefName: string; closingIssuesReferences: unknown[]; body: string };
type Refresh = { ok: boolean; action?: string; reason?: string; pushed?: boolean; error?: string; conflictFiles?: string[]; recovery?: string };
type Started = { ok: boolean; error?: string; message?: string; recovery?: string };

export type MergeOrderOptions = {
  /** The v1 operations. The caller passes them in: a library module imports no command. */
  commands: {
    refreshBase: (target: PrTarget, seams: { cwd: string; env: NodeJS.ProcessEnv; readState: (target: PrTarget) => Promise<State>; runChild: RunChild; reconcile: (target: PrTarget, seams?: object) => Promise<unknown> }) => Promise<Refresh>;
    merge: (options: { repo: string; pr: number; humanApprovedBy: string; method: "squash"; lightweight: boolean }, runtime: { cwd: string; env: NodeJS.ProcessEnv; postMergeComment: (input: any) => Promise<void>; checkOperatorPathCommits: (input: any) => any }) => Promise<any>;
    /** `resolveOperatorPathRefusal`, the last wrappable check of the v1 merge that returns its own reason and recovery. */
    checkOperatorPathCommits: (input: any) => { reason: string; recovery?: string } | null;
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
  startRun: (target: PrTarget, worktree: string) => Promise<Started>;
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
const CHILD_TIMEOUT_MS = 120_000;
const RELEASE = "operator: check the pull request on GitHub, do what is missing, then release the wait.";
/** A merge without a result: one detail and one recovery, in the pass that loses it and in every later one. */
const MERGE_UNKNOWN = "The merge is sent and GitHub does not show it. No other pull request merges into this base until the result is clear.";
const MERGE_UNKNOWN_RECOVERY = "operator: wait; the merge is repeated while it keeps its permission and no other open merge holds the base. Otherwise check GitHub and release the wait.";
const MERGE_READY: string[] = [PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY];

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const keyOf = ({ repo, pr }: PrTarget): string => `${repo}#${pr}`;
const baseOf = ({ repo, base }: { repo: string; base: string }): string => `${repo}:${base}`;

export function createMergeOrder(store: Store, options: MergeOrderOptions) {
  const { commands, root, now = Date.now, ciTimeoutMs = CI_TIMEOUT_MS, runChild = defaultRunChild } = options;
  const env = options.env ?? process.env;
  /** The pull request of each base that waits for CI after its base refresh. */
  const turns = new Map<string, { pr: number; deadline: number }>();
  /** The head and base branch for which a coordinator run started, so the same conflict starts one run. `resolved`: the answer was `conflicts_resolved`. */
  const handedOver = new Map<string, { head: string; base: string; resolved: boolean }>();
  /** The bases with a merge of this pass that landed: a later store error must not let another pull request take its turn. */
  const landed = new Set<string>();
  /** For each open merge row: the base of its pull request on GitHub, which the row holds too in this pass. `null`: not read, so every base of the repository. */
  const alsoHeld = new Map<number, string | null>();
  let waits: Wait[] = [];
  let current: Promise<Wait[]> | null = null;

  const report = ({ repo, pr }: PrTarget, name: string, detail: string, recovery?: string): void =>
    void waits.push({ repo, issue: null, pr, name, detail, ...(recovery && { recovery }) });

  /** A run that is alive or waits for its confirmation owns the worktree. */
  function busy({ repo, pr }: PrTarget, view: PrView, worktree: string): boolean {
    const claim = store.controllerTargets().find((entry) => entry.repo === repo && entry.pr === pr);
    if (!claim || claim.active) return true;
    // An incomplete answer would read as "no linked issue" and skip the block of that issue's run.
    if (!Array.isArray(view.closingIssuesReferences) || typeof view.body !== "string") throw new Error("The pull request read named no closing references or no body.");
    const linkedIssue = selectPrClosingIssue(keepSameRepoClosingRefs(view, repo), claim.issue ?? undefined) ?? null;
    return store.runBlocks({ repo, pr }, { worktree, linkedIssue });
  }

  /** A child of a worktree, with a time limit. */
  const childIn = (cwd: string): RunChild => (command, args, childEnv = env, stdin, spawnOptions) =>
    runChild(command, args, command === "git" ? gitEnvNoDirOverrides(childEnv) : childEnv, stdin, { cwd, timeoutMs: CHILD_TIMEOUT_MS, ...spawnOptions });
  const git = (cwd: string, args: string[]) => childIn(cwd)("git", args);

  /** The push of a base refresh without a result: the same commit again is safe, then the worktree follows. */
  async function settlePush(row: Write, view: PrView, worktree: string): Promise<void> {
    if (view.headRefOid !== row.head) {
      // An empty source would delete the branch.
      if (!FULL_HEAD_SHA_RE.test(row.head)) return report(row, "push_unknown", `The push row names no full commit SHA: ${JSON.stringify(row.head)}.`, RELEASE);
      const push = await git(worktree, ["push", "origin", `${row.head}:refs/heads/${view.headRefName}`]);
      if (push.code !== 0) {
        if (/\[rejected\]|non-fast-forward/u.test(push.stderr)) return store.endWrite(row.id, "rejected", push.stderr.trim());
        return report(row, "push_unknown", push.stderr.trim(), "operator: fix the access to the remote; the next pass pushes the same commit.");
      }
    }
    // The refresh reset the branch after the failed push. A worktree that does not follow is refused by the next refresh.
    const branch = (await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    if (branch === view.headRefName) await git(worktree, ["merge", "--ff-only", row.head]);
    // The refresh ran no gate evidence check for this head. Its row comes first, so a crash keeps it.
    store.beginWrite({ repo: row.repo, pr: row.pr, base: row.base, kind: "rerun", head: row.head });
    store.endWrite(row.id, "confirmed");
    turns.set(baseOf(row), { pr: row.pr, deadline: now() + ciTimeoutMs });
  }

  const isOpen = ({ id }: Write): boolean => store.openWrites().some((row) => row.id === id);
  /** Read again directly before a write: the permission can end during the pass. */
  const permitted = ({ repo, pr, base, approvedBy }: MergePermission): boolean =>
    store.mergePermissions().some((entry) => entry.repo === repo && entry.pr === pr && entry.base === base && entry.approvedBy === approvedBy);

  /** Reads GitHub for each write without a result. */
  async function settle(): Promise<void> {
    for (const row of store.openWrites()) {
      try {
        if (row.kind === "after_merge") {
          report(row, "after_merge_unproven", `The merge of this pull request is confirmed. A comment or repository action after it has no confirmed result and is not repeated${row.detail ? `: ${row.detail}` : "."}`, RELEASE);
          continue;
        }
        // Until this read succeeds, the merge can land in any base of the repository.
        if (row.kind === "merge") alsoHeld.set(row.id, null);
        const view = await options.readPr(row);
        if (row.kind === "merge") {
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
            alsoHeld.set(row.id, baseOf({ repo: row.repo, base: view.baseRefName }));
            report(row, "merge_unknown", MERGE_UNKNOWN, MERGE_UNKNOWN_RECOVERY);
          }
          continue;
        }
        const present = view.headRefOid === row.head;
        // Any approver counts: a new grant for the same base still allows the push.
        const allowed = (): boolean => store.mergePermissions().some((entry) => entry.repo === row.repo && entry.pr === row.pr && entry.base === row.base);
        const WITHDRAWN = "the merge permission was withdrawn or changed";
        // An ended pull request needs no worktree and no further write. Nor does a missing push to a changed base or without a merge permission.
        if (view.state !== "OPEN" || (row.kind === "push" && !present && (view.baseRefName !== row.base || !allowed()))) {
          store.endWrite(row.id, row.kind === "push" && present ? "confirmed" : "rejected", view.state !== "OPEN" ? `the pull request is ${view.state}` : view.baseRefName !== row.base ? "the base branch changed" : WITHDRAWN);
          continue;
        }
        const worktree = await options.worktreeOf(row);
        if (busy(row, view, worktree)) {
          if (row.kind === "push") report(row, "push_unknown", "The push of the base refresh has no result, and the controller does not touch the worktree now.", "operator: end or confirm the run of the pull request.");
        } else if (row.kind === "push") {
          // An operator can release the row or withdraw the permission during the reads.
          if (isOpen(row)) await (present || allowed() ? settlePush(row, view, worktree) : store.endWrite(row.id, "rejected", WITHDRAWN));
        } else if ((await options.readState(row, worktree)).preApprovalGate?.currentHeadClean === true && isOpen(row)) {
          // Only a clean verdict at the present head gives the check something to report.
          await commands.reconcile(row, { env: gitEnvNoDirOverrides(env), runChild: childIn(worktree) });
          store.endWrite(row.id, "confirmed");
        }
      } catch (error) {
        report(row, `${row.kind}_unknown`, messageOf(error), "operator: fix the cause; the next pass reads GitHub again.");
      }
    }
  }

  async function refresh(permission: MergePermission, view: PrView, worktree: string): Promise<Turn> {
    const { repo, pr, base } = permission;
    const repeated = (cause: string | undefined, recovery: string) =>
      report(permission, "coordinator_required", `A coordinator run started for this head, and the base refresh still needs it: ${cause}.`, recovery);
    const resolveConflict = "operator: merge the base into the branch, resolve the conflict and push.";
    const known = handedOver.get(keyOf(permission));
    const handed = known?.head === view.headRefOid && known.base === base ? known : null;
    // shortcut: a resolved conflict is thrown away by the refresh, so the same head is not resolved again on the same base branch, also when that branch gets new commits.
    if (handed?.resolved) {
      repeated("conflicts_resolved", resolveConflict);
      return "next";
    }
    const row = (kind: "push" | "rerun", head: string) => store.beginWrite({ repo, pr, base, kind, head });
    let pushedHead = view.headRefOid;
    let wrote = false;
    let owed: number | null = null;
    const recorded: RunChild = async (command, args, childEnv, stdin, spawnOptions) => {
      const call = () => runChild(command, args, childEnv, stdin, spawnOptions);
      if (command !== "git" || args[0] !== "push") return call();
      const parsed = await git(worktree, ["rev-parse", "HEAD"]);
      const head = parsed.stdout.trim();
      // No row, no push.
      if (parsed.code !== 0 || !FULL_HEAD_SHA_RE.test(head)) return { code: 1, stdout: "", stderr: `git rev-parse HEAD gave no full commit SHA: ${parsed.stderr.trim()}` };
      if (!permitted(permission)) return { code: 1, stdout: "", stderr: "the merge permission was withdrawn or changed" };
      const id = row("push", head);
      wrote = true;
      const pushed = await call().catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
      const present = pushed.code === 0 || (await options.readPr(permission).catch(() => null))?.headRefOid === head;
      if (present) {
        pushedHead = head;
        // The owed evidence check has its row before the push is confirmed, so a failure or a crash keeps it.
        owed = row("rerun", head);
        // Whatever the refresh answers next, CI runs at the pushed head.
        turns.set(baseOf(permission), { pr, deadline: now() + ciTimeoutMs });
      }
      store.endWrite(id, present ? "confirmed" : "unknown", present ? null : pushed.stderr.trim());
      return present ? { ...pushed, code: 0 } : pushed;
    };
    const result = await commands.refreshBase({ repo, pr }, {
      cwd: worktree,
      env: gitEnvNoDirOverrides(env),
      readState: (target) => options.readState(target, worktree),
      runChild: recorded,
      reconcile: async (target, seams) => {
        const id = owed ?? row("rerun", pushedHead);
        owed = null;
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
      // After a push row the controller repeats the step itself, so the recovery of the refresh does not apply.
      report(permission, "refresh_refused", result.error ?? "The base refresh was refused.", wrote ? "operator: fix the cause; the next pass checks the push on GitHub and continues with the same commit." : result.recovery);
      // A pushed or open refresh holds its base for the rest of the pass.
      return wrote || result.pushed ? "hold" : "next";
    }
    if (result.action === "verdict_current") {
      turns.set(baseOf(permission), { pr, deadline: now() + ciTimeoutMs });
      report(permission, "wait_for_ci", "The base is refreshed, and CI runs at the new head.");
      return "hold";
    }
    // A pushed head without a current verdict is a routine action of the loop.
    if (!result.pushed) {
      // One run for each head and base branch. A `resolver_error` refresh is tried again in every pass, so a clean merge needs no run.
      const resolved = result.reason === "conflicts_resolved";
      const cause = result.error ?? result.reason;
      if (handed) {
        handed.resolved = resolved;
        const retry = "Each pass also tries the refresh again.";
        if (resolved) repeated(cause, resolveConflict);
        else repeated(cause, result.conflictFiles?.length ? `${resolveConflict} ${retry}` : "operator: fix the cause; the next pass tries the refresh again.");
        return wrote ? "hold" : "next";
      }
      if (!permitted(permission)) return "next";
      const started = await options.startRun({ repo, pr }, worktree);
      if (started.ok) {
        handedOver.set(keyOf(permission), { head: view.headRefOid, base, resolved });
        report(permission, "coordinator_required", `The base refresh needs a coordinator run (${cause}).`);
      } else {
        report(permission, started.error ?? "coordinator_not_started", started.message ?? "The coordinator run for the base refresh did not start.", started.recovery);
      }
    }
    return wrote || result.pushed ? "hold" : "next";
  }

  async function merge(permission: MergePermission, view: PrView): Promise<Turn> {
    const { repo, pr, base, approvedBy } = permission;
    // Saves a merge check for a permission that ended during the reads. `beginMerge` is the check that counts.
    if (!permitted(permission)) return "next";
    // An open row is from an earlier call without a result, and it stays open when this call sends nothing.
    const open = store.openWrites().some((entry) => entry.repo === repo && entry.pr === pr && entry.kind === "merge");
    let id: number | null = null;
    let after: number | null = null;
    let commentFailed: string | null = null;
    const endUnsent = (detail: string | null): void => {
      if (id !== null) store.endWrite(id, open ? "unknown" : "rejected", detail);
    };
    const confirm = (): number => {
      landed.add(baseOf(permission));
      // The later row first: a crash between the two leaves the merge row open, never a merge without its later row.
      after ??= store.beginWrite({ repo, pr, base, kind: "after_merge", head: view.headRefOid });
      if (id !== null) store.endWrite(id, "confirmed");
      return after;
    };
    let result: any;
    try {
      result = await commands.merge({ repo, pr, humanApprovedBy: approvedBy, method: "squash", lightweight: true }, {
        cwd: root,
        env,
        // The row is written here, after the long part of the merge check, with the head that the merge sends.
        checkOperatorPathCommits: (input) => {
          const refused = commands.checkOperatorPathCommits(input);
          if (refused) return refused;
          // `mergePr` reads the base again, so a retarget during the pass shows here only.
          id = input.base === `origin/${base}` ? store.beginMerge({ ...permission, head: input.head }) : null;
          return id === null ? { reason: "the merge permission was withdrawn or changed", recovery: "operator: grant the merge permission again." } : null;
        },
        postMergeComment: async (input) => {
          try {
            confirm();
            await commands.postMergeComment(input);
          } catch (error) {
            commentFailed = messageOf(error);
            throw error;
          }
        },
      });
    } catch (error) {
      // The merge landed and the store refused its later row: the open merge row stays for the next pass to confirm.
      if (after === null && landed.has(baseOf(permission))) throw error;
      const failure = (error as { mergePrFailure?: { merged?: boolean | null; recovery?: string } }).mergePrFailure;
      if (after !== null) {
        store.endWrite(after, "unknown", messageOf(error));
        report(permission, "after_merge_unproven", messageOf(error), RELEASE);
        return "hold";
      } else if (failure?.merged === null) {
        if (id !== null) store.endWrite(id, "unknown", messageOf(error));
        report(permission, "merge_unknown", MERGE_UNKNOWN, MERGE_UNKNOWN_RECOVERY);
        return "hold";
      }
      // Every other error of the merge means that this call sent nothing.
      endUnsent(messageOf(error));
      report(permission, "merge_refused", messageOf(error), failure?.recovery ?? "operator: fix the cause; the next pass runs the merge check again.");
      return "next";
    }
    if (!result.merged) {
      endUnsent(null);
      report(permission, "merge_refused", "The merge check refused.", "operator: run `merge-pr --check` for the pull request.");
      return "next";
    }
    const row = confirm();
    // `postMerge.board`, `fastForward` and `worktreeCleanup` are left out: they write no comment and run no repository action, and each is safe to repeat.
    // A skipped follow-up comment is `ok` and names the manual step in `recovery`. A skipped `actions` step is `ok` and has a `reason`.
    const failed = [
      commentFailed && `merge record comment: ${commentFailed}`,
      ...(["deferralFollowUp", "actions"] as const).map((name) => {
        const step = result.postMerge?.[name];
        if (!(step?.ok === false || step?.recovery || (name === "actions" && step?.reason))) return null;
        // A failed repository action has no `reason` on the step: its name and cause are in `results`.
        const actions = step.results?.filter((entry: any) => entry.status === "failed").map((entry: any) => `${entry.name}: ${entry.detail}`).join("; ");
        return `${name}: ${[step.reason ?? (actions || "a repository action failed"), step.recovery].filter(Boolean).join("; ")}`;
      }),
    ].filter(Boolean);
    store.endWrite(row, failed.length ? "unknown" : "confirmed", failed.join("; ") || null);
    store.endPermission({ repo, pr }, base);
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
    const view = await options.readPr(permission);
    // An ended permission needs no worktree, so this comes before every check of it.
    if (view.state !== "OPEN") {
      store.endPermission({ repo, pr }, base);
      return "next";
    }
    if (view.baseRefName !== base) {
      // Nothing to end: a grant during the pass replaced this permission, so no further one is asked for.
      if (store.endPermission({ repo, pr }, base)) report(permission, "base_changed", `The base branch is now ${view.baseRefName}, so the merge permission for ${base} ended.`, "operator: grant the merge permission again for the new base.");
      return "next";
    }
    // A push without a result is repeated with the same commit only, so no second refresh starts over it.
    if (store.openWrites().some((row) => row.kind === "push" && row.repo === repo && row.pr === pr)) return "hold";
    const worktree = await options.worktreeOf(permission);
    if (busy(permission, view, worktree)) return "next";
    const ci = await awaitCi(permission);
    if (ci !== "green") return ci;
    const state = await options.readState({ repo, pr }, worktree);
    // Behind, dirty or conflicting: the base refresh tells a clean merge from a conflict.
    const stale = state.nextAction === PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS && state.preApprovalGate?.currentHeadClean === true;
    // Any other action belongs to the loop or the operator.
    if (!stale && !MERGE_READY.includes(state.nextAction ?? "")) return "next";
    // The reads took time, and a run can have started.
    if (busy(permission, view, worktree)) return "next";
    return stale ? refresh(permission, view, worktree) : merge(permission, view);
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
    landed.clear();
    alsoHeld.clear();
    await settle();
    const bases = Map.groupBy(store.mergePermissions(), baseOf);
    for (const key of turns.keys()) if (!bases.get(key)?.some((entry) => entry.pr === turns.get(key)!.pr)) turns.delete(key);
    for (const [key, entries] of bases) {
      let order: MergePermission[];
      try {
        order = await ordered(entries);
      } catch (error) {
        // Without the board order nothing merges into this base.
        report(entries[0]!, "read_failed", messageOf(error), "operator: fix the cause; the next pass tries again.");
        continue;
      }
      for (const permission of order) {
        try {
          // An open merge or push of another pull request holds the base, whatever the order. This pass can open one.
          const held = store.openWrites().some((row) => row.pr !== permission.pr && (row.kind === "merge" || row.kind === "push") && (baseOf(row) === key || alsoHeld.get(row.id) === key || (alsoHeld.get(row.id) === null && row.repo === permission.repo)));
          if (held) continue;
          if ((await step(permission)) === "hold") break;
        } catch (error) {
          report(permission, "read_failed", messageOf(error), "operator: fix the cause; the next pass tries again.");
          // Also the pull request that waits for CI keeps its base, up to its deadline: a lasting read error must not block the base.
          const turn = turns.get(key);
          if (landed.has(key) || (turn?.pr === permission.pr && now() < turn.deadline)) break;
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
