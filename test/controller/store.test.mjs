import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, test } from "bun:test";
import { claimRule, controllerClaimRule } from "../../scripts/loop/_pr-claim-rules.mts";
import { STALE_RUNNER_DEFAULT_MAX_AGE_MS } from "../../scripts/loop/_stale-runner-detection.mts";
import { controllerRuns, openClaimStore, startController } from "../../scripts/controller/store.mts";

// The live and stale rows must not depend on the shell of the caller.
const previousMaxAge = process.env.DEVLOOPS_STALE_RUNNER_MAX_AGE_MS;
process.env.DEVLOOPS_STALE_RUNNER_MAX_AGE_MS = String(STALE_RUNNER_DEFAULT_MAX_AGE_MS);
afterAll(() => {
  if (previousMaxAge === undefined) delete process.env.DEVLOOPS_STALE_RUNNER_MAX_AGE_MS;
  else process.env.DEVLOOPS_STALE_RUNNER_MAX_AGE_MS = previousMaxAge;
});

const PR = { repo: "o/r", pr: 7 };
const ISSUE = { repo: "o/r", issue: 5 };
const T0 = "2026-01-01T00:00:00.000Z";
const SOON = "2026-01-01T00:01:00.000Z";
const LATE = "2026-01-01T02:00:00.000Z";
const held = (kind, runId, at = T0) => ({ kind, activeRun: { runId, claimedAt: at, updatedAt: at }, previousRun: null });

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempRoot() {
  const root = mkdtempSync(path.join(tmpdir(), "claim-store-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  // Without its own .git, a TMPDIR inside a checkout would resolve to that checkout's real database.
  mkdirSync(path.join(root, ".git"));
  return root;
}
const dbFile = (root) => path.join(root, ".pi", "controller", "controller.db");

function start(root) {
  const controller = startController(root, { now: T0 });
  cleanups.push(() => controller.release());
  return controller;
}

/** A store in a fresh checkout whose operator has confirmed that no earlier run is left. */
function confirmedStore() {
  const root = tempRoot();
  const controller = start(root);
  controller.store.confirmNoEarlierRuns();
  return { root, controller, store: controller.store };
}

function sql(file, statement) {
  const db = new DatabaseSync(file);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

/** Starts a Node child, and resolves with its first output line. The cleanup kills it. */
async function child(source, ...args) {
  const proc = spawn("node", ["--expose-gc", "--input-type=module", "-e", source, ...args], { stdio: ["ignore", "pipe", "inherit"], timeout: 30_000 });
  const exited = new Promise((resolve) => proc.on("close", resolve));
  const kill = async () => {
    proc.kill("SIGKILL");
    await exited;
  };
  cleanups.push(kill);
  const first = await new Promise((resolve) => {
    createInterface({ input: proc.stdout }).once("line", resolve);
    void exited.then(() => resolve(""));
  });
  return { first, kill };
}
const STORE_URL = new URL("../../scripts/controller/store.mts", import.meta.url).href;
const CONTROLLER = `const { startController } = await import(${JSON.stringify(STORE_URL)});
try {
  startController(process.argv[1]); // the result is dropped on purpose: the lock must survive a garbage collection
  gc();
  setImmediate(() => { gc(); console.log("running"); });
  setInterval(() => {}, 1000);
}
catch (error) { console.log(error.message); }`;

/** Rows of [name, rule, current claim, request, status or error, message]. */
const claimCases = () => {
  const takeover = { runId: "b", mode: "takeover", now: SOON };
  const corrupt = held("run", "a", "never");
  return [
    ["free target", claimRule, null, { runId: "b" }, "claimed_new"],
    ["own claim", claimRule, held("run", "b"), { runId: " b " }, "refreshed"],
    ["no run id", claimRule, null, { runId: " " }, "run_id_required"],
    ["live foreign owner", claimRule, held("run", "a"), { runId: "b" }, "active_run_exists", /Wait for it/],
    ["stale foreign owner", claimRule, held("run", "a"), { runId: "b", now: LATE }, "active_run_exists", /takeover --repo o\/r --pr 7/],
    ["takeover", claimRule, held("run", "a"), takeover, "taken_over"],
    ["takeover with the observed pin", claimRule, held("run", "a"), { ...takeover, expectPreviousRunId: "a", expectPreviousClaim: { claimedAt: T0, updatedAt: T0 } }, "taken_over"],
    ["takeover, other owner", claimRule, held("run", "a"), { ...takeover, expectPreviousRunId: "z" }, "active_run_exists", /not the displaced run z/],
    ["takeover, later heartbeat", claimRule, held("run", "a"), { ...takeover, expectPreviousClaim: { claimedAt: T0, updatedAt: SOON } }, "active_run_exists", /changed after the stale read/],
    ["takeover, empty pin", claimRule, held("run", "a"), { ...takeover, expectPreviousRunId: " " }, "run_id_required"],
    ["takeover, malformed pin", claimRule, held("run", "a"), { ...takeover, expectPreviousClaim: [] }, "run_id_required"],
    ["corrupt timestamps", claimRule, corrupt, { runId: "b" }, "active_run_exists", /corrupt timestamp/],
    ["explicit takeover of corrupt timestamps", claimRule, corrupt, takeover, "taken_over"],
    ["controller claim never expires", claimRule, held("controller", "a"), { runId: "b", mode: "takeover", now: LATE }, "ownership_lost", /`status`.*`resume`/],
    ["controller over a live run by hand", controllerClaimRule, held("run", "a"), { runId: "c" }, "active_run_exists"],
    ["controller over a stale run by hand", controllerClaimRule, held("run", "a"), { runId: "c", now: LATE }, "taken_over"],
    ["controller over corrupt timestamps", controllerClaimRule, corrupt, { runId: "c" }, "active_run_exists", /^(?!.*takeover).*release its claim with run ID a/s],
    // As in v1, a max age of 0 or NaN means the default, not "every run is stale".
    ["controller, max age 0", controllerClaimRule, held("run", "a"), { runId: "c", maxAgeMs: 0 }, "active_run_exists"],
    ["controller, max age NaN", controllerClaimRule, held("run", "a"), { runId: "c", now: LATE, maxAgeMs: Number.NaN }, "taken_over"],
    ["live owner of an issue", claimRule, held("run", "a"), { runId: "b", target: ISSUE }, "active_run_exists", /Wait for it/],
    ["stale owner of an issue", claimRule, held("run", "a"), { runId: "b", now: LATE, target: ISSUE }, "active_run_exists", /^(?!.*Wait).*stale owner run a.*takeover/s],
  ];
};

function check(name, result, outcome, message) {
  assert.equal(result.status ?? result.error, outcome, name);
  if (message) assert.match(result.message, message, name);
  if (result.ok === false) assert.match(result.recovery, /\S/, name);
}

test("claim rules: takeover pin, stale claim, foreign owner and corrupt timestamps", () => {
  for (const [name, rule, current, request, outcome, message] of claimCases()) {
    const { result } = rule(current, { target: PR, now: SOON, ...request });
    check(name, result, outcome, message);
    if (name === "controller over corrupt timestamps") assert.doesNotMatch(result.recovery, /takeover/, name);
  }
  const hostile = claimRule(held("run", "a"), { target: { repo: "o/r;id", pr: 7 }, runId: "b c", now: LATE }).result;
  assert.match(hostile.recovery, /--repo 'o\/r;id' --pr 7/);
  assert.match(hostile.message, /takeover --repo 'o\/r;id' --pr 7 --run-id 'b c'\./);
  const live = claimRule(held("run", "a"), { target: { repo: "o/r;id", pr: 7 }, runId: "b", now: SOON }).result;
  assert.match(live.message, /handoff --repo 'o\/r;id' --pr 7,/);
});

test("store: the same claim cases against stored claims", () => {
  const { root, store } = confirmedStore();
  for (const [name, rule, current, { target = PR, ...request }, outcome, message] of claimCases()) {
    sql(dbFile(root), "DELETE FROM claims");
    if (current) {
      sql(dbFile(root), `INSERT INTO claims (repo, issue, pr, kind, active_run) VALUES ('o/r', ${target.issue ?? "NULL"}, ${target.pr ?? "NULL"}, '${current.kind}', '${JSON.stringify(current.activeRun)}')`);
    }
    const op = rule === claimRule ? "claim" : "controllerClaim";
    check(name, store[op](target, { now: SOON, ...request }), outcome, message);
  }
});

test("store: a run by hand claims, takes over, hands back and releases", () => {
  const { root, store } = confirmedStore();
  const run = (op, runId, extra = {}) => {
    const result = store[op](PR, { runId, now: SOON, ...extra });
    return result.status ?? result.error;
  };
  assert.equal(run("assertOwner", "a"), "no_owner_record");
  assert.equal(run("assertOwner", "a", { requireExisting: true }), "ownership_missing");
  assert.equal(run("release", "a"), "release_noop");
  assert.equal(run("claim", "a"), "claimed_new");
  assert.equal(run("assertOwner", "a"), "owner_confirmed");
  assert.equal(run("claim", "b"), "active_run_exists");
  assert.equal(run("assertOwner", "b"), "ownership_lost");
  // A displaced run is told to stop, also when the owner is stale and a claim would offer a takeover.
  for (const op of ["release", "handoff"]) {
    const refused = store[op](PR, { runId: "b", now: LATE });
    assert.equal(refused.error, "ownership_lost", op);
    assert.match(refused.message, /owned by run a/, op);
    assert.equal(refused.recovery, "Stop run b. It has nothing to release.", op);
  }
  // Another connection holds the write lock: a read and a read-only assert still answer.
  const writer = new DatabaseSync(dbFile(root));
  try {
    writer.exec("BEGIN IMMEDIATE");
    assert.equal(store.read(PR).activeRun.runId, "a");
    assert.equal(run("assertOwner", "a", { readOnly: true }), "owner_confirmed");
  } finally {
    writer.close();
  }
  assert.equal(run("claim", "b", { mode: "takeover" }), "taken_over");
  assert.equal(run("handoff", "b"), "handoff_recorded");
  assert.equal(run("handoff", "b"), "handoff_noop");
  assert.equal(run("release", "b"), "ownership_lost");
  assert.equal(run("claim", "c"), "claimed_new");
  assert.equal(run("release", "c"), "released");
  assert.equal(store.read(PR).activeRun, null);
});

test("store: a controller claim outlives its runs and refuses an older run id", () => {
  const { store } = confirmedStore();
  const at = (runId) => ({ runId, now: LATE });
  assert.equal(store.controllerClaim(PR, { runId: "r1", now: T0 }).status, "claimed_new");
  assert.equal(store.controllerClaim(PR, at("r2")).status, "run_started");
  for (const op of ["claim", "assertOwner", "release", "handoff"]) {
    const refused = store[op](PR, at("r1"));
    assert.equal(refused.error, "ownership_lost", op);
    assert.match(refused.message, /held by the controller.*`status`.*`resume`/, op);
  }
  assert.equal(store.drop(PR).error, "active_run_exists", "a controller claim with an active run is not dropped");
  assert.equal(store.handoff(PR, at("r2")).status, "handoff_recorded");
  assert.equal(store.claim(PR, at("hand")).error, "ownership_lost", "the claim is kept after a hand-back");
  assert.equal(store.drop(PR).status, "dropped");
  assert.equal(store.claim(PR, at("hand")).status, "claimed_new");
  assert.equal(store.drop(PR).error, "active_run_exists", "the controller never drops a claim of a run by hand");
});

test("store: a claim for an issue also covers the pull request that its run opens", () => {
  const { store } = confirmedStore();
  assert.equal(store.bindPr(ISSUE, 7, { runId: "a" }).error, "ownership_missing");
  store.controllerClaim(ISSUE, { runId: "a", now: T0 });
  assert.equal(store.bindPr(ISSUE, 7, { runId: "old" }).error, "ownership_lost");
  store.claim({ repo: "o/r", pr: 8 }, { runId: "other", now: T0 });
  assert.equal(store.bindPr(ISSUE, 8, { runId: "a" }).error, "active_run_exists");
  assert.equal(store.bindPr(ISSUE, 7, { runId: "a" }).status, "bound");
  assert.equal(store.assertOwner({ repo: "O/R", pr: 7 }, { runId: "a", now: SOON }).status, "owner_confirmed");
  const refused = store.claim(PR, { runId: "hand", now: SOON });
  assert.equal(refused.error, "ownership_lost");
  assert.match(refused.message, /`status`.*`resume`/);
  const second = store.bindPr(ISSUE, 9, { runId: "a" });
  assert.equal(second.error, "active_run_exists");
  assert.match(second.message, /PR 7.*PR 9.*Release run a, drop/);
  assert.match(second.recovery, /^operator: release run a, drop/);
  assert.equal(store.read(PR).activeRun.runId, "a", "PR 7 stays covered");
  for (const runId of ["", " "]) assert.equal(store.bindPr(ISSUE, 7, { runId }).error, "run_id_required", JSON.stringify(runId));
  assert.equal(store.bindPr(ISSUE, 7, { runId: " a " }).status, "bound");
  // The row of PR 7 holds issue 5, so a bind from issue 6 must not remove it.
  const next = { repo: "o/r", issue: 6 };
  store.controllerClaim(next, { runId: "a", now: T0 });
  const taken = store.bindPr(next, 7, { runId: "a" });
  assert.equal(taken.error, "active_run_exists");
  assert.match(taken.message, /already bound to Issue o\/r#5/);
  assert.match(taken.recovery, /^operator: .*release run a/);
  assert.equal(store.read(ISSUE).activeRun.runId, "a", "the claim of issue 5 is still there");
  // A foreign owner by hand holds only the issue, so the refusal must not name a PR claim or a --pr command.
  const byHand = { repo: "o/r", issue: 9 };
  store.claim(byHand, { runId: "a", now: T0 });
  for (const now of [SOON, LATE]) {
    const foreignRun = store.bindPr(byHand, 10, { runId: "b", now });
    assert.equal(foreignRun.error, "ownership_lost", now);
    assert.match(foreignRun.message, /^Issue o\/r#9 is owned by run a/, now);
    assert.doesNotMatch(foreignRun.recovery, /--pr/, now);
  }
});

test("store: a run binds the pull request that it already claimed itself", () => {
  const { store } = confirmedStore();
  store.claim(ISSUE, { runId: "a", now: T0 });
  store.claim(PR, { runId: "a", now: T0 });
  assert.equal(store.bindPr(ISSUE, 7, { runId: "a" }).status, "bound");
  assert.deepEqual(store.read(PR), store.read(ISSUE));
});

test("store: a failed write reports the file and the first error", () => {
  const { root, store } = confirmedStore();
  sql(dbFile(root), "CREATE TRIGGER t BEFORE INSERT ON claims BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END");
  assert.throws(() => store.claim(PR, { runId: "a" }), /controller\.db.*disk full.*run the command again/s);

  // bindPr deletes the row of the pull request and updates the row of the issue: both or neither.
  sql(dbFile(root), "DROP TRIGGER t");
  store.claim(ISSUE, { runId: "a", now: T0 });
  store.claim(PR, { runId: "a", now: T0 });
  sql(dbFile(root), "CREATE TRIGGER u BEFORE UPDATE OF pr ON claims BEGIN SELECT RAISE(ABORT, 'no update'); END");
  assert.throws(() => store.bindPr(ISSUE, 7, { runId: "a" }), /no update/);
  assert.equal(store.read(PR)?.activeRun.runId, "a", "the claim of the pull request is still there");

  // The creation of the database fails the same way: the path links into a folder that does not exist.
  const broken = tempRoot();
  mkdirSync(path.dirname(dbFile(broken)), { recursive: true });
  symlinkSync(path.join(broken, "missing", "controller.db"), dbFile(broken));
  assert.throws(() => startController(broken), { message: /controller\.db cannot be used.*run the command again/s, recovery: /^operator: / });
});

test("store: an index that disagrees with its table is damage, also when only integrity_check sees it", () => {
  const { root, controller, store } = confirmedStore();
  store.controllerClaim(PR, { runId: "a", now: T0 });
  store.handoff(PR, { runId: "a", now: T0 }); // drop refuses an active run before it deletes
  controller.release();
  const db = new DatabaseSync(dbFile(root));
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'sqlite_autoindex_claims_2'").get();
  const { page_size: size } = db.prepare("PRAGMA page_size").get();
  db.close();
  const bytes = readFileSync(dbFile(root));
  assert.equal(bytes[rootpage * size - 1], 7, "the last byte of the only (repo, pr) entry is the pr number");
  bytes[rootpage * size - 1] = 8;
  writeFileSync(dbFile(root), bytes);
  // SQLite reports this with the extended code SQLITE_CORRUPT_INDEX.
  assert.throws(() => store.drop({ repo: "o/r", pr: 8 }), /damaged.*Stop a running controller\. Start the controller/s);
  assert.match(start(root).notice, /damaged/);
});

test("a damaged or unreadable lock file refuses the start and names the recovery", () => {
  for (const damage of [(file) => writeFileSync(file, "not a database ".repeat(100)), (file) => mkdirSync(file)]) {
    const root = tempRoot();
    mkdirSync(path.dirname(dbFile(root)), { recursive: true });
    damage(path.join(path.dirname(dbFile(root)), "controller.lock.db"));
    assert.throws(() => startController(root), /controller\.lock\.db cannot be (read|taken).*delete this file/s);
    assert.throws(() => controllerRuns(root), { message: /controller\.lock\.db cannot be read.*delete this file/s, recovery: /^operator: / });
  }
});

test("the read of `status` holds the lock file for a moment, and a start waits for it", async () => {
  const root = tempRoot();
  start(root).release();
  const reader = await child(`import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN");
db.prepare("SELECT 1 FROM sqlite_master").get();
console.log("held");
setTimeout(() => db.exec("COMMIT"), 200);`, path.join(path.dirname(dbFile(root)), "controller.lock.db"));
  assert.equal(reader.first, "held");
  start(root);
});

test("store: a corrupt claim row and an unknown schema version refuse with their recovery", () => {
  const { root, controller, store } = confirmedStore();
  store.claim(PR, { runId: "a", now: T0 });
  sql(dbFile(root), "UPDATE claims SET active_run = '{'");
  assert.throws(() => store.claim(PR, { runId: "a", now: T0 }), /corrupt.*Stop the controller and move/s);
  controller.release();
  sql(dbFile(root), "PRAGMA user_version = 99");
  for (const open of [() => openClaimStore(root).read(PR), () => startController(root)]) {
    assert.throws(open, { message: /schema version 99.*requires version 1.*Update/s, recovery: /^operator: Update/ });
  }
});

test("store: a command never creates the database", () => {
  const root = tempRoot();
  assert.throws(() => openClaimStore(root).claim(PR, { runId: "a" }), /no claim database.*Start the controller/s);
  assert.equal(existsSync(dbFile(root)), false);
});

test("a kill in a write leaves the last complete state", async () => {
  const { root, store } = confirmedStore();
  store.claim(PR, { runId: "a", now: T0 });
  const writer = await child(`import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE; DELETE FROM claims; DELETE FROM meta");
console.log("written");
setInterval(() => db.isOpen, 1000);`, dbFile(root));
  assert.equal(writer.first, "written");
  await writer.kill();
  assert.equal(store.read(PR).activeRun.runId, "a");
});

test("a second controller fails at once and names the running one; a kill frees the lock", async () => {
  const root = tempRoot();
  const first = await child(CONTROLLER, root);
  assert.equal(first.first, "running");
  const started = performance.now();
  assert.throws(() => startController(root), /already runs.*pid \d+.*Use it, or stop it/s);
  // Below the busy timeout of the take, so the refusal did not wait for it.
  assert.ok(performance.now() - started < 900);
  await first.kill();
  start(root);
});

test("a lost or damaged database is replaced, resumes nothing and waits for the confirmation", async () => {
  const damage = {
    lost: (file) => rmSync(file),
    damaged: (file) => writeFileSync(file, "not a database ".repeat(100)),
    // A valid header with a damaged page.
    "damaged page": (file) => {
      const bytes = readFileSync(file);
      bytes.fill(0xff, 4096, 8192);
      writeFileSync(file, bytes);
    },
    // An empty file with a journal of a creation that a crash ended.
    "empty file": (file) => {
      writeFileSync(file, "");
      writeFileSync(`${file}-journal`, "leftover");
    },
  };
  for (const [name, break_] of Object.entries(damage)) {
    const reason = name.startsWith("damaged") ? "damaged" : "lost";
    const { root, controller, store } = confirmedStore();
    store.claim(PR, { runId: "a", now: T0 });
    controller.release();
    break_(dbFile(root));
    if (reason === "damaged") assert.throws(() => store.assertOwner(PR, { runId: "a" }), /damaged.*Start the controller/s);
    const next = start(root);
    assert.match(next.notice, new RegExp(`${reason}.*confirm with \`resume\``, "s"));
    assert.match(next.notice, reason === "lost" ? /^There was no claim database \(lost or never created\)/ : /^The claim database was damaged/, name);
    assert.equal(next.store.read(PR), null, "resumes nothing");
    // A coordinator that still runs from before is refused too.
    for (const op of ["claim", "assertOwner", "controllerClaim"]) {
      const refused = next.store[op](PR, { runId: "a", now: T0 });
      assert.equal(refused.error, "unconfirmed_runs", op);
      assert.match(refused.message, /confirm with `resume`/, op);
      assert.match(refused.recovery, /^operator: .*`resume`/, op);
    }
    next.release();
    const again = start(root);
    assert.match(again.notice, /still missing.*confirm with `resume`/, name);
    next.store.confirmNoEarlierRuns();
    again.release();
    assert.equal(start(root).notice, null, name);
    assert.equal(next.store.claim(PR, { runId: "b", now: T0 }).status, "claimed_new");
    const kept = readdirSync(path.dirname(dbFile(root))).filter((entry) => /\.damaged-\d+$/.test(entry));
    assert.equal(kept.length, name === "lost" ? 0 : 1, name);
    assert.equal(existsSync(`${dbFile(root)}-journal`), false, name);
  }
});

test("the claims table holds no head, phase, next action or verdict", () => {
  const { root } = confirmedStore();
  const db = new DatabaseSync(dbFile(root));
  const columns = db.prepare("SELECT name FROM pragma_table_info('claims')").all().map((row) => row.name);
  db.close();
  // No head, phase, next action or verdict: GitHub and the gate files own them.
  assert.deepEqual(columns, ["id", "repo", "issue", "pr", "kind", "active_run", "previous_run"]);
});
