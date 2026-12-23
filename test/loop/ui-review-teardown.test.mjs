import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";

import { teardown, ROW_STATUS, WORKTREE_STATUS, PROCESS_STATUS, GIST_STATUS } from "@dev-loops/core/loop/ui-review-teardown";
import { driveUiReview } from "@dev-loops/core/loop/ui-review-drive";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { parseUiReviewTeardownCliArgs, killProcess, runCli } from "../../scripts/loop/ui-review-teardown.mjs";

// A Stage-1 provision result: a booted app (pid), applied migrations, a worktree.
const PROVISION = {
  ok: true,
  worktreePath: "/repo/tmp/worktrees/dev-loops/pr-7",
  migrations: { pending: 2, applied: 2, destructive: [], detail: "2 applied" },
  boot: { pid: 4242, ready: true },
};

// A Stage-2 drive result that DID drive mutating steps (rows may have been made).
const DRIVE_WITH_STEPS = { ok: true, stopped: false, steps: [{ flow: "users", step: "create", ok: true }] };
// A drive that stopped before driving anything (auth failed) — created nothing.
const DRIVE_STOPPED = { ok: false, stopped: true, steps: [] };

// Recording seams: every destructive seam logs whether it was called, so a test
// can assert the confirmation gate actually blocked (not merely no-op'd) a step.
// A Stage-4 report result carrying a published GitHub-native hosting gist.
const REPORT_WITH_GIST = { ok: true, hosting: { hosting: "github-gist", gist: { id: "abc123def456", url: "https://gist.github.com/u/abc123def456" } } };

function makeSeams(overrides = {}) {
  const calls = { kill: 0, drop: 0, removeWorktree: 0, deleteGist: 0 };
  const seams = {
    killProcess: async () => {
      calls.kill += 1;
      return { stopped: true, forced: false, detail: "stopped via SIGTERM" };
    },
    dropRows: async ({ rows }) => {
      calls.drop += 1;
      return { ok: true, dropped: rows.length, detail: "dropped" };
    },
    removeWorktree: async () => {
      calls.removeWorktree += 1;
      return { removed: "/repo/tmp/worktrees/dev-loops/pr-7", ok: true, detail: "removed" };
    },
    deleteGist: async () => {
      calls.deleteGist += 1;
      return { ok: true, detail: "deleted via gh gist delete" };
    },
    log: () => {},
    ...overrides,
  };
  return { seams, calls };
}

test("teardown always emits a ledger enumerating every known side effect (confirmed success)", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_WITH_STEPS, rowManifest: [{ table: "users", id: 1 }], gist: REPORT_WITH_GIST.hosting.gist, confirm: true },
    seams,
  );

  assert.equal(res.ok, true);
  assert.equal(res.confirmed, true);
  // Ledger enumerates ALL side-effect categories.
  assert.ok(res.ledger.migrations, "migrations enumerated");
  assert.ok(res.ledger.rows, "rows enumerated");
  assert.ok(res.ledger.worktree, "worktree enumerated");
  assert.ok(res.ledger.gist, "gist enumerated");
  assert.ok(res.ledger.process, "process enumerated");
  // Migrations recorded as applied-not-reverted (non-goal: no rollback).
  assert.equal(res.ledger.migrations.applied, 2);
  assert.equal(res.ledger.migrations.reverted, false);
  // Destructive steps ran (confirmed): app stopped, rows dropped, worktree removed, gist deleted.
  assert.equal(res.ledger.process.status, PROCESS_STATUS.STOPPED);
  assert.equal(res.ledger.rows.status, ROW_STATUS.DROPPED);
  assert.equal(res.ledger.rows.dropped, 1);
  assert.equal(res.ledger.worktree.status, WORKTREE_STATUS.REMOVED);
  assert.equal(res.ledger.worktree.path, PROVISION.worktreePath);
  assert.equal(res.ledger.gist.status, GIST_STATUS.DELETED);
  assert.equal(res.ledger.gist.id, "abc123def456");
  assert.deepEqual(calls, { kill: 1, drop: 1, removeWorktree: 1, deleteGist: 1 });
});

test("confirmation gate blocks destructive steps (no --confirm): app stops, row-drop + worktree-removal do NOT run, ledger still emitted", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_WITH_STEPS, rowManifest: [{ table: "users", id: 1 }], confirm: false },
    seams,
  );

  // The ledger is STILL emitted in full.
  assert.ok(res.ledger.migrations && res.ledger.rows && res.ledger.worktree && res.ledger.process);
  assert.equal(res.confirmed, false);
  // App stop is a clean shutdown — NOT gated on confirmation — so it ran.
  assert.equal(calls.kill, 1);
  assert.equal(res.ledger.process.status, PROCESS_STATUS.STOPPED);
  // Destructive steps were BLOCKED — the seams were never called.
  assert.equal(calls.drop, 0, "row drop must not run without confirmation");
  assert.equal(calls.removeWorktree, 0, "worktree removal must not run without confirmation");
  assert.equal(res.ledger.rows.status, ROW_STATUS.SKIPPED_UNCONFIRMED);
  assert.equal(res.ledger.worktree.status, WORKTREE_STATUS.SKIPPED_UNCONFIRMED);
  assert.equal(res.ledger.worktree.removed, false);
  // No confirmation is not a failure.
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
});

