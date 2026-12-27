// Files that an open round wrote before the reader got its own module are read as before. The fixture holds the context, the
// pr-body read, the emit plan, the reviewer artifacts and the findings ledger of one draft round at commit 16b7b5ade.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { waitForUnits } from "../../scripts/loop/wait-for-gate-units.mjs";
import { prBodySha256, readCompletedAnglesForHead, readGateContext, readReleasedBodyDigest, readReviewedBodySha256 } from "../../scripts/github/_gate-context-reader.mts";
import { readClosedPriorRoundLogs } from "../../scripts/github/write-gate-context.mjs";

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, "../fixtures/gate-round-base-16b7b5ade.json"), "utf8"));

test("a context, a ledger and a plan of the earlier commit are read as before", async () => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "gate-reader-"));
  try {
    for (const [name, text] of Object.entries(fixture.files)) {
      const file = path.join(repoRoot, "tmp", name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    const { repo, pr, gate, headSha } = fixture;
    const id = { repo, pr, gate, headSha, tmpRoot: "tmp" };
    const round = `tmp/gate-context/o-r/pr-7/${gate}-${headSha}`;

    const context = await readGateContext(id, { repoRoot });
    assert.equal(context.resolvedAngles.length, 12);
    const digest = context.requiredReads.find((read) => read.kind === "pr-body").sha256;
    assert.equal(await readReviewedBodySha256(id, headSha, repoRoot), digest);
    assert.equal(prBodySha256(readFileSync(path.join(repoRoot, `${round}.pr-body-${digest.slice(0, 12)}.md`), "utf8")), digest);
    assert.equal((await readReleasedBodyDigest({ repo, pr, gate, tmpRoot: "tmp" }, headSha, digest, repoRoot)).length, 1);
    assert.deepEqual((await readCompletedAnglesForHead(id, { repoRoot })).sort(), [...context.resolvedAngles].sort());

    const logs = await readClosedPriorRoundLogs({ ...id, tmpRoot: path.join(repoRoot, "tmp") }, { repoRoot, includeLiveCurrentHead: true });
    assert.deepEqual(logs.map((log) => [log.verdict, log.headSha, log.findings.map((finding) => finding.judgeDisposition)]), [["findings_present", headSha, ["act"]]]);

    // No pull receipt is recorded, so every unit of the plan is still open.
    const joined = await waitForUnits({ emitPlan: path.join(repoRoot, `${round}.emit-plan.json`), tmpRoot: path.join(repoRoot, "tmp"), receiptTmpRoot: path.join(repoRoot, "tmp"), timeoutMs: 0 });
    const planned = JSON.parse(fixture.files[`gate-context/o-r/pr-7/${gate}-${headSha}.emit-plan.json`]).units;
    assert.deepEqual(joined.missing.map((unit) => unit.scope), planned.map((unit) => unit.scope));
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
