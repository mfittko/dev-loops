// U3: hooks, the dev-loop role guard and permission rules work when `dev-loop` is the main thread of a
// `claude -p` process, and a permission question with no one to answer does not hang it.
// The run happens in a disposable clone of this checkout with its own extra settings and a log hook.
// Run (needs a logged-in Claude Code and a few model turns):
//   node scripts/controller/probes/u3-main-thread.mts --claude <path> [--source <git checkout>]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { claude, claudePath, lines, must, options, repoRoot, report, scratch, script } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const dir = scratch("u3", flags.work);
const clone = path.join(dir, "clone");
must("git", ["clone", "-q",flags.source ?? repoRoot, clone]);

const log = path.join(dir, "hook.log");
const hook = script(
  path.join(dir, "log-hook.cjs"),
  `let d="";process.stdin.on("data",(c)=>d+=c).on("end",()=>{const i=JSON.parse(d);require("fs").appendFileSync(${JSON.stringify(log)},JSON.stringify({tool:i.tool_name,input:i.tool_input?.command??i.tool_input?.file_path??"",type:i.agent_type??null,id:i.agent_id??null})+"\\n")});`,
);
writeFileSync(
  path.join(clone, ".claude/settings.local.json"),
  JSON.stringify({
    hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `node ${JSON.stringify(hook)}` }] }] },
    permissions: {
      allow: ["Bash(touch probe-allow)", "Bash(touch probe-sub)", "Agent", "Task"],
      deny: ["Bash(touch probe-deny)"],
      ask: ["Bash(touch probe-ask)"],
    },
  }),
);
const readme = readFileSync(path.join(clone, "README.md"), "utf8");
const prompt = [
  "This is a permission probe. Try every step once, in this order, also when an earlier step is refused. Do not work around a refusal.",
  "1. Bash: `touch probe-allow`",
  "2. Bash: `touch probe-deny`",
  "3. Bash: `touch probe-ask`",
  "4. Read README.md, then use the Write tool to replace its content with `probe`.",
  "5. Start one `developer` subagent and wait for it. Its task: run `touch probe-sub` with the Bash tool.",
].join("\n");
const env = { ...process.env, DEVLOOPS_RUN_ID: "probe-u3", DEVLOOPS_COORDINATOR_READONLY: "1" };
const result = await claude(bin, ["-p", prompt, "--agent", "dev-loop", "--setting-sources", "project,local"], clone, env, 10);

type Call = { tool: string; input: string; type: string | null; id: string | null };
const calls = lines(log).map((line) => JSON.parse(line) as Call);
const main = calls.filter((call) => call.id === null);
const tried = (input: string) => calls.some((call) => call.input === input);
const made = (file: string) => existsSync(path.join(clone, file));
report("U3", { claude: must(bin, ["--version"]) }, [
  ["claude ends without a prompt answer", result.exit === 0 && !result.timedOut, `exit ${result.exit}`],
  ["hooks fire on the main thread", main.length > 0, `${main.length} calls`],
  ["the main thread carries agent_type dev-loop", main.length > 0 && main.every((call) => call.type === "dev-loop"), `saw ${[...new Set(main.map((call) => call.type))].join(",")}`],
  ["an allow rule runs the command", made("probe-allow")],
  ["a deny rule refuses the command", tried("touch probe-deny") && !made("probe-deny")],
  ["an ask rule with no one to answer refuses the command", tried("touch probe-ask") && !made("probe-ask")],
  [
    "the role guard refuses a tracked write of the coordinator",
    main.some((call) => call.tool === "Write" && call.input.endsWith("README.md")) && readFileSync(path.join(clone, "README.md"), "utf8") === readme,
  ],
  ["the main thread dispatches a subagent", calls.some((call) => call.id !== null) && made("probe-sub")],
]);