test("untagged rows: confirmed drive with no manifest reports 'rows may remain (untagged)', never guesses", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_WITH_STEPS, rowManifest: null, confirm: true },
    seams,
  );
  assert.equal(res.ledger.rows.status, ROW_STATUS.MAY_REMAIN_UNTAGGED);
  assert.match(res.ledger.rows.detail, /may remain \(untagged\)/i);
  assert.equal(calls.drop, 0, "must not guess-drop untagged rows");
  // Not a teardown failure — the honest expected state.
  assert.equal(res.ok, true);
});

test("teardown drops the rows of driveResult.rowManifest when no explicit manifest is given", async () => {
  const rows = [{ table: "users", id: 7 }];
  let droppedRows = null;
  const { seams } = makeSeams({
    dropRows: async (a) => { droppedRows = a.rows; return { ok: true, dropped: a.rows.length, detail: "dropped" }; },
  });
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: { ...DRIVE_WITH_STEPS, rowManifest: rows }, confirm: true },
    seams,
  );
  assert.deepEqual(droppedRows, rows);
  assert.equal(res.ledger.rows.status, ROW_STATUS.DROPPED);
});

test("no rows created: a drive that stopped before driving reports 'none'", async () => {
  const { seams } = makeSeams();
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_STOPPED, confirm: true },
    seams,
  );
  assert.equal(res.ledger.rows.status, ROW_STATUS.NONE);
});

test("null PID: ledger reports the process may still be running (no blind kill)", async () => {
  const { seams, calls } = makeSeams();
  const provisionNoPid = { ...PROVISION, boot: { pid: null, ready: true } };
  const res = await teardown({ provisionResult: provisionNoPid, confirm: true }, seams);
  assert.equal(calls.kill, 0, "no PID => never call kill");
  assert.equal(res.ledger.process.status, PROCESS_STATUS.MAY_BE_RUNNING);
  assert.equal(res.ledger.process.pid, null);
});

test("failed kill is reported, not swallowed", async () => {
  const { seams } = makeSeams({
    killProcess: async () => ({ stopped: false, forced: true, detail: "process still alive after SIGKILL" }),
  });
  const res = await teardown({ provisionResult: PROVISION, confirm: true }, seams);
  assert.equal(res.ok, false, "a failed kill fails the teardown result");
  assert.equal(res.ledger.process.status, PROCESS_STATUS.KILL_FAILED);
  assert.ok(res.errors.some((e) => /app stop FAILED/.test(e)), "kill failure surfaced in errors");
});

test("force-kill (SIGKILL fallback) is recorded in the ledger", async () => {
  const { seams } = makeSeams({
    killProcess: async () => ({ stopped: true, forced: true, detail: "force-killed after grace" }),
  });
  const res = await teardown({ provisionResult: PROVISION, confirm: true }, seams);
  assert.equal(res.ledger.process.status, PROCESS_STATUS.STOPPED);
  assert.equal(res.ledger.process.forced, true);
});

test("failed row drop (confirmed manifest) is reported, not swallowed", async () => {
  const { seams } = makeSeams({
    dropRows: async () => ({ ok: false, dropped: 0, detail: "db connection refused" }),
  });
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_WITH_STEPS, rowManifest: [{ id: 1 }], confirm: true },
    seams,
  );
  assert.equal(res.ok, false);
  assert.equal(res.ledger.rows.status, ROW_STATUS.DROP_FAILED);
  assert.ok(res.errors.some((e) => /row drop FAILED/.test(e)));
});

test("failed worktree removal (confirmed) is reported, not swallowed", async () => {
  const { seams } = makeSeams({
    removeWorktree: async () => ({ removed: null, ok: false, detail: "refused: not under namespace" }),
  });
  const res = await teardown({ provisionResult: PROVISION, confirm: true }, seams);
  assert.equal(res.ok, false);
  assert.equal(res.ledger.worktree.status, WORKTREE_STATUS.REMOVE_FAILED);
  assert.ok(res.errors.some((e) => /worktree removal FAILED/.test(e)));
});

test("--no-stop-app path leaves the process untouched but still enumerates it", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown({ provisionResult: PROVISION, stopApp: false, confirm: true }, seams);
  assert.equal(calls.kill, 0);
  assert.equal(res.ledger.process.status, PROCESS_STATUS.SKIPPED);
  assert.equal(res.ledger.process.pid, 4242);
});

