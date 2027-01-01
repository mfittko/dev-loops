// The SQLite store of the claims, coordinator runs, merge permissions and writes, in `.pi/controller/controller.db` of
// the main checkout. It holds no phase, next action or gate verdict, and a head only as the target of a write.
import { existsSync, mkdirSync, realpathSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { isValidGithubLogin } from "@dev-loops/core/loop/merge-approval";
import { resolveRepoCoordinationRoot } from "../loop/_pr-runner-coordination.mts";
import {
  assertRule, bindPrRule, claimRule, controllerClaimRule, dropRule, handoffRule, releaseRule,
  type Claim, type Decision, type Request, type Result, type Target,
} from "../loop/_pr-claim-rules.mts";
import { acquireControllerLock, controllerLockHeld, operatorRefusal, sqliteCode } from "./lock.mts";

// No release creates a database yet, so new tables join version 1 without a migration.
export const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE claims (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, issue INTEGER, pr INTEGER,
    kind TEXT NOT NULL, active_run TEXT, previous_run TEXT, UNIQUE (repo, issue), UNIQUE (repo, pr));
  CREATE TABLE runs (run_id TEXT PRIMARY KEY, repo TEXT NOT NULL, issue INTEGER, pr INTEGER, any_pr INTEGER NOT NULL,
    worktree TEXT NOT NULL, start_commit TEXT NOT NULL, clean INTEGER NOT NULL, pgid INTEGER,
    started_at TEXT NOT NULL, ended_at TEXT, linked_issue INTEGER,
    result TEXT CHECK (result IN ('handback', 'crashed', 'stopped', 'interrupted', 'unstarted')), confirmed_at TEXT);
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO meta VALUES ('runs_confirmed', '0');
  CREATE TABLE permissions (repo TEXT NOT NULL, pr INTEGER NOT NULL, base TEXT NOT NULL, approved_by TEXT NOT NULL, PRIMARY KEY (repo, pr));
  CREATE TABLE writes (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER NOT NULL, base TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('merge', 'push', 'rerun', 'after_merge')), head TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('sent', 'confirmed', 'already satisfied', 'rejected', 'partial', 'unknown')), detail TEXT);
  CREATE TABLE requests (id INTEGER PRIMARY KEY, action TEXT NOT NULL CHECK (action IN ('start', 'resume', 'stop')), repo TEXT NOT NULL, issue INTEGER, pr INTEGER, run_id TEXT, write_id INTEGER);
  CREATE TABLE waits (repo TEXT NOT NULL, issue INTEGER, pr INTEGER, name TEXT NOT NULL, message TEXT NOT NULL);
  PRAGMA user_version = ${SCHEMA_VERSION};`;
const DAMAGE_CODES = [11, 26]; // SQLITE_CORRUPT, SQLITE_NOTADB
const START = "Stop a running controller. Start the controller, which creates a new one.";
const CONFIRM = "Check that no command of an earlier run is left, and confirm with `resume`.";

type Options = Omit<Request, "target" | "now"> & { now?: string };
type Row = { id: number; issue: number | null; pr: number | null; claim: Claim };
/** DEFERRED takes no write lock, for an operation that never writes. */
type Lock = "IMMEDIATE" | "DEFERRED";

export type RunResult = "handback" | "crashed" | "stopped" | "interrupted" | "unstarted";
/** `linkedIssue` is the issue that a pull request target belongs to, or null. The run keeps it. */
export type RunStart = { runId: string; worktree: string; linkedIssue: number | null; startCommit: string; clean: boolean; resumes?: string };
type RunRow = { run_id: string; repo: string; issue: number | null; pr: number | null; worktree: string; start_commit: string; clean: number; ended_at: string | null; result: RunResult | null };
/** A run that waits for the confirmation of the operator. */
export type PendingRun = { runId: string; repo: string; issue: number | null; pr: number | null; worktree: string; startCommit: string; clean: boolean; result: RunResult; message: string; recovery: string };

/** A permission to merge one pull request into one base branch. `approvedBy` is the approver that the merge check verifies. */
export type MergePermission = { repo: string; pr: number; base: string; approvedBy: string };
export type WriteKind = "merge" | "push" | "rerun" | "after_merge";
export type Write = { id: number; repo: string; pr: number; base: string; kind: WriteKind; head: string; state: "sent" | "unknown"; detail: string | null };
/** A write in one of these states has no result: GitHub decides, or the operator. */
const OPEN_WRITE = "state IN ('sent', 'unknown')";

/** These ends prove nothing about the shell commands of the run (U1), so the operator confirms them. */
const UNCONFIRMED = "result IN ('crashed', 'stopped', 'interrupted') AND confirmed_at IS NULL";
const RUN_COLUMNS = "run_id, repo, issue, pr, worktree, start_commit, clean, ended_at, result";
const ENDS: Record<string, string> = {
  crashed: "ended without a valid hand-back packet",
  stopped: "was stopped",
  interrupted: "has no recorded end, because the controller or the host ended",
};

const targetLabel = (row: RunRow): string => (row.pr === null ? `issue ${row.repo}#${row.issue}` : `PR ${row.repo}#${row.pr}`);

