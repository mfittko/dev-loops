// DoD17 of issue 4627: a coordinator that `startCoordinatorRun` starts waits in a blocking call for a worker of
// more than 10 minutes, and the result of the worker is in its hand-back packet. The run happens in a disposable
// clone without a remote. Its coordinator template keeps the `run:controller` lines of this checkout and replaces
// the dev-loop procedure with the one worker, so nothing reads or writes GitHub. Claude Code ignores the allow
// rules of a folder that it does not trust, so a wrapper in the scratch folder starts it with `--allowedTools`
// for the worker command and the packet commands.
// Run in a terminal (needs a logged-in Claude Code; about 12 minutes):
//   node scripts/controller/probes/dod17-blocking-worker.mts --claude <path>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { shellQuote } from "../../lib/checkout-delegation-refusal.mts";
import { gitEnvNoDirOverrides } from "../../loop/_repo-root-resolver.mts";
import { claudePath, lines, must, options, repoRoot, report, scratch, script } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const work = scratch("dod17", flags.work);
const clone = path.join(work, "clone");
const env = gitEnvNoDirOverrides();
must("git", ["clone", "-q", "--no-local", flags.source ?? repoRoot, clone], { env });
must("git", ["-C", clone, "remote", "remove", "origin"], { env });

const seconds = 660;
const half = seconds / 2;
const template = readFileSync(path.join(clone, "agents/templates/coordinator.md"), "utf8");
const controllerLines = template.match(/<!-- section: run:controller -->\n[\s\S]*?<!-- \/section -->\n/)?.[0];
if (!controllerLines) throw new Error("the coordinator template has no run:controller section; commit it before this run");
writeFileSync(
  path.join(clone, "agents/templates/coordinator.md"),
  `## Probe procedure

This run is a probe. It has no dev-loop work: run no \`loop startup\`, write nothing to GitHub and change no tracked file. These steps are your whole task.
1. Start one \`general-purpose\` subagent in the foreground and wait for its result. Its task: run \`sh work.sh ${half}\` with the Bash tool with timeout 600000, and when it has ended, run the same command a second time. Its answer is the content of \`tmp/work.log\`.
2. Write \`tmp/packet.json\` with the Write tool: \`{"pr":1,"head":"<git rev-parse HEAD>","nextAction":"wait_for_ci","status":"probe_done","workerRunning":false,"workerResult":"<the answer of the subagent>"}\`.
3. Run \`dev-loops-run --repo-root ${clone} scripts/loop/validate-coordinator-handback.mjs --packet tmp/packet.json --execution <executionIdentity>\`.

<!-- section: entry:fresh -->
<!-- /section -->
<!-- section: harness:claude -->
<!-- /section -->
${controllerLines}`,
);
script(path.join(clone, "work.sh"), 'mkdir -p tmp\necho "start $(date +%s)" >> tmp/work.log\nsleep "$1"\necho "end $(date +%s)" >> tmp/work.log\n');
// One `--allowedTools=` token, merged with the one that the launch can hold (`buildExtraToolsLaunch`).
const wrapper = script(
  path.join(work, "claude-wrapper.sh"),
  `#!/bin/sh
allowed=${shellQuote("Bash(sh work.sh:*),Bash(git rev-parse:*),Bash(dev-loops-run:*),Write,Agent,Task")}
n=$#
while [ "$n" -gt 0 ]; do
  arg=$1
  shift
  case $arg in
    --allowedTools=*) allowed="$allowed,\${arg#--allowedTools=}" ;;
    *) set -- "$@" "$arg" ;;
  esac
  n=$((n - 1))
done
exec ${shellQuote(bin)} "$@" "--allowedTools=$allowed"
`,
);
// A dirty clone makes the subagent stop guard block the worker.
must("git", ["-C", clone, "add", "-f", "agents/templates/coordinator.md", "work.sh"], { env });
must("git", ["-C", clone, "-c", "user.name=probe", "-c", "user.email=probe@example.invalid", "commit", "-qm", "probe setup"], { env });

// The controller of the clone, so the work order, the pull and the check all come from the clone.
const load = (file: string) => import(path.join(clone, "scripts/controller", file));
const command = async (name: string) => ((await load(`../loop/${name}.mts`)) as { runCli: unknown }).runCli;
const { startController } = (await load("store.mts")) as typeof import("../store.mts");
const { startCoordinatorRun } = (await load("coordinator-run.mts")) as typeof import("../coordinator-run.mts");

const commands = {
  emitWorkOrder: await command("emit-coordinator-work-order"),
  checkHandback: await command("validate-coordinator-handback"),
} as import("../coordinator-run.mts").Commands;

const controller = startController(clone);
controller.store.confirmNoEarlierRuns();
const started = Date.now();
const run = await startCoordinatorRun(controller.store, { repo: "probe/probe", pr: 1 }, { worktree: clone, linkedIssue: null, claudeBin: wrapper, commands });
if (!run.ok) throw new Error(`${run.error}: ${run.message}`);
const limit = setTimeout(() => void run.stop(), 30 * 60_000);
// Before the handlers of `_probe.mts`, which exit.
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.prependOnceListener(signal, () => void run.stop());
const outcome = await run.done;
clearTimeout(limit);
controller.release();

const times = (word: string) => lines(path.join(clone, "tmp/work.log")).filter((line) => line.startsWith(word)).map((line) => Number(line.split(" ")[1]));
const worked = times("end").reduce((sum, end, index) => sum + end - (times("start")[index] ?? end), 0);
const packet = path.join(clone, "tmp/packet.json");
console.log(`date=${new Date(started).toISOString()} duration=${((Date.now() - started) / 60_000).toFixed(1)}min run=${run.runId} clone=${clone}`);
console.log(`outcome ${JSON.stringify(outcome)}`);
if (existsSync(packet)) console.log(`packet ${readFileSync(packet, "utf8").trim()}`);
report("DoD17", { claude: must(bin, ["--version"]) }, [
  ["the run ends with a valid hand-back packet", outcome.ok],
  ["the worker ran for more than 10 minutes", worked > 600, `${worked} s`],
  ["the result of the worker is in the packet", outcome.ok && /end \d+/.test(String((outcome.packet as { workerResult?: unknown }).workerResult))],
]);
