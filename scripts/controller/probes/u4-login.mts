// U4: an existing subscription login works for a `claude -p` run without an API key, and CI works with
// its own login. It prints no model output and no account data.
// Run on macOS and on Linux, after `claude` has a subscription login:
//   node scripts/controller/probes/u4-login.mts --claude <path>
// Run for CI, with a token of `claude setup-token` in CLAUDE_CODE_OAUTH_TOKEN and an empty config folder:
//   node scripts/controller/probes/u4-login.mts --claude <path> --ci
import path from "node:path";
import { claude, claudePath, must, options, report, scratch } from "./_probe.mts";

const flags = options();
const bin = claudePath(flags.claude);
const dir = scratch("u4", flags.work);
const env = { ...process.env };
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) delete env[name];
if (flags.ci) {
  if (!env.CLAUDE_CODE_OAUTH_TOKEN) throw new Error("--ci needs CLAUDE_CODE_OAUTH_TOKEN");
  env.CLAUDE_CONFIG_DIR = path.join(dir, "config");
} else delete env.CLAUDE_CODE_OAUTH_TOKEN;

const result = await claude(bin, ["-p", "Answer with the word ok.", "--output-format", "stream-json", "--verbose"], dir, env, 5);
const events = result.stdout.split("\n").flatMap((line) => {
  try {
    return [JSON.parse(line) as { type?: string; subtype?: string; apiKeySource?: string; is_error?: boolean }];
  } catch {
    return [];
  }
});
const init = events.find((event) => event.type === "system" && event.subtype === "init");
const answered = events.some((event) => event.type === "result" && event.is_error === false);
report("U4", { claude: must(bin, ["--version"]), login: flags.ci ? "ci-token" : "stored" }, [
  ["the run answers", result.exit === 0 && answered, `exit ${result.exit}`],
  ["no API key is in use", init?.apiKeySource === "none"],
]);