function pending(row: RunRow): PendingRun {
  const action = `Check that no command of run ${row.run_id} is left, then confirm with \`resume\` for run ${row.run_id}.`;
  return {
    runId: row.run_id, repo: row.repo, issue: row.issue, pr: row.pr, worktree: row.worktree, startCommit: row.start_commit, clean: row.clean === 1,
    result: row.result as RunResult,
    message: `Run ${row.run_id} of ${targetLabel(row)} ${ENDS[row.result as string]} (start commit ${row.start_commit}${row.clean === 1 ? "" : ", with uncommitted changes"}, worktree ${row.worktree}). Commands of this run can still work. ${action}`,
    recovery: `operator: ${action}`,
  };
}

const refusedRun = (error: string, message: string, recovery: string): Decision => ({ result: { ok: false, error, message, recovery } });

const databasePath = (cwd: string): string => path.join(resolveRepoCoordinationRoot(cwd), ".pi", "controller", "controller.db");
const lockPath = (cwd: string): string => path.join(path.dirname(databasePath(cwd)), "controller.lock.db");

/** True while a controller of this checkout runs. */
export const controllerRuns = (cwd: string = process.cwd()): boolean => controllerLockHeld(lockPath(cwd));

/**
 * What `start`, `resume` and `stop` ask the running controller to do. `runId` of a `resume` is the run that waited for
 * its confirmation when the operator gave it, or null, and `writeId` the highest write that it releases: the one of
 * that moment, unless the caller names another (0 releases none).
 */
export type ControllerRequest = { action: "start" | "resume" | "stop"; target: Target; runId?: string | null; writeId?: number };
/** A wait of the last pass of the controller, as text. `status` shows it, and `resume` without a target reads the run IDs of the harness waits from it. The loop never reads it. */
export type WaitText = { repo: string; issue: number | null; pr: number | null; name: string; message: string };
export type RunLine = { runId: string; repo: string; issue: number | null; pr: number | null; endedAt: string | null; result: RunResult | null };

function versionError(file: string, version: number): Error {
  return operatorRefusal(`${file} has schema version ${version}, and this dev-loops requires version ${SCHEMA_VERSION}.`, "Update the installed dev-loops package.");
}

/** Runs `fn` in one transaction. A crash before the commit leaves the last complete state. */
function transaction<T>(file: string, fn: (db: DatabaseSync) => T, lock: Lock = "IMMEDIATE"): T {
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec(`BEGIN ${lock}`);
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK"); // under Bun, `close` alone can leave the transaction open
      } catch {
        // SQLite already rolled back, for example on a full disk. The first error is the real one.
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

function userVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

/** A command reads and writes an existing database of the known schema version only. */
function withDatabase<T>(file: string, fn: (db: DatabaseSync) => T, lock?: Lock): T {
  if (!existsSync(file)) throw operatorRefusal(`There is no claim database at ${file}.`, START);
  try {
    return transaction(file, (db) => {
      const version = userVersion(db);
      if (version === 0) throw operatorRefusal(`There is no claim database in ${file}.`, START);
      if (version !== SCHEMA_VERSION) throw versionError(file, version);
      return fn(db);
    }, lock);
  } catch (error) {
    if (DAMAGE_CODES.includes(sqliteCode(error))) throw operatorRefusal(`The claim database ${file} is damaged (${(error as Error).message}).`, START);
    throw sqliteCode(error) ? unusableError(file, error) : error;
  }
}

/** A SQLite error names no file. */
function unusableError(file: string, error: unknown): Error {
  return operatorRefusal(`The claim database ${file} cannot be used (${(error as Error).message}).`, "Fix the cause and run the command again.", { cause: error });
}

function meta(db: DatabaseSync, key: string): string | undefined {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, value);
}

