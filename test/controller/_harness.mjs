// A checkout with a started controller and a stand-in of `claude -p`, for the run and loop cases.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import { startController } from "../../scripts/controller/store.mts";
import { startCoordinatorRun } from "../../scripts/controller/coordinator-run.mts";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mts";
import { runCli as emitWorkOrder } from "../../scripts/loop/emit-coordinator-work-order.mts";
import { runCli as checkHandback } from "../../scripts/loop/validate-coordinator-handback.mts";

const TOOLCHAIN = path.resolve(import.meta.dirname, "../..");
export const commands = { emitWorkOrder, checkHandback };

// The stand-in of `claude -p`: it pulls the real work order with both receipts, and FAKE_MODE chooses its end.
const HARNESS = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const prompt = process.argv[process.argv.indexOf("-p") + 1];
const execution = prompt.match(/pull-work-order\\.mjs (c\\d+-[0-9a-f]{8})/)[1];
const pull = (...args) => execFileSync("node", [${JSON.stringify(path.join(TOOLCHAIN, "scripts/github/pull-work-order.mts"))}, ...args, execution], { encoding: "utf8" });
pull();
const template = pull("--role", "coordinator");
fs.writeFileSync("seen.json", JSON.stringify({ args: process.argv.slice(2), runId: process.env.DEVLOOPS_RUN_ID, interrupted: process.env.DEVLOOPS_INTERRUPTED_RUN_START ?? null, template }));
const mode = process.env.FAKE_MODE;
const emit = (event) => console.log(JSON.stringify(event));
// A mode with "late_" ends only when the case writes \`release\`.
while (mode.startsWith("late_") && !fs.existsSync("release")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
// The ends for a missing login, a used-up quota and a server throttle, with the fields of the Claude Code documentation.
const ended = mode.replace("late_", "");
if (mode === "sleep") setInterval(() => {}, 1000);
else if (["login", "login_text", "quota", "quota_no_reset", "quota_overage_rejected", "overage_allowed", "overage_warning", "throttle"].includes(ended)) {
  const login = ended.startsWith("login");
  const overageStatus = { quota_overage_rejected: "rejected", overage_allowed: "allowed", overage_warning: "allowed_warning" }[ended];
  if (overageStatus || ended.startsWith("quota")) emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", overageStatus, ...(ended !== "quota_no_reset" && { resetsAt: 1798819200 }) } });
  // A later event of another status follows the rejection.
  if (ended === "quota") emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } });
  if (ended !== "login_text")emit({ type: "assistant", parent_tool_use_id: null, error: login ? "authentication_failed" : "rate_limit" });
  emit({ type: "result", is_error: true, result: login ? "Not logged in · Please run /login" : "You've hit your 5-hour limit · resets 12:20pm (Europe/Berlin)" });
} else {
  const packet = { pr: 7, head: "a".repeat(40), nextAction: process.env.FAKE_NEXT ?? "wait_for_ci", status: "blocked", workerRunning: mode === "worker" };
  if (mode === "no_pr") { delete packet.pr; delete packet.head; }
  if (mode.endsWith("question")) packet.openQuestions = [{ question: "Which store?", scope: "mechanism_choice" }];
  fs.writeFileSync("packet.json", JSON.stringify(packet));
  if (mode === "untrusted") console.error("Ignoring 8 permissions.allow entries from .claude/settings.json: this workspace has not been trusted.");
  const line = mode === "wrapped" ? "**handback-packet:** \`packet.json\`" : "handback-packet: packet.json";
  console.log(JSON.stringify({ type: "result", is_error: mode === "error", result: mode === "silent" || mode === "untrusted" ? "done" : "done\\n" + line }));
}
`;

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
/** Runs `cleanup` after the current case, in reverse order. */
export const onCleanup = (cleanup) => cleanups.push(cleanup);

export function checkout() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "coordinator-run-")));
  onCleanup(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", env: gitEnvNoDirOverrides() }).trim();
  git("init", "-q");
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bin/harness.cjs"), HARNESS, { mode: 0o755 });
  writeFileSync(path.join(root, ".gitignore"), ".pi/\ntmp/\nseen.json\npacket.json\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  const controller = startController(root);
  onCleanup(() => controller.release());
  controller.store.confirmNoEarlierRuns();
  const { store } = controller;
  const claudeBin = path.join(root, "bin/harness.cjs");
  const start = async (target, mode = "ok", options = {}, env = {}) => {
    const run = await startCoordinatorRun(store, target, { commands, worktree: root, linkedIssue: null, claudeBin, env: { ...process.env, ...env, FAKE_MODE: mode }, ...options });
    if (run.ok) onCleanup(() => run.stop());
    return run;
  };
  const seen = () => JSON.parse(readFileSync(path.join(root, "seen.json"), "utf8"));
  return { root, git, controller, store, claudeBin, start, seen };
}
