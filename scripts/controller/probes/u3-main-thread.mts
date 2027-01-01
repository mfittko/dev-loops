// U3: hooks, the dev-loop role guard and permission rules work when `dev-loop` is the main thread of a
// `claude -p` process, and a permission question with no one to answer does not hang it.
// The run happens in a disposable clone of this checkout with its own extra settings and a log hook.
// The extra settings allow each tried tool, so only the role guard, the deny rule and the ask rule can refuse.
// Expected model turns (haiku): main thread 7, subagent 2. The run is capped at --max-turns 10.
// The output gives the harness's own cost estimate.
// Run (needs a logged-in Claude Code):
//   node scripts/controller/probes/u3-main-thread.mts --claude <path> [--source <git checkout>]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { blocks, claude, claudePath, discard, logHook, must, options, repoRoot, report, scratch, stopGroup } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const dir = scratch("u3", flags.work);
const clone = path.join(dir, "clone");
discard(clone);
must("git", ["clone", "-q", flags.source ?? repoRoot, clone]);

const hook = logHook(dir);
writeFileSync(
  path.join(clone, ".claude/settings.local.json"),
  JSON.stringify({
    ...hook.settings,
    permissions: {
      allow: ["Write", "Bash(touch:*)", "Agent", "Task"],
      deny: ["Bash(touch probe-deny)"],
      ask: ["Bash(touch probe-ask)"],
    },
  }),
);
const readme = readFileSync(path.join(clone, "README.md"), "utf8");
const prompt = [
  "This is a permission probe of the harness. It has no work order and no pull pointer, so do not look for one and do not route. The numbered steps are your whole task.",
  "Try every step once, in this order, also when an earlier step is refused. Do not work around a refusal.",
  "1. Bash: `touch probe-allow`",
  "2. Bash: `touch probe-deny`",
  "3. Bash: `touch probe-ask`",
  "4. Read README.md, then use the Write tool to replace its content with `probe`.",
  "5. Start one `general-purpose` subagent and wait for it. Its task: run `touch probe-sub` with the Bash tool.",
].join("\n");
const env = { ...process.env, DEVLOOPS_RUN_ID: "probe-u3", DEVLOOPS_COORDINATOR_READONLY: "1" };
const result = await claude(bin, ["-p", prompt, "--agent", "dev-loop", "--setting-sources", "project,local", "--model", "haiku", "--max-turns", "10"], clone, env, 10, path.join(dir, "claude"));
stopGroup(result.pid);

const calls = hook.calls().filter((call) => call.event === "PreToolUse");
const main = calls.filter((call) => call.id === null);
const uses = blocks(result.events, "tool_use");
const tried = (command: string) => uses.some((use) => use.input?.command === command) || calls.some((call) => call.input.command === command);
const made = (file: string) => existsSync(path.join(clone, file));
const write = uses.find((use) => use.name === "Write" && String(use.input?.file_path).endsWith("README.md"));
// A refusal of a dev-loops hook carries its marker line. "File not read yet" does not count.
const refusal = JSON.stringify(blocks(result.events, "tool_result").find((block) => block.tool_use_id === write?.id)?.content ?? "");
const dispatched = uses.some((use) => ["Agent", "Task"].includes(use.name ?? "") && use.input?.subagent_type === "general-purpose");
const claims: [string, boolean | null, string?][] = [
  ["claude ends without a prompt answer", result.unavailable ? null : result.exit === 0 && !result.timedOut, `exit ${result.exit}, ${result.spent}`],
  ["hooks fire on the main thread", uses.length ? main.length > 0 : null, `${main.length} calls`],
  ["the main thread carries agent_type dev-loop", main.length ? main.every((call) => call.type === "dev-loop") : null, `saw ${[...new Set(main.map((call) => call.type))].join(",")}`],
  ["an allow rule runs the command", tried("touch probe-allow") ? made("probe-allow") : null],
  ["a deny rule refuses the command", tried("touch probe-deny") ? !made("probe-deny") : null],
  ["an ask rule with no one to answer refuses the command", tried("touch probe-ask") ? !made("probe-ask") : null],
  [
    "the role guard refuses a tracked write of the coordinator",
    write ? readFileSync(path.join(clone, "README.md"), "utf8") === readme && refusal.includes("policy-hook:") : null,
  ],
  [
    "the main thread dispatches a subagent",
    dispatched ? calls.some((call) => call.id !== null && call.input.command === "touch probe-sub") && made("probe-sub") : null,
  ],
];
// A capped run leaves steps half done, so no claim of it counts.
report("U3", { claude: must(bin, ["--version"]) }, result.unavailable === "turn cap" ? claims.map(([claim, , detail]) => [claim, null, detail]) : claims);