function normalizeTarget({ repo, issue, pr }: Target): Target {
  const slug = normalizeRepoSlug(repo, { errorMessage: `Invalid repo slug for a claim: ${JSON.stringify(repo)}` });
  const number = pr ?? issue;
  if ((pr === undefined) === (issue === undefined) || !Number.isInteger(number) || (number as number) <= 0) {
    throw new Error(`A claim target needs one positive issue or pr number, got ${JSON.stringify({ issue, pr })}.`);
  }
  return { repo: slug, ...(pr === undefined ? { issue } : { pr }) };
}

const NAME_PR = "Name the pull request number.";

/** Permissions and writes belong to a pull request. An issue target would match no row and report nothing. */
function pullRequest(target: Target): { repo: string; pr: number } {
  const { repo, pr } = normalizeTarget(target);
  if (pr === undefined) throw operatorRefusal(`A permission and a write belong to a pull request, got an issue of ${repo}.`, NAME_PR);
  return { repo, pr };
}

function find(db: DatabaseSync, file: string, { repo, issue, pr }: Target): Row | null {
  const column = pr === undefined ? "issue" : "pr";
  const row = db.prepare(`SELECT id, issue, pr, kind, active_run, previous_run FROM claims WHERE repo = ? AND ${column} = ?`)
    .get(repo, (pr ?? issue) as number) as { id: number; issue: number | null; pr: number | null; kind: string; active_run: string | null; previous_run: string | null } | undefined;
  if (!row) return null;
  try {
    const activeRun = JSON.parse(row.active_run ?? "null") as Claim["activeRun"];
    if ((row.kind !== "run" && row.kind !== "controller") || (activeRun !== null && !activeRun.runId)) throw new Error("unknown claim content");
    return { id: row.id, issue: row.issue, pr: row.pr, claim:{ kind: row.kind, activeRun, previousRun: JSON.parse(row.previous_run ?? "null") as Claim["previousRun"] } };
  } catch (error) {
    throw operatorRefusal(`The claim of ${repo} ${column} ${pr ?? issue} is corrupt (${(error as Error).message}).`, `Stop the controller and move ${file} away. The controller then creates a new database and asks you to confirm that no run is left.`);
  }
}

function save(db: DatabaseSync, { repo, issue, pr }: Target, row: Row | null, next: Claim | null): void {
  if (next === null) {
    if (row) db.prepare("DELETE FROM claims WHERE id = ?").run(row.id);
    return;
  }
  const values = [next.kind, next.activeRun && JSON.stringify(next.activeRun), next.previousRun && JSON.stringify(next.previousRun)];
  if (row) db.prepare("UPDATE claims SET kind = ?, active_run = ?, previous_run = ? WHERE id = ?").run(...values, row.id);
  else db.prepare("INSERT INTO claims (kind, active_run, previous_run, repo, issue, pr) VALUES (?, ?, ?, ?, ?, ?)").run(...values, repo, issue ?? null, pr ?? null);
}

/**
 * The run that keeps the controller from a target and its worktree: it has no end, or it waits for its confirmation.
 * A pull request is blocked by the runs of that PR, and by the issue runs that bound no PR (`any_pr`) of its linked
 * issue or of its claim's issue. An issue is blocked by its own runs, by the runs linked to it and by the runs of its
 * claim's PR. `except` names a run that the operator confirms now.
 */
