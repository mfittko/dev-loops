// The findings log reads a `judge-pass --ledger-out` of the earlier commit and writes the same ledger as that commit did.
//
// test/fixtures/judged-round-6222ee758/ was written at commit f4dcca687, whose production code equals 6222ee758.
// A driver called the exported, unchanged functions judgePassCli and writeGateFindingsLog in process (no shell CLI),
// with hand-written inputs and a stubbed gh. ledger-out.json and its .seal are what judgePassCli wrote,
// findings-log.json is what writeGateFindingsLog wrote from that ledger, and judge-verdict.json is the hand-written
// verdict both read. No byte of the four files was changed after the run. The judge plan below is hand-written and
// holds only the fields the log reads, because the emitted plan holds machine paths.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";

const FIXTURES = path.join(import.meta.dirname, "../fixtures/judged-round-6222ee758");
const HEAD = "0123456789abcdef".padEnd(40, "0");
const GATE = "pre_approval_gate";
const EXECUTION = "j1798760524459-6932fbfc";
const optional = (...names) => names.map((name) => `      - { name: ${name}, enabled: false }\n`).join("");
// No mandatory angle, so a fan-out ledger needs no provenance here.
const FANOUT = `version: 1\ngates:\n  preApproval:\n    angles:\n${optional("pr-checklist", "holistic")}`;
const json = async (file) => JSON.parse(await readFile(file, "utf8"));

test("a judge-pass ledger of the earlier commit gives the findings log of that commit", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "judged-round-earlier-"));
  try {
    await writeFile(path.join(dir, ".devloops"), FANOUT);
    for (const name of ["ledger-out.json", "ledger-out.json.seal"]) await cp(path.join(FIXTURES, name), path.join(dir, name));
    const judgeDir = path.join(dir, "tmp", "gate-judge", "o-r", "pr-7", `${GATE}-${HEAD}`);
    const judgeVerdict = path.join(judgeDir, EXECUTION, "judge-verdict.json");
    await mkdir(path.dirname(judgeVerdict), { recursive: true });
    await cp(path.join(FIXTURES, "judge-verdict.json"), judgeVerdict);
    await writeFile(path.join(judgeDir, "judge-emit-plan.json"), JSON.stringify({
      roundId: EXECUTION,
      workOrder: { target: { repo: "o/r", pr: 7 }, headSha: HEAD, roundIdentity: { gate: GATE, headSha: HEAD }, requiredReads: [] },
    }));
    const { log } = await writeGateFindingsLog(
      {
        repo: "o/r", pr: 7, gate: GATE, headSha: HEAD, verdict: "findings_present", judgeVerdict, executionMode: "fanout_fanin",
        findingsFile: path.join(dir, "ledger-out.json"), tmpRoot: path.join(dir, "log"),
      },
      { repoRoot: dir },
    );
    // `loggedAt` is the write time, and `prBodySha256` comes from a gate context that this case does not seed.
    const { loggedAt: _then, prBodySha256: _digest, ...earlier } = await json(path.join(FIXTURES, "findings-log.json"));
    const { loggedAt: _now, ...written } = log;
    assert.deepEqual(written, earlier);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
