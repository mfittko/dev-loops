#!/usr/bin/env node
import process from "node:process";
import { isDirectCliRun } from "../_core-helpers.mts";
import { loadSettingsForReport } from "@dev-loops/core/config";
import { resolveGateConfig } from "@dev-loops/core/config";
import { resolveReviewerRole } from "@dev-loops/core/config/role-routing";
import { resolveGateAngles } from "@dev-loops/core/loop/gate-dispatch-policy";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { GATES, LIFECYCLE_GATES } from "@dev-loops/core/loop/gates";
async function run({ stdout = process.stdout, repoRoot = process.cwd() } = {}) {
  // Report read: it prints gate settings and writes nothing.
  const { config } = await loadSettingsForReport({ repoRoot: resolveRepoRoot(repoRoot) });
  // `pre_approval_gate` prints as "pre-approval gate".
  const gates = LIFECYCLE_GATES.map((name) => ({ label: `${name.replace(/_gate$/u, "").replaceAll("_", "-")} gate`, gate: GATES[name].settingsKey }));
  for (const { label, gate } of gates) {
    const gateConfig = resolveGateConfig(config, gate);
    const angles = resolveGateAngles(config, gate);
    const ciLabel = gate === "draft"
      ? String(gateConfig.requireCi)
      : "true (always enforced)";
    stdout.write(`${label}:\n`);
    stdout.write(`  requireCi: ${ciLabel}\n`);
    if (!angles || angles.length === 0) {
      stdout.write("  (no angles configured)\n\n");
      continue;
    }
    const maxLen = Math.max(...angles.map(a => a.length));
    for (const angle of angles) {
      const { prompt } = resolveReviewerRole(config, angle);
      const displayPrompt = prompt ?? "(no prompt — add one to this angle's gates.<gate>.angles entry)";
      const pad = " ".repeat(maxLen + 5);
      stdout.write(`  ${angle.padEnd(maxLen + 2)} ${displayPrompt.replaceAll("\n", `\n${pad}`)}\n`);
    }
    stdout.write("\n");
  }
}
const isDirectRun = isDirectCliRun(import.meta.url);
const USAGE = "Usage: print-gates.mjs (no flags; prints the configured gates and their angles for the current directory)";
if (isDirectRun && process.argv.includes("--help")) {
  process.stdout.write(`${USAGE}\n`);
} else if (isDirectRun) {
  run().catch(err => {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  });
}
export { run };
