// U4: an existing subscription login works for a `claude -p` run without an API key, and CI works with
// its own login. It prints no model output and no account data.
// Run on macOS and on Linux, after `claude` has a subscription login:
//   node scripts/controller/probes/u4-login.mts --claude <path>
// Run for CI, with a token of `claude setup-token` in CLAUDE_CODE_OAUTH_TOKEN and an empty config folder:
//   node scripts/controller/probes/u4-login.mts --claude <path> --ci
import path from "node:path";
import { claude, claudePath, discard, must, options, report, scratch, stopGroup } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const dir = scratch("u4", flags.work);
const env = { ...process.env };
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete env[name];
if (flags.ci) {
  if (!env.CLAUDE_CODE_OAUTH_TOKEN) throw new Error("--ci needs CLAUDE_CODE_OAUTH_TOKEN");
  env.CLAUDE_CONFIG_DIR = path.join(dir, "config");
  discard(env.CLAUDE_CONFIG_DIR);
} else delete env.CLAUDE_CODE_OAUTH_TOKEN;

const result = await claude(bin, ["-p", "Answer with the word ok."], dir, env, 5, path.join(dir, "claude"));
stopGroup(result.pid);
const init = result.events.find((event) => event.type === "system" && event.subtype === "init");
const answered = result.events.some((event) => event.type === "result" && event.is_error === false);
report("U4", { claude: must(bin, ["--version"]), login: flags.ci ? "ci-token" : "stored" }, [
  // A refused login is the finding of this probe. A used-up quota says nothing about the login.
  ["the run answers", result.unavailable === "quota" ? null : result.exit === 0 && answered, `exit ${result.exit}`],
  ["no API key is in use", init ? init.apiKeySource === "none" : null, `apiKeySource=${init?.apiKeySource ?? "not reported"}`],
]);