// Fix 1: a PID that is not a positive integer must NEVER reach the kill seam.
// The CLI's group-kill would signal `process.kill(0)` (this loop's OWN group)
// for pid 0 or `process.kill(-1)` (every process) for pid -1.
for (const badPid of [0, -1, NaN, 3.5, "4242", {}]) {
  test(`non-positive/non-integer PID (${String(badPid)}) never reaches the kill seam; ledger reports may-be-running`, async () => {
    const { seams, calls } = makeSeams();
    const provisionBadPid = { ...PROVISION, boot: { pid: badPid, ready: true } };
    const res = await teardown({ provisionResult: provisionBadPid, confirm: true }, seams);
    assert.equal(calls.kill, 0, "unusable PID => never call kill");
    assert.equal(res.ledger.process.status, PROCESS_STATUS.MAY_BE_RUNNING);
    assert.equal(res.ledger.process.pid, null, "unusable PID is nulled in the ledger");
    assert.match(res.ledger.process.detail, /may still be running/i);
  });
}

// Fix 2: the always-emit-ledger invariant must survive a seam that THROWS.
test("a throwing kill seam still yields a fully-emitted ledger (KILL_FAILED, ok:false)", async () => {
  const { seams } = makeSeams({
    killProcess: async () => { throw new Error("kill seam boom"); },
  });
  const res = await teardown({ provisionResult: PROVISION, confirm: true }, seams);
  assert.equal(res.ok, false);
  assert.equal(res.ledger.process.status, PROCESS_STATUS.KILL_FAILED);
  // Ledger is STILL emitted in full despite the throw.
  assert.ok(res.ledger.migrations && res.ledger.rows && res.ledger.worktree && res.ledger.process);
  assert.ok(res.errors.some((e) => /kill seam threw/.test(e)));
});

test("a throwing removeWorktree seam still yields a fully-emitted ledger (REMOVE_FAILED, ok:false)", async () => {
  const { seams } = makeSeams({
    removeWorktree: async () => { throw new Error("rm seam boom"); },
  });
  const res = await teardown({ provisionResult: PROVISION, confirm: true }, seams);
  assert.equal(res.ok, false);
  assert.equal(res.ledger.worktree.status, WORKTREE_STATUS.REMOVE_FAILED);
  assert.ok(res.ledger.migrations && res.ledger.rows && res.ledger.worktree && res.ledger.process);
  assert.ok(res.errors.some((e) => /removeWorktree seam threw/.test(e)));
});

test("a throwing dropRows seam still yields a fully-emitted ledger (DROP_FAILED, ok:false)", async () => {
  const { seams } = makeSeams({
    dropRows: async () => { throw new Error("drop seam boom"); },
  });
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_WITH_STEPS, rowManifest: [{ id: 1 }], confirm: true },
    seams,
  );
  assert.equal(res.ok, false);
  assert.equal(res.ledger.rows.status, ROW_STATUS.DROP_FAILED);
  assert.ok(res.ledger.migrations && res.ledger.rows && res.ledger.worktree && res.ledger.process);
  assert.ok(res.errors.some((e) => /drop seam threw/.test(e)));
});

// Fix 2: a non-string worktreePath must not throw (path.resolve would); it is
// recorded as a malformed-path failure and the removeWorktree seam is not called.
test("malformed (non-string) worktreePath fails closed, never reaches removeWorktree, ledger still emitted", async () => {
  const { seams, calls } = makeSeams();
  const provisionBadPath = { ...PROVISION, worktreePath: { not: "a string" } };
  const res = await teardown({ provisionResult: provisionBadPath, confirm: true }, seams);
  assert.equal(calls.removeWorktree, 0, "malformed path must not reach the removal seam");
  assert.equal(res.ledger.worktree.status, WORKTREE_STATUS.REMOVE_FAILED);
  assert.match(res.ledger.worktree.detail, /malformed worktree path/i);
  assert.equal(res.ok, false);
});

// Fix 3(a): unconfirmed drive-with-steps and no manifest => rows may remain.
test("confirm:false + drive-with-steps + no manifest => MAY_REMAIN_UNTAGGED, drop seam not called", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_WITH_STEPS, rowManifest: null, confirm: false },
    seams,
  );
  assert.equal(res.ledger.rows.status, ROW_STATUS.MAY_REMAIN_UNTAGGED);
  assert.equal(calls.drop, 0);
  assert.equal(res.ok, true);
});

// Fix 3(b): unconfirmed stopped-drive (no rows) => NONE.
test("confirm:false + stopped drive (no rows) => ROW_STATUS.NONE", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: DRIVE_STOPPED, confirm: false },
    seams,
  );
  assert.equal(res.ledger.rows.status, ROW_STATUS.NONE);
  assert.equal(calls.drop, 0);
});

