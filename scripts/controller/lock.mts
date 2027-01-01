// The controller lock is an open exclusive transaction on an otherwise empty SQLite file. The operating
// system ends it with the process, so no timeout decides that a controller is dead.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;
/** The open locks. A garbage-collected connection would end the lock of a caller that dropped `release`. */
const held = new Set<DatabaseSync>();

/** `node:sqlite` reports extended result codes, whose low byte is the primary code. */
export const sqliteCode = (error: unknown): number => ((error as { errcode?: number }).errcode ?? 0) & 0xff;

/** A thrown refusal that only the operator can recover from. */
export const operatorRefusal = (message: string, action: string, options?: ErrorOptions): Error =>
  Object.assign(new Error(`${message} ${action}`, options), { recovery: `operator: ${action}` });

/** True when another process holds the lock. The read takes no lock that lasts. */
export function controllerLockHeld(file: string): boolean {
  if (!existsSync(file)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { timeout: 0 });
    db.prepare("SELECT 1 FROM sqlite_master").get();
    return false;
  } catch (error) {
    if (sqliteCode(error) === SQLITE_BUSY) return true;
    throw operatorRefusal(`The controller lock ${file} cannot be read (${(error as Error).message}).`, "When no controller runs, delete this file and start the controller again.");
  } finally {
    db?.close();
  }
}

/** Returns the release function, or null when another process holds the lock. */
export function acquireControllerLock(file: string): (() => void) | null {
  // A running controller is refused at once. The read of a `status` does not count as one.
  if (controllerLockHeld(file)) return null;
  let db: DatabaseSync | undefined;
  try {
    // The read of `controllerLockHeld` holds a shared lock for a moment, so a short wait outlasts it.
    db = new DatabaseSync(file, { timeout: 1000 });
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db?.close();
    if (sqliteCode(error) === SQLITE_BUSY) return null;
    throw operatorRefusal(`The controller lock ${file} cannot be taken (${(error as Error).message}).`, "When no controller runs, delete this file and start the controller again.");
  }
  const lock = db;
  held.add(lock);
  return () => {
    if (held.delete(lock)) lock.close();
  };
}
