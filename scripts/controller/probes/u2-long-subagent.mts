// U2: a `claude -p` coordinator stays alive during subagent work of more than 10 minutes, for a
// blocking subagent and for a background subagent that is still running when the main turn ends.
// The work logs its start and end. A hook log proves that a subagent ran it and when the main turn ended.
// The documented limit and its setting: https://code.claude.com/docs/en/headless (set the variable
// in the environment to probe it).
// Expected model turns (haiku): blocking, main thread 2 and subagent 3; background, main thread 3 and
// subagent 3. Each run is capped at --max-turns 4. The output gives the harness's own cost estimate.
// Run (needs a logged-in Claude Code; about 25 minutes):
//   node scripts/controller/probes/u2-long-subagent.mts --claude <path> [--minutes 11]
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { claude, claudePath, lines, logHook, must, options, report, scratch, script, stopGroup } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const minutes = Number(flags.minutes ?? 11);
if (!Number.isInteger(minutes) || minutes < 11 || minutes > 19) {
  throw new Error("--minutes is a whole number from 11 to 19: above the 10 minute limit, and each half fits in one Bash call");
}
// Two halves, because one Bash call ends after 10 minutes at most.
const half = Math.ceil((minutes * 60) / 2);
const root = scratch("u2", flags.work);

const claims: [string, boolean | null, string?][] = [];
for (const mode of ["blocking", "background"]) {
  const dir = path.join(root, mode);
  mkdirSync(dir);
  const hook = logHook(dir);
  const settings = path.join(dir, "settings.json");
  writeFileSync(settings, JSON.stringify(hook.settings));
  script(path.join(dir, "work.sh"), 'echo "start $(date +%s)" >> "$1.log"\nsleep "$2"\necho "end $(date +%s)" >> "$1.log"\n');
  const task = `Run \`sh work.sh ${mode} ${half}\` with the Bash tool with timeout 600000. When it has ended, run the same command a second time.`;
  const how =
    mode === "blocking"
      ? "Start one `general-purpose` subagent in the foreground and wait for its result."
      : "Start one `general-purpose` subagent in the background (run_in_background true). End your turn at once and do not wait for it.";
  const started = Date.now();
  const args = ["-p", `${how} The task of the subagent: ${task}`, "--settings", settings, "--allowedTools=Bash(sh work.sh:*),Agent,Task", "--model", "haiku", "--max-turns", "4"];
  const result = await claude(bin, args, dir, process.env, minutes + 10, path.join(dir, "claude"));
  const calls = hook.calls();
  stopGroup(result.pid);

  const times = (word: string) => lines(path.join(dir, `${mode}.log`)).filter((line) => line.startsWith(word)).map((line) => Number(line.split(" ")[1]));
  const starts = times("start");
  const ends = times("end");
  const seconds = ends.reduce((sum, end, index) => sum + end - (starts[index] ?? end), 0);
  const bySubagent = calls.some((call) => call.id !== null && call.input.command === `sh work.sh ${mode} ${half}`);
  const dispatched = calls.some((call) => ["Agent", "Task"].includes(call.tool) && (call.input.run_in_background === true) === (mode === "background"));
  const mainEnded = calls.some((call) => call.event === "Stop" && call.id === null && call.at < (ends.at(-1) ?? Infinity));
  const attempted = !result.unavailable && bySubagent && dispatched && (mode === "blocking" || mainEnded);
  const took = `exit ${result.exit} after ${((Date.now() - started) / 60_000).toFixed(1)} min, ${seconds}/${minutes * 60} s of work, by a subagent: ${bySubagent ? "yes" : "no"}${mode === "background" ? `, main turn ended first: ${mainEnded ? "yes" : "no"}` : ""}, ${result.spent}`;
  claims.push([
    `the ${mode} subagent finishes before claude exits`,
    attempted ? result.exit === 0 && !result.timedOut && ends.length >= 2 && seconds >= minutes * 60 : null,
    took,
  ]);
}
report("U2", { claude: must(bin, ["--version"]), subagentMinutes: String(minutes) }, claims);