// Fix 3(c): provision without worktreePath => distinct MISSING_PATH status (NOT
// conflated with SKIPPED_UNCONFIRMED — the ledger must say WHY removal did not
// run: a missing path, not a withheld confirmation). Holds even with confirm:true.
test("provision without worktreePath => MISSING_PATH (distinct from unconfirmed-skip), removeWorktree not called", async () => {
  const { seams, calls } = makeSeams();
  const provisionNoWorktree = { ...PROVISION, worktreePath: undefined };
  const res = await teardown({ provisionResult: provisionNoWorktree, confirm: true }, seams);
  assert.equal(res.ledger.worktree.status, WORKTREE_STATUS.MISSING_PATH);
  assert.notEqual(res.ledger.worktree.status, WORKTREE_STATUS.SKIPPED_UNCONFIRMED);
  assert.match(res.ledger.worktree.detail, /no worktree path/i);
  assert.equal(res.ledger.worktree.path, null);
  assert.equal(calls.removeWorktree, 0);
});

// Folded defer: real killProcess against a spawned child process. Each child
// prints "ready" AFTER its handlers are installed; the test waits for that line
// to avoid a startup race where a signal arrives before the child is set up.
function spawnReadyChild(script) {
  const child = spawn((Bun.which("node") ?? "node"), ["-e", script], { detached: true });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.stdout.on("data", (buf) => {
      if (buf.toString().includes("ready")) resolve(child);
    });
  });
}

test("killProcess stops a real short-lived child (stopped:true via SIGTERM)", async () => {
  const child = await spawnReadyChild("console.log('ready'); setInterval(() => {}, 60000)");
  const res = await killProcess({ pid: child.pid, graceMs: 3000, pollMs: 50 });
  assert.equal(res.stopped, true);
});

test("killProcess escalates to SIGKILL (forced:true) for a child that ignores SIGTERM", async () => {
  // Traps SIGTERM (no-op) and keeps running; only the SIGKILL fallback stops it.
  const child = await spawnReadyChild("process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 60000)");
  const res = await killProcess({ pid: child.pid, graceMs: 500, pollMs: 50 });
  assert.equal(res.stopped, true);
  assert.equal(res.forced, true, "SIGTERM-ignoring child forces the SIGKILL escalation");
});

// Thread 1: win32 has no process-group signalling and Stage 1 boots the app
// detached via a shell, so a bare shell-PID kill would leave the real server
// running while a bare-pid poll falsely reports stopped. killProcess must FAIL
// CLOSED on win32 — the kill is NOT ATTEMPTED, so it reports may-be-running
// (never a false STOPPED) via mayBeRunning:true, which the core maps to
// MAY_BE_RUNNING (non-fatal: a "couldn't stop", not a failed attempt).
test("killProcess fails closed on win32 (process-group kill unsupported): not attempted, may-be-running", async () => {
  const res = await killProcess({ pid: 4242, platform: "win32" });
  assert.equal(res.stopped, false, "win32 must not claim the app stopped");
  assert.equal(res.forced, false);
  assert.equal(res.mayBeRunning, true, "win32 kill is not attempted => may-be-running, not a failed attempt");
  assert.match(res.detail, /win32.*(may still be running|unsupported)/i);
});

test("win32 killProcess flows to a MAY_BE_RUNNING ledger (non-fatal), never a false STOPPED", async () => {
  const { seams } = makeSeams({ killProcess: (a) => killProcess({ ...a, platform: "win32" }) });
  const res = await teardown({ provisionResult: PROVISION, confirm: true }, seams);
  assert.notEqual(res.ledger.process.status, PROCESS_STATUS.STOPPED, "win32 must never report a false STOPPED");
  assert.equal(res.ledger.process.status, PROCESS_STATUS.MAY_BE_RUNNING);
  assert.equal(res.ok, true, "not-attempted (couldn't stop) is non-fatal, matching the null-PID may-be-running treatment");
  assert.ok(!res.errors.some((e) => /app stop FAILED/.test(e)), "win32 not-attempted must not surface as a kill failure");
  assert.match(res.ledger.process.detail, /win32/i);
});

// Thread 2: --drive-result is optional only when OMITTED. A SUPPLIED-but-
// unreadable path must FAIL CLOSED (clear error), never be silently nulled into
// an incomplete ledger that misreports rows off missing input.
test("runCli: supplied-but-unreadable --drive-result fails closed (not silent null + incomplete ledger)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-drive-"));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify(PROVISION));
  const missingDrivePath = join(dir, "does-not-exist.json"); // supplied, unreadable

  const argv = ["--repo-root", "/r", "--provision-result", provisionPath, "--drive-result", missingDrivePath];
  const sink = { write: () => true };
  await assert.rejects(
    runCli(argv, { stdout: sink, stderr: sink }),
    /cannot read .*does-not-exist/i,
  );
});

