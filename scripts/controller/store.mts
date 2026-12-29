// The SQLite store of the claims, in `.pi/controller/controller.db` of the main checkout. It holds no head,
// phase, next action or gate verdict: GitHub and the gate files own those.
import { existsSync, mkdirSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { resolveRepoCoordinationRoot } from "../loop/_pr-runner-coordination.mts";
import {
  assertRule, bindPrRule, claimRule, controllerClaimRule, dropRule, handoffRule, releaseRule,
  type Claim, type Decision, type Request, type Result, type Target,
} from "../loop/_pr-claim-rules.mts";
import { acquireControllerLock, operatorRefusal, sqliteCode } from "./lock.mts";

export const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE claims (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, issue INTEGER, pr INTEGER,
    kind TEXT NOT NULL, active_run TEXT, previous_run TEXT, UNIQUE (repo, issue), UNIQUE (repo, pr));
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO meta VALUES ('runs_confirmed', '0');
  PRAGMA user_version = ${SCHEMA_VERSION};`;
const DAMAGE_CODES = [11, 26]; // SQLITE_CORRUPT, SQLITE_NOTADB
const START = "Stop a running controller. Start the controller, which creates a new one.";
const CONFIRM = "Check that no command of an earlier run is left, and confirm with `resume`.";

type Options = Omit<Request, "target" | "now"> & { now?: string };
type Row = { id: number; issue: number | null; pr: number | null; claim: Claim };
/** DEFERRED takes no write lock, for an operation that never writes. */
type Lock = "IMMEDIATE" | "DEFERRED";

const databasePath = (cwd: string): string => path.join(resolveRepoCoordinationRoot(cwd), ".pi", "controller", "controller.db");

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
    assertOwner: apply(assertRule),
    release: apply(releaseRule),
    handoff: apply(handoffRule),
    drop: (target: Target): Result => apply((claim, request) => dropRule(claim, request.target))(target, { runId: "" }),
    /** The pull request that the run of an issue claim opened. */
    bindPr: (issue: Target, pr: number, options: Options): Result => update(issue, options, (db, row, request) => {
      const prTarget = normalizeTarget({ repo: issue.repo, pr });
      const other = find(db, file, prTarget);
      const foreignClaim = other && other.id !== row?.id ? other : null;
      const decision = bindPrRule(row?.claim ?? null, foreignClaim?.claim ?? null, { ...request, target: { ...request.target, pr } }, row?.pr ?? null, foreignClaim?.issue ?? null);
      if (decision.result.ok && row) {
        if (foreignClaim) save(db, prTarget, foreignClaim, null);
        db.prepare("UPDATE claims SET pr = ? WHERE id = ?").run(pr, row.id);
      }
      return decision;
    }),
    read: (target: Target): Claim | null => withDatabase(file, (db) => find(db, file, normalizeTarget(target))?.claim ?? null, "DEFERRED"),
    confirmNoEarlierRuns: (): void => withDatabase(file, (db) => setMeta(db, "runs_confirmed", "1")),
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
  const release = acquireControllerLock(path.join(path.dirname(file), "controller.lock.db"));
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
