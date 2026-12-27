import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "bun:test";
import { claimRule, controllerClaimRule } from "../../scripts/loop/_pr-claim-rules.mts";
import { openClaimStore, startController } from "../../scripts/controller/store.mts";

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
  const proc = spawn("node", ["--input-type=module", "-e", source, ...args], { stdio: ["ignore", "pipe", "inherit"], timeout: 30_000 });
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
try { startController(process.argv[1]); console.log("running"); setInterval(() => {}, 1000); }
catch (error) { console.log(error.message); }`;

test("claim rules: takeover pin, stale claim, foreign owner and corrupt timestamps", () => {
  const takeover = { runId: "b", mode: "takeover", now: SOON };
  const corrupt = held("run", "a", "never");
  const rows = [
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
    ["controller over corrupt timestamps", controllerClaimRule, corrupt, { runId: "c" }, "active_run_exists"],
  ];
  for (const [name, rule, current, request, outcome, message] of rows) {
    const { result } = rule(current, { target: PR, now: SOON, ...request });
    assert.equal(result.status ?? result.error, outcome, name);
    if (message) assert.match(result.message, message, name);
  }
});

test("store: a run by hand claims, takes over, hands back and releases", () => {
  const { store } = confirmedStore();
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
  assert.equal(run("release", "b"), "ownership_lost");
  assert.equal(run("handoff", "b"), "ownership_lost");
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
});

test("store: a corrupt claim row and an unknown schema version refuse with their recovery", () => {
  const { root, controller, store } = confirmedStore();
  store.claim(PR, { runId: "a", now: T0 });
  sql(dbFile(root), "UPDATE claims SET active_run = '{'");
  assert.throws(() => store.claim(PR, { runId: "a", now: T0 }), /corrupt.*Stop the controller and move/s);
  controller.release();
  sql(dbFile(root), "PRAGMA user_version = 99");
  for (const open of [() => openClaimStore(root).read(PR), () => startController(root)]) {
    assert.throws(open, /schema version 99.*requires version 1.*Update/s);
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
  assert.ok(performance.now() - started < 2000);
  await first.kill();
  start(root);
});

test("a lost or damaged database is replaced, resumes nothing and waits for the confirmation", async () => {
  const damage = {
    lost: (file) => rmSync(file),
    damaged: (file) => writeFileSync(file, "not a database ".repeat(100)),
  };
  for (const [reason, break_] of Object.entries(damage)) {
    const { root, controller, store } = confirmedStore();
    store.claim(PR, { runId: "a", now: T0 });
    controller.release();
    break_(dbFile(root));
    if (reason === "damaged") assert.throws(() => store.assertOwner(PR, { runId: "a" }), /damaged.*Start the controller/s);
    const next = start(root);
    assert.match(next.notice, new RegExp(`${reason}.*confirm with \`resume\``, "s"));
    assert.equal(next.store.read(PR), null, "resumes nothing");
    // A coordinator that still runs from before is refused too.
    for (const op of ["claim", "assertOwner", "controllerClaim"]) {
      const refused = next.store[op](PR, { runId: "a", now: T0 });
      assert.equal(refused.error, "unconfirmed_runs", op);
      assert.match(refused.message, /confirm with `resume`/, op);
    }
    next.store.confirmNoEarlierRuns();
    assert.equal(next.store.claim(PR, { runId: "b", now: T0 }).status, "claimed_new");
    const kept = readdirSync(path.dirname(dbFile(root))).filter((name) => name.includes(".damaged-"));
    assert.equal(kept.length, reason === "damaged" ? 1 : 0);
  }
});

test("a rebuild restores nothing from the database, at the same head or a new one", () => {
  const { root, controller, store } = confirmedStore();
  store.claim(PR, { runId: "a", now: T0 });
  const db = new DatabaseSync(dbFile(root));
  const columns = db.prepare("SELECT name FROM pragma_table_info('claims')").all().map((row) => row.name);
  db.close();
  // No head, phase, next action or verdict: GitHub and the gate files own them.
  assert.deepEqual(columns, ["id", "repo", "issue", "pr", "kind", "active_run", "previous_run"]);
  controller.release();
  rmSync(dbFile(root));
  assert.equal(start(root).store.read(PR), null);
});
