// U2: a `claude -p` coordinator stays alive during subagent work of more than 10 minutes, for a
// blocking subagent and for a background subagent that is still running when the last turn ends.
// The documented limit and its setting: https://code.claude.com/docs/en/headless (set the variable
// in the environment to probe it).
// Run (needs a logged-in Claude Code; about 25 minutes):
//   node scripts/controller/probes/u2-long-subagent.mts --claude <path> [--minutes 11]
import path from "node:path";
import { claude, claudePath, lines, must, options, report, scratch, script } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const minutes = Number(flags.minutes ?? 11);
const dir = scratch("u2", flags.work);
script(path.join(dir, "work.sh"), 'sleep "$2"\necho done >> "$1.log"\n');
// Two halves, because one Bash call ends after 10 minutes at most.
const half = Math.ceil((minutes * 60) / 2);

const claims: [string, boolean, string?][] = [];
for (const mode of ["blocking", "background"]) {
  const task = `Run \`sh work.sh ${mode} ${half}\` with the Bash tool with timeout 600000. When it has ended, run the same command a second time.`;
  const how =
    mode === "blocking"
      ? "Start one subagent in the foreground and wait for its result."
      : "Start one subagent in the background (run_in_background true). End your turn at once and do not wait for it.";
  const started = Date.now();
  const result = await claude(bin, ["-p", `${how} The task of the subagent: ${task}`, "--allowedTools=Bash(sh work.sh:*),Agent,Task"], dir, process.env, minutes + 10);
  const done = lines(path.join(dir, `${mode}.log`)).length;
  const took = `exit ${result.exit} after ${((Date.now() - started) / 60_000).toFixed(1)} min, ${done}/2 halves done`;
  claims.push([`the ${mode} subagent finishes before claude exits`, result.exit === 0 && done === 2, took]);
}
report("U2", { claude: must(bin, ["--version"]), subagentMinutes: String(minutes) }, claims);