// Thread 1 (prior): a present-but-malformed --row-manifest must FAIL CLOSED (clear parse
// error), never be silently nulled into a misleading "may remain (untagged)"
// ledger even though a manifest file WAS supplied. Absent --row-manifest is the
// honest untagged path and stays fine (covered by the core tests above).
test("runCli: present-but-malformed --row-manifest fails closed with a clear parse error (not silent null)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-manifest-"));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify(PROVISION));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ notRows: [{ id: 1 }] })); // wrong shape

  const argv = ["--repo-root", "/r", "--provision-result", provisionPath, "--row-manifest", manifestPath];
  const sink = { write: () => true };
  await assert.rejects(
    runCli(argv, { stdout: sink, stderr: sink }),
    /--row-manifest .* malformed/i,
  );
});

test("gist prune: no gist in the report result => GIST_STATUS.NONE, deleteGist not called", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown({ provisionResult: PROVISION, confirm: true }, seams);
  assert.equal(res.ledger.gist.status, GIST_STATUS.NONE);
  assert.equal(calls.deleteGist, 0);
});

test("gist prune: unconfirmed retains the gist (SKIPPED_UNCONFIRMED), deleteGist not called", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown({ provisionResult: PROVISION, gist: REPORT_WITH_GIST.hosting.gist, confirm: false }, seams);
  assert.equal(res.ledger.gist.status, GIST_STATUS.SKIPPED_UNCONFIRMED);
  assert.equal(res.ledger.gist.id, "abc123def456");
  assert.equal(calls.deleteGist, 0);
  assert.equal(res.ok, true);
});

test("gist prune: a failed delete is reported (DELETE_FAILED, ok:false), never swallowed", async () => {
  const { seams } = makeSeams({
    deleteGist: async () => ({ ok: false, detail: "gh gist delete exit 1: not found" }),
  });
  const res = await teardown({ provisionResult: PROVISION, gist: REPORT_WITH_GIST.hosting.gist, confirm: true }, seams);
  assert.equal(res.ledger.gist.status, GIST_STATUS.DELETE_FAILED);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /gist delete FAILED/i.test(e)));
});

test("a throwing deleteGist seam still yields a fully-emitted ledger (DELETE_FAILED, ok:false)", async () => {
  const { seams } = makeSeams({
    deleteGist: async () => { throw new Error("network down"); },
  });
  const res = await teardown({ provisionResult: PROVISION, gist: REPORT_WITH_GIST.hosting.gist, confirm: true }, seams);
  assert.equal(res.ledger.gist.status, GIST_STATUS.DELETE_FAILED);
  assert.match(res.ledger.gist.detail, /deleteGist seam threw: network down/);
  assert.equal(res.ok, false);
});

test("runCli: prunes the report-result gist via gh gist delete (confirmed), no live API", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-gist-"));
  const provisionPath = join(dir, "provision.json");
  const reportPath = join(dir, "report.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: undefined, boot: {} }));
  writeFileSync(reportPath, JSON.stringify(REPORT_WITH_GIST));

  const ghCalls = [];
  const run = async (cmd, args) => { ghCalls.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; };

  let out = "";
  const sink = { write: (s) => { out += s; return true; } };
  const argv = ["--repo-root", "/r", "--provision-result", provisionPath, "--report-result", reportPath, "--confirm", "--no-stop-app", "--silent"];
  await runCli(argv, { stdout: sink, stderr: sink, run });

  // The gist id from the report result is deleted via gh gist delete (mock, no live API).
  assert.deepEqual(ghCalls[0], ["gh", "gist", "delete", "abc123def456"]);
});

// AC end-to-end: a drive that creates rows emits a session-stamped manifest, and
// teardown drops EXACTLY those rows on confirm — no real DB (the drop seam is
// mocked to record the rows it was handed).
test("drive-emitted manifest drops exactly the drive-created rows on confirm (ledger reports dropped with the count)", async () => {
  const drive = await driveUiReview(
    {
      appUrl: "http://app",
      login: {},
      driveSession: "sess-42",
      flows: [{
        name: "create widget",
        steps: [
          { name: "open", action: "goto", path: "/widgets/new" },
          { name: "save", action: "click", selector: "button[type=submit]" },
          { name: "logo", action: "upload", selector: "#logo", value: "/f.png" },
        ],
      }],
    },
    {
      authenticate: async () => ({ ok: true, detail: "ok" }),
      runStep: async ({ step }) => ({ ok: true, screenshotPath: `/o/${step.name}.png` }),
      getCapturedEvents: () => ({ responses: [], requestFailures: [], pageErrors: [] }),
    },
  );
  // The drive emitted a manifest for exactly the two mutating steps.
  assert.equal(drive.rowManifest.length, 2);

  let droppedRows = null;
  const { seams } = makeSeams({
    dropRows: async ({ rows }) => { droppedRows = rows; return { ok: true, dropped: rows.length, detail: "dropped" }; },
  });
  const res = await teardown(
    { provisionResult: PROVISION, driveResult: drive, rowManifest: drive.rowManifest, confirm: true },
    seams,
  );

  // Teardown dropped EXACTLY the manifested rows the drive created.
  assert.deepEqual(droppedRows, drive.rowManifest);
  assert.equal(res.ledger.rows.status, ROW_STATUS.DROPPED);
  assert.equal(res.ledger.rows.dropped, 2, "ledger reports the count, not may-remain-untagged");
  assert.notEqual(res.ledger.rows.status, ROW_STATUS.MAY_REMAIN_UNTAGGED);
});

