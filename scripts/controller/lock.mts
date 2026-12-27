// The controller lock is an open exclusive transaction on an otherwise empty SQLite file. The operating
// system ends it with the process, so no timeout decides that a controller is dead.
import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;
/** The open locks. A garbage-collected connection would end the lock of a caller that dropped `release`. */
const held = new Set<DatabaseSync>();

/** `node:sqlite` reports extended result codes, whose low byte is the primary code. */
export const sqliteCode = (error: unknown): number => ((error as { errcode?: number }).errcode ?? 0) & 0xff;

/** Returns the release function, or null at once when another process holds the lock. */
export function acquireControllerLock(file: string): (() => void) | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { timeout: 0 });
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db?.close();
    if (sqliteCode(error) === SQLITE_BUSY) return null;
    throw new Error(`The controller lock ${file} cannot be taken (${(error as Error).message}). When no controller runs, delete this file and start the controller again.`);
  }
  const lock = db;
  held.add(lock);
  return () => {
    if (held.delete(lock)) lock.close();
  };
}
