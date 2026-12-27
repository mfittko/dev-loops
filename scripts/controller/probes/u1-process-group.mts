// U1: the shell commands of a `claude -p` main thread and of its subagent stay in the process group of
// that process, so an empty group proves the end of the run.
// Run (needs a logged-in Claude Code, `ps` and a few model turns):
//   node scripts/controller/probes/u1-process-group.mts --claude <path>
import path from "node:path";
import { claude, claudePath, lines, must, options, report, scratch, script } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const dir = scratch("u1", flags.work);
// Each shell records its process group and pid, then lives long enough to be a real child.
script(path.join(dir, "mark.sh"), 'echo "$(ps -o pgid= -p $$ | tr -d " ") $$" > "$1.pgid"\nsleep 20\n');

const prompt = [
  "Do these three steps. Run each command exactly as written.",
  "1. Run `sh mark.sh main` with the Bash tool.",
  "2. Run `sh mark.sh background` with the Bash tool with run_in_background set to true.",
  "3. Start one subagent and wait for it. Its task: run `sh mark.sh subagent` with the Bash tool.",
].join("\n");
const result = await claude(bin, ["-p", prompt, "--allowedTools=Bash(sh mark.sh:*),Agent,Task"], dir, process.env, 10);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const marks = ["main", "background", "subagent"].map((name) => {
  const [pgid, pid] = (lines(path.join(dir, `${name}.pgid`))[0] ?? "").split(" ").map(Number);
  return { name, pgid, pid };
});
const groupEmpty = !alive(-result.pid);
report("U1", { claude: must(bin, ["--version"]) }, [
  ["claude exits 0 in time", result.exit === 0 && !result.timedOut, `exit ${result.exit}`],
  ...marks.map(({ name, pgid }): [string, boolean, string] => [
    `the ${name} shell is in the group of claude`,
    pgid === result.pid,
    pgid ? `group ${pgid}, leader ${result.pid}` : "the shell did not run",
  ]),
  ["the group is empty after the exit", groupEmpty],
  ["no recorded shell lives after the exit", marks.every(({ pid }) => pid !== undefined && pid > 0 && !alive(pid))],
]);