// The CLI drop seam is real: it deletes by drive-session via the project's
// rowTeardown.deleteCommand, in the worktree, with the session in the env — no
// live DB (the command runner is mocked).
test("runCli: confirmed manifest deletes by session via rowTeardown.deleteCommand (mocked runner, dropped count in the ledger)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-rowdrop-"));
  writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
    version: 1,
    uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz", rowTeardown: { deleteCommand: "bin/cleanup-rows" } } },
  }));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: dir, boot: {} }));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify([
    { session: "sess-xyz", flow: "create widget", step: "save", action: "click" },
    { session: "sess-xyz", flow: "create widget", step: "logo", action: "upload" },
  ]));

  const runCalls = [];
  const run = async (cmd, args, env) => { runCalls.push({ cmd, args, env }); return { code: 0, stdout: "", stderr: "" }; };

  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  const stderr = { write: () => true };
  const argv = ["--repo-root", dir, "--provision-result", provisionPath, "--row-manifest", manifestPath, "--confirm", "--no-stop-app"];
  await runCli(argv, { stdout, stderr, run });

  // The delete command ran in the worktree with the drive session in the env.
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].cmd, "sh");
  assert.match(runCalls[0].args[1], /bin\/cleanup-rows/);
  assert.match(runCalls[0].args[1], new RegExp(dir));
  assert.equal(runCalls[0].env.UI_REVIEW_DRIVE_SESSION, "sess-xyz");
  // The ledger reports the drop with its count.
  const result = JSON.parse(out);
  assert.equal(result.ledger.rows.status, ROW_STATUS.DROPPED);
  assert.equal(result.ledger.rows.dropped, 2);
});

// Fail closed: a confirmed manifest with no rowTeardown recipe drops nothing and
// is recorded as a drop failure — never a silent no-op or a wrong-scope delete.
test("runCli: confirmed manifest but no rowTeardown recipe fails closed (DROP_FAILED, ok:false), runner never invoked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-norecipe-"));
  writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
    version: 1,
    uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz" } },
  }));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: dir, boot: {} }));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify([{ session: "sess-xyz", step: "save", action: "click" }]));

  const runCalls = [];
  const run = async (...a) => { runCalls.push(a); return { code: 0, stdout: "", stderr: "" }; };
  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  const stderr = { write: () => true };
  const argv = ["--repo-root", dir, "--provision-result", provisionPath, "--row-manifest", manifestPath, "--confirm", "--no-stop-app"];
  await runCli(argv, { stdout, stderr, run });
  process.exitCode = 0; // runCli sets exitCode=1 on the (expected) fail-closed drop; don't leak it to the runner

  assert.equal(runCalls.length, 0, "no delete recipe => the runner is never invoked");
  const result = JSON.parse(out);
  assert.equal(result.ledger.rows.status, ROW_STATUS.DROP_FAILED);
  assert.match(result.ledger.rows.detail, /no uiReview\.run\.rowTeardown\.deleteCommand/i);
  assert.match(result.ledger.rows.detail, /uiReview\.run\.rowTeardown\.withWorktree/);
  assert.equal(result.ok, false);
});

test("rowsInWorktree + removed worktree => removed-with-worktree, dropRows never called, ok:true", async () => {
  const { seams, calls } = makeSeams();
  const res = await teardown(
    { provisionResult: PROVISION, rowManifest: [{ id: 1 }], rowsInWorktree: true, confirm: true },
    seams,
  );
  assert.equal(res.ledger.rows.status, ROW_STATUS.REMOVED_WITH_WORKTREE);
  assert.equal(res.ledger.rows.candidates, 1);
  assert.equal(calls.drop, 0);
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
});

for (const [worktreeStatus, provisionResult, overrides] of [
  ["remove-failed", PROVISION, { removeWorktree: async () => ({ removed: null, ok: true, detail: "skipped" }) }],
  ["missing-path", { ...PROVISION, worktreePath: undefined }, {}],
]) {
  test(`rowsInWorktree + worktree ${worktreeStatus} => retained-with-worktree with a warning, ok:false`, async () => {
    const { seams, calls } = makeSeams(overrides);
    const res = await teardown({ provisionResult, rowManifest: [{ id: 1 }], rowsInWorktree: true, confirm: true }, seams);
    assert.equal(res.ledger.rows.status, ROW_STATUS.RETAINED_WITH_WORKTREE);
    assert.ok(res.ledger.rows.detail.includes(worktreeStatus));
    assert.equal(
      res.ledger.rows.detail.includes("scripts/loop/cleanup-worktree.mjs --repo-root <checkout> --path <worktree>"),
      worktreeStatus === "remove-failed",
    );
    assert.ok(res.errors.some((e) => /dev-DB rows NOT verified removed/.test(e)));
    assert.equal(calls.drop, 0);
    assert.equal(res.ok, false);
  });
}

