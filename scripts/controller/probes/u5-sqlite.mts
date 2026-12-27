// U5: `node:sqlite` gives a lock between Node processes with an immediate refusal, frees it when the
// holder is killed, and keeps the last complete state after a kill in a write. Power loss is not probed.
// Run: node scripts/controller/probes/u5-sqlite.mts [--work <folder>]
// The script also starts itself as the child processes (`child <role> <database>`).
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { discard, options, report, scratch } from "./_probe.mts";

const ROWS = 2000;

function child(role: string, file: string): void {
  if (role === "lock") {
    const db = new DatabaseSync(file, { timeout: 0 });
    const started = performance.now();
    try {
      db.exec("BEGIN EXCLUSIVE");
      console.log("held");
      setInterval(() => db.isOpen, 1000); // holds the lock until the parent kills this process
    } catch (error) {
      console.log(`refused ${(error as { errcode?: number }).errcode} ${Math.round(performance.now() - started)}`);
      db.close();
    }
    return;
  }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA cache_size=1"); // pages of an open transaction reach the disk before the commit
  const update = db.prepare("UPDATE state SET generation = ?");
  const stored = (db.prepare("SELECT max(generation) AS generation FROM state").get() as { generation: number }).generation;
  for (let generation = stored + 1; ; generation++) {
    db.exec("BEGIN IMMEDIATE");
    update.run(generation);
    if (role === "mid") {
      console.log("written, not committed");
      setInterval(() => db.isOpen, 1000);
      return;
    }
    db.exec("COMMIT");
    console.log(String(generation));
  }
}

/** Starts a child and resolves with its first line. The child stays up until `kill`. */
async function start(role: string, file: string) {
  const proc = spawn(process.execPath, [import.meta.filename, "child", role, file], { stdio: ["ignore", "pipe", "inherit"], timeout: 60_000 });
  const exited = new Promise((resolve) => proc.on("close", resolve));
  let last = "";
  const first = await new Promise<string>((resolve) => {
    createInterface({ input: proc.stdout }).on("line", (line) => {
      last = line;
      resolve(line);
    });
    void exited.then(() => resolve(""));
  });
  return {
    first,
    kill: async () => {
      proc.kill("SIGKILL");
      await exited;
      return last;
    },
  };
}

function create(file: string, journal: string): string {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=${journal}; CREATE TABLE state (id INTEGER PRIMARY KEY, generation INTEGER, pad TEXT)`);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS}) INSERT INTO state SELECT i, 1, hex(zeroblob(200)) FROM n`);
  db.close();
  return file;
}

/** The one generation of an intact database, or NaN for a damaged or half-written one. */
function read(file: string): number {
  const db = new DatabaseSync(file);
  const check = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
  const state = db.prepare("SELECT min(generation) AS low, max(generation) AS high, count(*) AS n FROM state").get() as { low: number; high: number; n: number };
  db.close();
  return check.integrity_check === "ok" && state.n === ROWS && state.low === state.high ? state.low : Number.NaN;
}

async function parent(): Promise<void> {
  const dir = scratch("u5", options().work);
  discard(dir);
  const lockFile = path.join(dir, "lock.db");
  const holder = await start("lock", lockFile);
  const second = await start("lock", lockFile);
  const [word, code, ms] = second.first.split(" ");
  await second.kill();
  await holder.kill();
  const third = await start("lock", lockFile);
  await third.kill();
  const claims: [string, boolean, string?][] = [
    ["a first process holds the lock", holder.first === "held", holder.first],
    ["a second process is refused at once", word === "refused" && code === "5" && Number(ms) < 500, second.first],
    ["the lock is free after the holder is killed", third.first === "held", third.first],
  ];
  for (const journal of ["delete", "wal"]) {
    const file = create(path.join(dir, `mid-${journal}.db`), journal);
    const writer = await start("mid", file);
    await writer.kill();
    const after = read(file);
    claims.push([`${journal}: a kill in a write leaves the last complete state`, writer.first !== "" && after === 1, `generation ${after}`]);

    const loop = create(path.join(dir, `loop-${journal}.db`), journal);
    let good = 0;
    for (let round = 0; round < 25; round++) {
      const committer = await start("loop", loop);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 50)); // a random point of the write loop
      const reported = Number(await committer.kill());
      // At least the last commit that the child reported, and never a mix of two.
      if (committer.first !== "" && read(loop) >= reported) good++;
    }
    claims.push([`${journal}: 25 kills at random points keep each reported commit`, good === 25, `${good}/25`]);
  }
  const db = new DatabaseSync(":memory:");
  const { v } = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
  report("U5", { sqlite: v }, claims);
}

const [mode, role, file] = process.argv.slice(2);
if (mode === "child" && role && file) child(role, file);
else await parent();
