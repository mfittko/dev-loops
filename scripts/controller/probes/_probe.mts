// Shared helpers of the runtime probes for the v2 architecture record. Probes are run by hand and are no part of the controller.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

export const repoRoot = path.resolve(import.meta.dirname, "../../..");

export function options(): { claude?: string; work?: string; source?: string; ci?: boolean; released?: string } {
  return parseArgs({
    options: {
      claude: { type: "string" },
      work: { type: "string" },
      source: { type: "string" },
      released: { type: "string" },
      ci: { type: "boolean" },
    },
  }).values;
}

/** A new disposable folder below `--work`, by default `tmp/probes` of this checkout. */
export function scratch(name: string, work = path.join(repoRoot, "tmp/probes")): string {
  mkdirSync(work, { recursive: true });
  return realpathSync(mkdtempSync(path.join(work, `${name}-`)));
}

/** Removes large scratch data when the probe ends, also after an error. */
export function discard(target: string): void {
  process.on("exit", () => rmSync(target, { recursive: true, force: true }));
}

export function run(command: string, args: string[], extra: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  // An inherited GIT_DIR or index would redirect `git -C` to the caller's repository.
  // Not `gitEnvNoDirOverrides`: its module imports `@dev-loops/core`, and a probe runs in a bare checkout.
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined, GIT_INDEX_FILE: undefined };
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 120_000, env, ...extra });
  return { exit: result.status ?? -1, stdout: result.stdout ?? "", stderr: [result.stderr, result.error].filter(Boolean).join("\n") };
}

export function must(command: string, args: string[], extra: Parameters<typeof run>[2] = {}): string {
  const result = run(command, args, extra);
  if (result.exit !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** `--claude` has no default, so no probe starts a harness that the operator did not name. */
export function claudePath(value: string | undefined): string {
  if (!value || !existsSync(value)) throw new Error("name the Claude Code binary: --claude <path>");
  return path.resolve(value);
}

export function stopGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL"); // the group that this probe started
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  groups.delete(pid);
}

// A detached group gets no terminal signal, so the probe passes its own end on. A group stays listed
// until `stopGroup` has killed it, because it can outlive its leader.
const groups = new Set<number>();
for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.once(signal, () => {
    groups.forEach(stopGroup);
    process.exit(code);
  });
}

export type Block ={ type: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown };
export type Event = { type?: string; subtype?: string; apiKeySource?: string; is_error?: boolean; result?: string; num_turns?: number; total_cost_usd?: number; message?: { content?: Block[] | string } };

/** The content blocks of one type in a `stream-json` output, subagent messages included. */
export function blocks(events: Event[], type: string): Block[] {
  return events.flatMap((event) => (Array.isArray(event.message?.content) ? event.message.content.filter((block) => block.type === type) : []));
}

/**
 * Runs claude in its own process group, as the controller would. `pid` is also the group id.
 * The output goes to `<log>.stdout.log` and `<log>.stderr.log`. The caller stops what is left of the group.
 */
export async function claude(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, minutes: number, log: string) {
  const child = spawn(bin, [...args, "--output-format", "stream-json", "--verbose"], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const pid = child.pid;
  if (pid === undefined) throw new Error(`cannot start ${bin}`);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stopGroup(pid);
  }, minutes * 60_000);
  groups.add(pid);
  const exit = await new Promise<number | null>((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  writeFileSync(`${log}.stdout.log`, stdout);
  writeFileSync(`${log}.stderr.log`, stderr);
  const events = stdout.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as Event];
    } catch {
      return [];
    }
  });
  // A run that the login, the quota or the turn cap stopped proves nothing that a probe can judge.
  const results = events.filter((event) => event.type === "result");
  const error = results.length ? (results.find((event) => event.is_error)?.result ?? "") : stderr;
  const unavailable = results.some((event) => event.subtype === "error_max_turns")
    ? "turn cap"
    : /usage limit|rate limit|quota|credit balance|overloaded/i.test(error)
      ? "quota"
      : /log ?in|authenticat|api key|oauth/i.test(error)
        ? "login"
        : null;
  const cut = timedOut || stderr.includes("Background tasks still running");
  const spent = `${spend(results)}${cut ? ", work was stopped, so the cost can be higher" : ""}${unavailable ? `, stopped by: ${unavailable}` : ""}`;
  return { pid, exit, timedOut, events, unavailable, spent };
}

/**
 * Turns and cost of one run. `num_turns` counts the main-thread turns of one result, so it is summed.
 * `total_cost_usd` is the running total of the run, subagents included, so the largest value counts.
 */
function spend(results: Event[]): string {
  const turns = results.map((event) => event.num_turns);
  const costs = results.map((event) => event.total_cost_usd).filter((cost): cost is number => typeof cost === "number" && cost > 0);
  const sum = turns.length && turns.every((turn) => typeof turn === "number") ? turns.reduce((total, turn) => total + (turn as number), 0) : "unknown";
  return `main-thread turns ${sum}, cost (harness estimate) ${costs.length ? `$${Math.max(...costs).toFixed(4)}` : "unknown"}`;
}

export type Call = { event: string; tool: string; input: Record<string, unknown>; type: string | null; id: string | null; at: number };

/** Settings for a hook that logs each tool call and each end of a main turn. `id` is null on the main thread. */
export function logHook(dir: string) {
  const log = path.join(dir, "hook.log");
  const hook = script(
    path.join(dir, "log-hook.cjs"),
    `let d="";process.stdin.on("data",(c)=>d+=c).on("end",()=>{const i=JSON.parse(d);require("fs").appendFileSync(${JSON.stringify(log)},JSON.stringify({event:i.hook_event_name,tool:i.tool_name??"",input:i.tool_input??{},type:i.agent_type??null,id:i.agent_id??null,at:Date.now()/1000})+"\\n")});`,
  );
  const hooks = [{ type: "command", command: `node ${JSON.stringify(hook)}` }];
  return {
    settings: { hooks: { PreToolUse: [{ matcher: ".*", hooks }], Stop: [{ hooks }] } },
    calls: () => lines(log).map((line) => JSON.parse(line) as Call),
  };
}

export function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

export function script(file: string, content: string): string {
  writeFileSync(file, content, { mode: 0o755 });
  return file;
}

/** Prints versions and one line per claim. `null` means not attempted. Exit 1 on a failed claim, else 2 on an inconclusive one. */
export function report(probe: string, versions: Record<string, string>, claims: [string, boolean | null, string?][]): void {
  const all = { node: process.version, os: `${process.platform} ${os.release()} ${process.arch}`, ...versions };
  console.log(`${probe} ${Object.entries(all).map(([name, value]) => `${name}=${value}`).join(" | ")}`);
  for (const [claim, pass, detail] of claims) console.log(`${pass === null ? "INCONCLUSIVE" : pass ? "PASS" : "FAIL"} ${claim}${detail ? ` (${detail})` : ""}`);
  const failed = claims.filter(([, pass]) => pass === false).length;
  const open = claims.filter(([, pass]) => pass === null).length;
  console.log(`${probe}: ${claims.length - failed - open} passed, ${failed} failed${open ? `, ${open} inconclusive` : ""}`);
  process.exitCode = failed ? 1 : open ? 2 : 0;
}
