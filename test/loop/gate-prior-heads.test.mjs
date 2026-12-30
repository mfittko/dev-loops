import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";

import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { runCli } from "../../scripts/loop/gate-prior-heads.mts";
import { runForCode } from "../_helpers.mjs";

const main = (argv, io) => runForCode(runCli, argv, io);

const dirs = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const sha = (c) => c.repeat(40);
const ledgerDir = (root) => path.join(root, "gate-findings", "o-r", "pr-7");

async function writeLog(root, c, loggedAt, verdict = "findings_present") {
  mkdirSync(ledgerDir(root), { recursive: true });
  const file = path.join(ledgerDir(root), `draft_gate-${sha(c)}.json`);
  await writeSealed(file, JSON.stringify({ repo: "o/r", pr: 7, gate: "draft_gate", headSha: sha(c), verdict, loggedAt }));
  return file;
}

async function run(root, head) {
  let out = ""; let err = "";
  const args = ["--repo", "o/r", "--pr", "7", "--gate", "draft_gate", ...(head ? ["--head-sha", head] : []), "--tmp-root", root];
  const code = await main(args, { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  return { code, out, err };
}

const root = () => { const d = mkdtempSync(path.join(os.tmpdir(), "issue-3681-")); dirs.push(d); return d; };

test("priorHeads holds the closed-round heads in loggedAt order, not name order", async () => {
  const r = root();
  await writeLog(r, "b", "2026-01-01T00:00:00Z");
  await writeLog(r, "a", "2026-01-02T00:00:00Z", "clean");
  const { code, out } = await run(r, sha("d"));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), { ok: true, priorHeads: [sha("b"), sha("a")] });
});

test("a blocked ledger and the current head are never in priorHeads", async () => {
  const r = root();
  await writeLog(r, "a", "2026-01-01T00:00:00Z");
  await writeLog(r, "b", "2026-01-02T00:00:00Z");
  await writeLog(r, "c", "2026-01-03T00:00:00Z", "blocked");
  await writeLog(r, "d", "2026-01-04T00:00:00Z");
  assert.deepEqual(JSON.parse((await run(r, sha("d"))).out).priorHeads, [sha("a"), sha("b")]);
});

test("the gate's first round prints an empty list", async () => {
  assert.deepEqual(JSON.parse((await run(root(), sha("d"))).out), { ok: true, priorHeads: [] });
});

test("a missing --head-sha prints the usage and exits 1", async () => {
  const { code, err } = await run(root(), undefined);
  assert.equal(code, 1);
  assert.match(err, /Usage: dev-loops gate prior-heads/);
});

test("a malformed --head-sha prints the usage and exits 1", async () => {
  const { code, err } = await run(root(), "not-a-sha");
  assert.equal(code, 1);
  assert.match(err, /Usage: dev-loops gate prior-heads/);
});

test("a --repo with a dot segment or backslash prints the usage and exits 1", async () => {
  for (const repo of ["../x", "./x", "o/..", "o\\r/n", "o/n\\r"]) {
    let err = "";
    const code = await main(["--repo", repo, "--pr", "7", "--gate", "draft_gate", "--head-sha", sha("d"), "--tmp-root", root()], { stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code, 1, repo);
    assert.match(err, /Usage: dev-loops gate prior-heads/);
  }
});

test("a malformed --gate prints the usage and exits 1", async () => {
  let err = "";
  const code = await main(["--repo", "o/r", "--pr", "7", "--gate", "bogus", "--head-sha", sha("d"), "--tmp-root", root()], { stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
  assert.equal(code, 1);
  assert.match(err, /Usage: dev-loops gate prior-heads/);
});

test("a head re-logged after a later head moves to the end", async () => {
  const r = root();
  // The first a round is a retained round-1 ledger, so the reader returns a, b, a.
  const retained = path.join(ledgerDir(r), `draft_gate-${sha("a")}.round-1.json`);
  mkdirSync(ledgerDir(r), { recursive: true });
  await writeSealed(retained, JSON.stringify({ repo: "o/r", pr: 7, gate: "draft_gate", headSha: sha("a"), verdict: "findings_present", loggedAt: "2026-01-01T00:00:00Z" }));
  await writeLog(r, "b", "2026-01-02T00:00:00Z");
  await writeLog(r, "a", "2026-01-03T00:00:00Z");
  assert.deepEqual(JSON.parse((await run(r, sha("d"))).out).priorHeads, [sha("b"), sha("a")]);
});

test("a tampered sealed ledger refuses with the out-of-band recovery", async () => {
  const r = root();
  const file = await writeLog(r, "a", "2026-01-01T00:00:00Z");
  writeFileSync(file, JSON.stringify({ tampered: true }));
  const { code, err } = await run(r, sha("d"));
  assert.equal(code, 1);
  const refusal = JSON.parse(err);
  assert.equal(refusal.ok, false);
  assert.equal(refusal.recovery, "stop: hand back to the operator (gate_artifact_out_of_band_write)");
});