function blockerOf(db: DatabaseSync, target: Target, row: Row | null, { dir, linkedIssue, except = null }: { dir: string; linkedIssue: number | null; except?: string | null }): RunRow | undefined {
  const targetIssue = target.issue ?? null;
  return db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE ((repo = ? AND (issue = ? OR (any_pr = 1 AND issue IN (?, ?)) OR pr = ? OR linked_issue = ?)) OR worktree = ?) AND (ended_at IS NULL OR ${UNCONFIRMED}) AND run_id IS NOT ? ORDER BY started_at, run_id LIMIT 1`)
    // NULL matches nothing, so two pull requests of one issue still run at the same time.
    .get(target.repo, targetIssue, row?.issue ?? targetIssue, linkedIssue, row?.pr ?? target.pr ?? null, targetIssue, dir, except) as RunRow | undefined;
}

/** The claim operations for one checkout. It never creates the database. */
export function openClaimStore(cwd: string = process.cwd()) {
  const file = databasePath(cwd);

  /** Runs one operation on the current claim. Nothing is claimed before the operator confirmed the earlier runs. */
  function update(target: Target, options: Options, fn: (db: DatabaseSync, row: Row | null, request: Request) => Decision, lock?: Lock): Result {
    const request: Request = { ...options, target: normalizeTarget(target), now: options.now ?? new Date().toISOString() };
    return withDatabase(file, (db) => {
      if (meta(db, "runs_confirmed") !== "1") {
        return { ok: false, error: "unconfirmed_runs", message: `The claim database is new, so runs from before it can still work. ${CONFIRM}`, recovery: `operator: ${CONFIRM}` };
      }
      return fn(db, find(db, file, request.target), request).result;
    }, lock);
  }
  const apply = (rule: (claim: Claim | null, request: Request) => Decision) => (target: Target, options: Options): Result => update(target, options, (db, row, request) => {
    const decision = rule(row?.claim ?? null, request);
    if (decision.next !== undefined) save(db, request.target, row, decision.next);
    return decision;
  }, rule === assertRule && options.readOnly ? "DEFERRED" : "IMMEDIATE");

  return {
    claim: apply(claimRule),
    controllerClaim: apply(controllerClaimRule),
    /** The claim of `start`: held by the controller, with no active run. One write, so no crash leaves a run behind. */
    controllerManage: apply((claim, request) => {
      const decision = controllerClaimRule(claim, request);
      return decision.next ? { ...decision, next: { ...decision.next, activeRun: null } } : decision;
    }),
    assertOwner: apply(assertRule),
    release: apply(releaseRule),
    handoff: apply(handoffRule),
    /** The claim leaves the controller, and so does the merge permission of its pull request. */
    drop: (target: Target): Result => update(target, { runId: "" }, (db, row, request) => {
      const decision = dropRule(row?.claim ?? null, request.target);
      if (decision.next !== undefined) save(db, request.target, row, decision.next);
      if (decision.result.ok) db.prepare("DELETE FROM permissions WHERE repo = ? AND pr = ?").run(request.target.repo, row?.pr ?? request.target.pr ?? 0);
      return decision;
    }),
    /** Only a pull request that the controller manages gets a permission. A second grant replaces the first. */
    grantMerge: (target: Target, { base, approvedBy }: Pick<MergePermission, "base" | "approvedBy">): Result => update(target, { runId: "" }, (db, row, request) => {
      const { repo, pr } = request.target;
      if (pr === undefined || row?.claim.kind !== "controller") return refusedRun("not_managed", "The controller manages no pull request with this number.", "operator: start the pull request with `start`, then grant the permission again.");
      if (!base.trim() || !isValidGithubLogin(approvedBy)) return refusedRun("invalid_permission", "A merge permission needs a base branch and the GitHub login of the approver.", "operator: grant it with both.");
      db.prepare("INSERT OR REPLACE INTO permissions VALUES (?, ?, ?, ?)").run(repo, pr, base.trim(), approvedBy);
      return { result: { ok: true } };
    }),
    /** Refused once the merge is sent. */
    withdrawMerge: (target: Target): Result => {
      const { repo, pr } = normalizeTarget(target);
      if (pr === undefined) return { ok: false, error: "not_a_pull_request", message: `A merge permission belongs to a pull request, got an issue of ${repo}.`, recovery: `operator: ${NAME_PR}` };
      return withDatabase(file, (db): Result => {
        if (db.prepare(`SELECT 1 FROM writes WHERE repo = ? AND pr = ? AND kind = 'merge' AND ${OPEN_WRITE}`).get(repo, pr)) {
          return { ok: false, error: "merge_sent", message: `The merge of PR ${repo}#${pr} is sent.`, recovery: "operator: run `status` to see its result." };
        }
        db.prepare("DELETE FROM permissions WHERE repo = ? AND pr = ?").run(repo, pr);
        return { ok: true };
      });
    },
    /**
     * Ends the permission of this base, also while a merge row is open: the pull request ended, changed its base or is
     * merged. A newer permission for another base stays. True: a permission ended.
     */
    endPermission: (target: Target, base: string): boolean => {
      const { repo, pr } = pullRequest(target);
      return withDatabase(file, (db) => db.prepare("DELETE FROM permissions WHERE repo = ? AND pr = ? AND base = ?").run(repo, pr, base).changes > 0);
    },
    /**
     * The permission check and the row of the merge in one transaction, so a withdrawal is either before the send or
     * refused. An open row of this pull request is used again with the present base and head. Null: no permission.
     */
    beginMerge: ({ repo, pr, base, approvedBy, head }: MergePermission & { head: string }): number | null => withDatabase(file, (db) => {
      if (!db.prepare("SELECT 1 FROM permissions WHERE repo = ? AND pr = ? AND base = ? AND approved_by = ?").get(repo, pr, base, approvedBy)) return null;
      const open = db.prepare(`SELECT id FROM writes WHERE repo = ? AND pr = ? AND kind = 'merge' AND ${OPEN_WRITE}`).get(repo, pr) as { id: number } | undefined;
      if (!open) return Number(db.prepare("INSERT INTO writes (repo, pr, base, kind, head, state) VALUES (?, ?, ?, 'merge', ?, 'sent')").run(repo, pr, base, head).lastInsertRowid);
      db.prepare("UPDATE writes SET base = ?, head = ?, state = 'sent', detail = NULL WHERE id = ?").run(base, head, open.id);
      return open.id;
    }),
    mergePermissions: (): MergePermission[] =>withDatabase(file, (db) => (db.prepare("SELECT repo, pr, base, approved_by AS approvedBy FROM permissions ORDER BY repo, pr").all() as MergePermission[]).map((row) => ({ ...row })), "DEFERRED"),
    /** The row of a write, before its call. */
    beginWrite: ({ repo, pr, base, kind, head }: Pick<Write, "repo" | "pr" | "base" | "kind" | "head">): number => withDatabase(file, (db) =>
      Number(db.prepare("INSERT INTO writes (repo, pr, base, kind, head, state) VALUES (?, ?, ?, ?, ?, 'sent')").run(repo, pr, base, kind, head).lastInsertRowid)),
    endWrite: (id: number, state: "sent" | "confirmed" | "already satisfied" | "rejected" | "partial" | "unknown", detail: string | null = null): void => withDatabase(file, (db) =>
      void db.prepare("UPDATE writes SET state = ?, detail = ? WHERE id = ?").run(state, detail, id)),
    openWrites: (): Write[] => withDatabase(file, (db) => (db.prepare(`SELECT id, repo, pr, base, kind, head, state, detail FROM writes WHERE ${OPEN_WRITE} ORDER BY id`).all() as Write[]).map((row) => ({ ...row })), "DEFERRED"),
    /**
     * The operator answered a stopped pull request: its open writes end, and nothing is repeated. The rows stay, so a
     * call that is still in flight ends its own row, and an unknown result opens it again. The release of an open merge
     * also ends the permission for its base, so a new merge needs a new grant.
     */
    releaseWrites: (target: Target, upTo: number = Number.MAX_SAFE_INTEGER): number => {
      const { repo, pr } = pullRequest(target);
      return withDatabase(file, (db) => {
        db.prepare(`DELETE FROM permissions WHERE repo = ? AND pr = ? AND base IN (SELECT base FROM writes WHERE repo = ? AND pr = ? AND id <= ? AND kind = 'merge' AND ${OPEN_WRITE})`).run(repo, pr, repo, pr, upTo);
        return Number(db.prepare(`UPDATE writes SET state = 'rejected', detail = 'released by the operator' WHERE repo = ? AND pr = ? AND id <= ? AND ${OPEN_WRITE}`).run(repo, pr, upTo).changes);
      });
    },
    /** The pull request that the run of an issue claim opened. */
    bindPr: (issue: Target, pr: number, options: Options): Result => update(issue, options, (db, row, request) => {
      const prTarget = normalizeTarget({ repo: issue.repo, pr });
      const other = find(db, file, prTarget);
      const foreignClaim = other && other.id !== row?.id ? other : null;
      const decision = bindPrRule(row?.claim ?? null, foreignClaim?.claim ?? null, { ...request, target: { ...request.target, pr } }, row?.pr ?? null, foreignClaim?.issue ?? null);
      if (decision.result.ok && row) {
        if (foreignClaim) save(db, prTarget, foreignClaim, null);
        db.prepare("UPDATE claims SET pr = ? WHERE id = ?").run(pr, row.id);
        // The run keeps the pull request, so it blocks it also after a drop of the claim.
        db.prepare("UPDATE runs SET pr = ?, any_pr = 0 WHERE run_id = ?").run(pr, request.runId.trim());
      }
      return decision;
    }),
    /**
     * The controller claims the target and records a new run, or refuses while an earlier run blocks it (`blockerOf`).
     * `resumes` names the run of this target that the operator confirms. Only a start that records the new run confirms
     * it, in one transaction, so one confirmation starts at most one run.
     */
    beginRun: (target: Target, { runId, worktree, linkedIssue, startCommit, clean, resumes }: RunStart): Result & { resumed?: PendingRun } => {
      let resumed: PendingRun | undefined;
      const dir = realpathSync(worktree);
      const result = update(target, { runId }, (db, row, request) => {
        const issue = row?.issue ?? request.target.issue ?? null;
        const pr = row?.pr ?? request.target.pr ?? null;
        if (resumes !== undefined) {
          const run = db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE run_id = ? AND repo = ? AND (issue = ? OR pr = ?) AND ${UNCONFIRMED}`)
            .get(resumes, request.target.repo, issue, pr) as RunRow | undefined;
          if (!run) return refusedRun("nothing_to_confirm", `Run ${resumes} of this target does not wait for a confirmation.`, "operator: run `status` to see the run that waits.");
          resumed = pending(run);
        }
        const targetIssue = request.target.issue ?? null;
        const blocker = blockerOf(db, request.target, row, { dir, linkedIssue, except: resumes });
        if (blocker?.ended_at === null) return refusedRun("run_active", `Run ${blocker.run_id} of ${targetLabel(blocker)} still runs in worktree ${blocker.worktree}.`, `operator: wait for run ${blocker.run_id} or stop it.`);
        if (blocker) return refusedRun("unconfirmed_run", pending(blocker).message, pending(blocker).recovery);
        const decision = controllerClaimRule(row?.claim ?? null, request);
        if (decision.next) {
          save(db, request.target, row, decision.next);
          if (resumes !== undefined) db.prepare("UPDATE runs SET confirmed_at = ? WHERE run_id = ?").run(request.now, resumes);
          db.prepare("INSERT INTO runs (run_id, repo, issue, pr, any_pr, linked_issue, worktree, start_commit, clean, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(request.runId, request.target.repo, issue, pr, targetIssue === null ? 0 : 1, linkedIssue, dir, startCommit, clean ? 1 : 0, request.now);
        }
        return decision;
      });
      return resumed && result.ok ? { ...result, resumed } : result;
    },
    /** True when `beginRun` would refuse the target for an earlier run. */
    runBlocks: (target: Target, { worktree, linkedIssue }: Pick<RunStart, "worktree" | "linkedIssue">): boolean => withDatabase(file, (db) => {
      const normalized = normalizeTarget(target);
      return blockerOf(db, normalized, find(db, file, normalized), { dir: realpathSync(worktree), linkedIssue }) !== undefined;
    }, "DEFERRED"),
    recordProcessGroup: (runId: string, pgid: number): void => withDatabase(file, (db) => void db.prepare("UPDATE runs SET pgid = ? WHERE run_id = ?").run(pgid, runId)),
    /** `unconfirm` names the resumed run of a start that failed: its confirmation was not used. */
    endRun: (runId: string, result: RunResult, unconfirm?: string): void => withDatabase(file, (db) => {
      db.prepare("UPDATE runs SET ended_at = ?, result = ? WHERE run_id = ? AND ended_at IS NULL").run(new Date().toISOString(), result, runId);
      if (unconfirm !== undefined) db.prepare("UPDATE runs SET confirmed_at = NULL WHERE run_id = ?").run(unconfirm);
    }),
    pendingRuns: (): PendingRun[] => withDatabase(file, (db) => (db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE ${UNCONFIRMED} ORDER BY started_at, run_id`).all() as RunRow[]).map(pending), "DEFERRED"),
    /** The targets that the controller manages, in claim order. `active`: a run holds the claim. */
    controllerTargets: () => withDatabase(file, (db) => (db.prepare("SELECT repo, issue, pr, active_run IS NOT NULL AS active FROM claims WHERE kind = 'controller' ORDER BY id").all() as { repo: string; issue: number | null; pr: number | null; active: number }[])
      .map((row) => ({ ...row, active: row.active === 1 })), "DEFERRED"),
    dir: path.dirname(file),
    read: (target: Target): Claim | null => withDatabase(file, (db) => find(db, file, normalizeTarget(target))?.claim ?? null, "DEFERRED"),
    confirmNoEarlierRuns: (): void => withDatabase(file, (db) => setMeta(db, "runs_confirmed", "1")),
    earlierRunsConfirmed: (): boolean => withDatabase(file, (db) => meta(db, "runs_confirmed") === "1", "DEFERRED"),
    addRequest: ({ action, target, writeId }: ControllerRequest): void => {
      const normalized = normalizeTarget(target);
      const { repo, issue, pr } = normalized;
      withDatabase(file, (db) => {
        // A confirmation holds for the runs that the operator could see, so it names the run of this moment.
        const claim = action === "resume" ? find(db, file, normalized) : null;
        const run = claim && db.prepare(`SELECT run_id FROM runs WHERE repo = ? AND (issue = ? OR pr = ?) AND ${UNCONFIRMED} ORDER BY started_at, run_id LIMIT 1`)
          .get(repo, claim.issue, claim.pr) as { run_id: string } | undefined;
        const writes = action === "resume" ? db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM writes").get() as { id: number } : null;
        db.prepare("INSERT INTO requests (action, repo, issue, pr, run_id, write_id) VALUES (?, ?, ?, ?, ?, ?)").run(action, repo, issue ?? null, pr ?? null, run?.run_id ?? null, writeId ?? writes?.id ?? null);
      });
    },
    /** The requests in their order. Each one is taken once. */
    takeRequests: (): ControllerRequest[] => withDatabase(file, (db) => {
      const rows = db.prepare("SELECT action, repo, issue, pr, run_id AS runId, write_id AS writeId FROM requests ORDER BY id").all() as { action: ControllerRequest["action"]; repo: string; issue: number | null; pr: number | null; runId: string | null; writeId: number | null }[];
      db.exec("DELETE FROM requests");
      return rows.map(({ action, repo, issue, pr, runId, writeId }) => ({ action, target: pr === null ? { repo, issue: issue as number } : { repo, pr }, ...(action === "resume" && { runId, writeId: writeId as number }) }));
    }),
    /** Replaces the texts of the last pass. */
    saveWaits: (waits: WaitText[]): void => withDatabase(file, (db) => {
      db.exec("DELETE FROM waits");
      const insert = db.prepare("INSERT INTO waits VALUES (?, ?, ?, ?, ?)");
      for (const { repo, issue, pr, name, message } of waits) insert.run(repo, issue, pr, name, message);
    }),
    waitTexts: (): WaitText[] => withDatabase(file, (db) => (db.prepare("SELECT repo, issue, pr, name, message FROM waits ORDER BY rowid").all() as WaitText[]).map((row) => ({ ...row })), "DEFERRED"),
    /** Every run, oldest first. */
    runs: (): RunLine[] => withDatabase(file, (db) => (db.prepare("SELECT run_id AS runId, repo, issue, pr, ended_at AS endedAt, result FROM runs ORDER BY started_at, run_id").all() as RunLine[]).map((row) => ({ ...row })), "DEFERRED"),
  };
}