test("runCli: withWorktree config + refused worktree removal => retained-with-worktree, runner never invoked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-inworktree-"));
  writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
    version: 1,
    uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz", rowTeardown: { withWorktree: true } } },
  }));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: dir, boot: {} }));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify([{ session: "sess-xyz", step: "save", action: "click" }]));

  const runCalls = [];
  const run = async (...a) => { runCalls.push(a); return { code: 0, stdout: "", stderr: "" }; };
  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  const argv = ["--repo-root", dir, "--provision-result", provisionPath, "--row-manifest", manifestPath, "--confirm", "--no-stop-app"];
  await runCli(argv, { stdout, stderr: { write: () => true }, run });
  process.exitCode = 0;

  const result = JSON.parse(out);
  assert.equal(result.ledger.rows.status, ROW_STATUS.RETAINED_WITH_WORKTREE);
  assert.equal(runCalls.length, 0);
  assert.equal(result.ok, false);
});

test("config: rowTeardown takes exactly one of deleteCommand or withWorktree", async () => {
  const rowTeardownErrors = async (rowTeardown) => {
    const dir = mkdtempSync(join(tmpdir(), "teardown-config-"));
    writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
      version: 1,
      uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz", rowTeardown } },
    }));
    const { errors } = await loadDevLoopConfig({ repoRoot: dir });
    return errors.map((e) => e.message).join("\n");
  };
  assert.equal(await rowTeardownErrors({ deleteCommand: "bin/x" }), "");
  assert.equal(await rowTeardownErrors({ withWorktree: true }), "");
  assert.match(await rowTeardownErrors({ deleteCommand: "bin/x", withWorktree: true }), /uiReview\.run\.rowTeardown/);
  assert.match(await rowTeardownErrors({}), /uiReview\.run\.rowTeardown/);
});

// Fail closed: a configured recipe + a manifest with no single shared session
// (mixed sessions here) must refuse — the delete targets one session, so an
// ambiguous manifest never runs the command (guards a wrong-scope delete).
test("runCli: configured recipe but ambiguous manifest session fails closed (DROP_FAILED, runner never invoked)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-ambig-"));
  writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
    version: 1,
    uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz", rowTeardown: { deleteCommand: "bin/cleanup-rows" } } },
  }));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: dir, boot: {} }));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify([
    { session: "sess-a", step: "save", action: "click" },
    { session: "sess-b", step: "logo", action: "upload" }, // different session => ambiguous target
  ]));

  const runCalls = [];
  const run = async (...a) => { runCalls.push(a); return { code: 0, stdout: "", stderr: "" }; };
  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  const stderr = { write: () => true };
  const argv = ["--repo-root", dir, "--provision-result", provisionPath, "--row-manifest", manifestPath, "--confirm", "--no-stop-app"];
  await runCli(argv, { stdout, stderr, run });
  process.exitCode = 0; // fail-closed drop sets exitCode=1; don't leak it to the runner

  assert.equal(runCalls.length, 0, "ambiguous session => the runner is never invoked");
  const result = JSON.parse(out);
  assert.equal(result.ledger.rows.status, ROW_STATUS.DROP_FAILED);
  assert.equal(result.ledger.rows.dropped, 0);
  assert.match(result.ledger.rows.detail, /no single drive-session tag|ambiguous/i);
});

// A PARTIALLY-untagged manifest (some rows tagged, some untagged) must also refuse:
// deleting only the tagged subset would leave the untagged rows while reporting
// DROPPED. Any untagged row => refuse, runner never invoked.
test("runCli: partially-untagged manifest fails closed (DROP_FAILED, runner never invoked)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-partial-"));
  writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
    version: 1,
    uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz", rowTeardown: { deleteCommand: "bin/cleanup-rows" } } },
  }));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: dir, boot: {} }));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify([
    { session: "sess-a", step: "save", action: "click" },
    { session: "", step: "logo", action: "upload" }, // untagged row => can't be scoped
  ]));

  const runCalls = [];
  const run = async (...a) => { runCalls.push(a); return { code: 0, stdout: "", stderr: "" }; };
  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  const stderr = { write: () => true };
  const argv = ["--repo-root", dir, "--provision-result", provisionPath, "--row-manifest", manifestPath, "--confirm", "--no-stop-app"];
  await runCli(argv, { stdout, stderr, run });
  process.exitCode = 0;

  assert.equal(runCalls.length, 0, "a partially-untagged manifest => the runner is never invoked");
  const result = JSON.parse(out);
  assert.equal(result.ledger.rows.status, ROW_STATUS.DROP_FAILED);
  assert.equal(result.ledger.rows.dropped, 0);
  assert.match(result.ledger.rows.detail, /no single drive-session tag|ambiguous/i);
});

