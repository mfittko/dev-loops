// U1: the shell commands of a `claude -p` main thread and of its subagent stay in the process group of
// that process, so an empty group proves the end of the run. Each shell leaves a child that still runs
// when claude exits. A hook log proves which shell a subagent ran.
// Run (needs a logged-in Claude Code, `ps` and a few model turns):
//   node scripts/controller/probes/u1-process-group.mts --claude <path>
import { writeFileSync } from "node:fs";
import path from "node:path";
import { claude, claudePath, lines, logHook, must, options, report, scratch, script, stopGroup } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const dir = scratch("u1", flags.work);
const hook = logHook(dir);
const settings = path.join(dir, "settings.json");
writeFileSync(settings, JSON.stringify(hook.settings));
// Each shell records its group, the group of its child and the pid of its child.
script(
  path.join(dir, "mark.sh"),
  'sleep 120 </dev/null >/dev/null 2>&1 &\necho "$(ps -o pgid= -p $$ | tr -d " ") $(ps -o pgid= -p $! | tr -d " ") $!" > "$1.pgid"\n',
);

const prompt = [
  "Do these three steps. Run each command exactly as written.",
  "1. Run `sh mark.sh main` with the Bash tool.",
  "2. Run `sh mark.sh background` with the Bash tool with run_in_background set to true.",
  "3. Start one `general-purpose` subagent and wait for it. Its task: run `sh mark.sh subagent` with the Bash tool.",
].join("\n");
const result = await claude(bin, ["-p", prompt, "--settings", settings, "--allowedTools=Bash(sh mark.sh:*),Agent,Task"], dir, process.env, 10, path.join(dir, "claude"));

/** The live processes by pid with their group. A zombie has ended. */
const processes = () =>
  new Map(
    must("ps", ["-A", "-o", "pid=,pgid=,stat="])
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      // Never pid 0: a signal to it goes to the group of this probe.
      .filter(([pid, , stat]) => Number(pid) > 0 && !stat?.startsWith("Z"))
      .map(([pid, pgid]) => [Number(pid), Number(pgid)]),
  );

const calls = hook.calls();
const marks = ["main", "background", "subagent"].map((name) => {
  const [shell, group, child] = (lines(path.join(dir, `${name}.pgid`))[0] ?? "").split(" ").map(Number);
  const proven = calls.some(
    (call) =>
      call.input.command === `sh mark.sh ${name}` &&
      (call.id !== null) === (name === "subagent") &&
      (name !== "background" || call.input.run_in_background === true),
  );
  return { name, shell, group, child: child ?? 0, ran: proven && (shell ?? 0) > 0 };
});
// The system can reuse the pid of an ended child, so the recorded group must match too.
const alive = (live: Map<number, number>, { child, group }: (typeof marks)[number]) => child > 0 && live.get(child) === group;
const atExit = processes();
const running = marks.filter((mark) => alive(atExit, mark));
stopGroup(result.pid);
await new Promise((resolve) => setTimeout(resolve, 500));
const after = processes();
const left = [...after].filter(([, group]) => group === result.pid).length + marks.filter((mark) => alive(after, mark)).length;
// A child that left the group survives the group stop.
for (const mark of marks) if (alive(after, mark)) process.kill(mark.child, "SIGKILL");

report("U1", { claude: must(bin, ["--version"]) }, [
  ["claude exits 0 in time", result.unavailable ? null : result.exit === 0 && !result.timedOut, `exit ${result.exit}`],
  ...marks.map(({ name, shell, group, ran }): [string, boolean | null, string] => [
    `the ${name} shell and its child are in the group of claude`,
    ran ? shell === result.pid && group === result.pid : null,
    ran ? `shell ${shell}, child ${group}, leader ${result.pid}` : "not attempted",
  ]),
  [
    "each child that still runs when claude exits is in its group",
    running.length ? running.every(({ child }) => atExit.get(child) === result.pid) : null,
    `${running.length} running`,
  ],
  ["no member of the group and no child lives after the group is stopped", running.length ? left === 0 : null, `${left} left`],
]);