/** Why the controller needs a new database, or null when the present one is usable. */
function unusable(file: string): "lost" | "damaged" | null {
  if (!existsSync(file)) return "lost";
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { timeout: 5000 });
    const version = userVersion(db);
    if (version !== 0 && version !== SCHEMA_VERSION) throw versionError(file, version);
    // Not `quick_check`: it does not compare an index with its table.
    if ((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check !== "ok") return "damaged";
    if (version === SCHEMA_VERSION) return null;
    // Version 0 with no table is an empty file, or a creation that a crash ended.
    return db.prepare("SELECT 1 FROM sqlite_master").get() ? "damaged" : "lost";
  } catch (error) {
    if (DAMAGE_CODES.includes(sqliteCode(error))) return "damaged";
    throw sqliteCode(error) ? unusableError(file, error) : error;
  } finally {
    db?.close();
  }
}

/** The recorded controller. It is only a hint, so an unreadable database gives none. */
function holderHint(file: string): string {
  try {
    const holder = withDatabase(file, (db) => meta(db, "controller"), "DEFERRED");
    if (!holder) return "";
    const { pid, host, startedAt } = JSON.parse(holder) as { pid: number; host: string; startedAt: string };
    return ` The database names pid ${pid} on ${host}, started ${startedAt}.`;
  } catch {
    return "";
  }
}