// A real non-zero exit from the delete command is a drop failure, not a silent
// success — guards the exit-code check in the real dropRows seam.
test("runCli: rowTeardown.deleteCommand non-zero exit => DROP_FAILED (ok:false), exit surfaced in the ledger detail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-exit1-"));
  writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
    version: 1,
    uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz", rowTeardown: { deleteCommand: "bin/cleanup-rows" } } },
  }));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: dir, boot: {} }));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify([{ session: "sess-xyz", step: "save", action: "click" }]));

  const run = async () => ({ code: 1, stdout: "", stderr: "connection refused" });
  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  const stderr = { write: () => true };
  const argv = ["--repo-root", dir, "--provision-result", provisionPath, "--row-manifest", manifestPath, "--confirm", "--no-stop-app"];
  await runCli(argv, { stdout, stderr, run });
  process.exitCode = 0; // fail-closed drop sets exitCode=1; don't leak it to the runner

  const result = JSON.parse(out);
  assert.equal(result.ledger.rows.status, ROW_STATUS.DROP_FAILED);
  assert.equal(result.ledger.rows.dropped, 0);
  assert.match(result.ledger.rows.detail, /rowTeardown\.deleteCommand exit 1/);
  assert.equal(result.ok, false);
});

// A present-but-malformed (non-string) worktreePath is a corrupted provision
// result — the destructive delete must NOT silently fall back to the primary
// checkout scope. Refuse (runner never invoked), distinct from an absent path.
test("runCli: malformed (non-string) provision worktreePath fails closed (DROP_FAILED, runner never invoked)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-badwt-"));
  writeFileSync(join(dir, ".devloops.json"), JSON.stringify({
    version: 1,
    uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz", rowTeardown: { deleteCommand: "bin/cleanup-rows" } } },
  }));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify({ ...PROVISION, worktreePath: { bad: true }, boot: {} }));
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify([{ session: "sess-xyz", step: "save", action: "click" }]));

  const runCalls = [];
  const run = async (...a) => { runCalls.push(a); return { code: 0, stdout: "", stderr: "" }; };
  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  const stderr = { write: () => true };
  const argv = ["--repo-root", dir, "--provision-result", provisionPath, "--row-manifest", manifestPath, "--confirm", "--no-stop-app"];
  await runCli(argv, { stdout, stderr, run });
  process.exitCode = 0;

  assert.equal(runCalls.length, 0, "a malformed worktreePath => the runner is never invoked");
  const result = JSON.parse(out);
  assert.equal(result.ledger.rows.status, ROW_STATUS.DROP_FAILED);
  assert.equal(result.ledger.rows.dropped, 0);
  assert.match(result.ledger.rows.detail, /malformed provision worktreePath|unverified scope/i);
});

test("parseUiReviewTeardownCliArgs: --out takes a value and rejects a missing one", () => {
  const base = ["--repo-root", "/r", "--provision-result", "/p.json"];
  assert.equal(parseUiReviewTeardownCliArgs([...base, "--out", "/o.json"]).out, "/o.json");
  assert.throws(() => parseUiReviewTeardownCliArgs([...base, "--out"]), /--out/);
});

test("runCli: --out writes the same JSON the stdout line carries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "teardown-out-"));
  const provisionPath = join(dir, "provision.json");
  writeFileSync(provisionPath, JSON.stringify(PROVISION));
  const outFile = join(dir, "nested", "teardown.json");
  let out = "";
  const stdout = { write: (s) => { out += s; return true; } };
  await runCli(["--repo-root", "/r", "--provision-result", provisionPath, "--no-stop-app", "--out", outFile], { stdout, stderr: { write: () => true } });
  process.exitCode = 0;

  assert.ok(out.length > 0);
  assert.equal(readFileSync(outFile, "utf8"), out);
});

test("parseUiReviewTeardownCliArgs: requires --repo-root and --provision-result", () => {
  assert.throws(() => parseUiReviewTeardownCliArgs(["--provision-result", "/p.json"]), /repo-root/);
  assert.throws(() => parseUiReviewTeardownCliArgs(["--repo-root", "/r"]), /provision-result/);
});

test("parseUiReviewTeardownCliArgs: --confirm is fail-safe (bare confirms, =false does not)", () => {
  const base = ["--repo-root", "/r", "--provision-result", "/p.json"];
  assert.equal(parseUiReviewTeardownCliArgs(base).confirm, false, "default is unconfirmed");
  assert.equal(parseUiReviewTeardownCliArgs([...base, "--confirm"]).confirm, true);
  assert.equal(parseUiReviewTeardownCliArgs([...base, "--confirm=false"]).confirm, false);
  assert.equal(parseUiReviewTeardownCliArgs([...base, "--no-stop-app"]).stopApp, false);
});
