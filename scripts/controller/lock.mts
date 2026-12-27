// The controller lock is an open exclusive transaction on an otherwise empty SQLite file. The operating
// system ends it with the process, so no timeout decides that a controller is dead.
import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;

/** Returns the release function, or null at once when another process holds the lock. */
export function acquireControllerLock(file: string): (() => void) | null {
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return null;
    throw new Error(`The controller lock ${file} cannot be taken (${(error as Error).message}). When no controller runs, delete this file and start the controller again.`);
  }
  let held = true;
  return () => {
    if (held) db.close();
    held = false;
  };
}