/**
 * Takes the controller lock, then creates the database or moves a damaged one aside.
 * `notice` is set as long as the operator has not confirmed a new database, so every claim is refused.
 */
export function startController(cwd: string = process.cwd(), { now = new Date().toISOString() }: { now?: string } = {}) {
  const file = databasePath(cwd);
  mkdirSync(path.dirname(file), { recursive: true });
  const release = acquireControllerLock(lockPath(cwd));
  if (!release) throw operatorRefusal(`A controller already runs for this checkout.${holderHint(file)}`, "Use it, or stop it before you start another one.");
  try {
    const reason = unusable(file);
    if (reason) {
      // A journal that stays behind would be applied to the new database.
      for (const suffix of ["", "-journal", "-wal", "-shm"]) {
        if (existsSync(file + suffix)) renameSync(file + suffix, `${file}.damaged-${Date.parse(now)}${suffix}`);
      }
      try {
        transaction(file, (db) => db.exec(SCHEMA));
      } catch (error) {
        throw sqliteCode(error) ? unusableError(file, error) : error;
      }
    }
    const confirmed = withDatabase(file, (db) => {
      setMeta(db, "controller", JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: now }));
      // This controller holds the lock, so no other one watches a run without an end. It never adopts one.
      db.prepare("UPDATE runs SET ended_at = ?, result = 'interrupted' WHERE ended_at IS NULL").run(now);
      // A request or a wait text of an earlier controller says nothing about this one.
      db.exec("DELETE FROM requests; DELETE FROM waits;");
      return meta(db, "runs_confirmed") === "1";
    });
    const cause = reason === "lost" ? "There was no claim database (lost or never created)." : `The claim database was ${reason}.`;
    const notice = confirmed ? null : reason
      ? `${cause} The new one resumes nothing, and no pull request starts yet. ${CONFIRM}`
      : `The confirmation for the new database is still missing. ${CONFIRM}`;
    return { store: openClaimStore(cwd), notice, release };
  } catch (error) {
    release();
    throw error;
  }
}
