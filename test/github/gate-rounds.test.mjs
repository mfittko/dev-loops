import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { buildLogPath, repoSlugFor } from "../../scripts/github/_gate-artifact-paths.mts";
import { listPriorFindingsLogHeads, readClosedPriorRoundLogs } from "../../scripts/github/_gate-rounds.mts";

const id = { repo: "o/r", pr: 7, gate: "draft_gate", headSha: "a".repeat(40) };
const prior = "b".repeat(40);
const ledger = { repo: id.repo, pr: id.pr, gate: id.gate, headSha: prior, verdict: "clean", findings: [], loggedAt: "2026-01-01T00:00:00.000Z" };

// The two readers of earlier heads answer different questions: "was a round attempted" and "which rounds closed".
const rows = [
  { name: "complete ledger", log: ledger, attempted: true, closed: true },
  { name: "no repo", log: { ...ledger, repo: undefined }, attempted: true, closed: false },
  { name: "no pr", log: { ...ledger, pr: undefined }, attempted: true, closed: false },
  { name: "no gate", log: { ...ledger, gate: undefined }, attempted: true, closed: false },
  { name: "no headSha", log: { ...ledger, headSha: undefined }, attempted: false, closed: false },
  { name: "quarantined", log: ledger, quarantined: true, attempted: false, closed: true },
  { name: "unfinished", log: { ...ledger, roundIdentity: { completed: false } }, attempted: true, closed: false },
  { name: "blocked", log: { ...ledger, verdict: "blocked" }, attempted: true, closed: false },
];

test("the two readers of earlier heads keep their different answers", async () => {
  for (const row of rows) {
    const repoRoot = mkdtempSync(path.join(os.tmpdir(), "gate-rounds-"));
    try {
      const tmpRoot = path.join(repoRoot, "tmp");
      const file = buildLogPath({ ...id, headSha: prior, tmpRoot });
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(row.log));
      if (row.quarantined) {
        const dir = path.join(tmpRoot, "quarantined-gate-findings", repoSlugFor(id.repo), `pr-${id.pr}`, `${id.gate}-x`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "quarantine.json"), JSON.stringify({ quarantinedAt: "2026-01-02T00:00:00.000Z" }));
      }
      const input = { ...id, tmpRoot };
      assert.equal((await listPriorFindingsLogHeads(input)).has(prior), row.attempted, `${row.name}: listPriorFindingsLogHeads`);
      assert.equal((await readClosedPriorRoundLogs(input, { repoRoot })).length === 1, row.closed, `${row.name}: readClosedPriorRoundLogs`);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }
});
