import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { recordGhCall } from "./gh-call-log.ts";

/** What `runChild` resolves with; `timedOut` is set only when the spawn timer killed the child. */
export interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface RunChildOptions {
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  cwd?: string;
  remainingMs?: () => number;
}

export type RunChild = (command: string, args: string[], env?: NodeJS.ProcessEnv, stdinText?: string, options?: RunChildOptions) => Promise<ChildResult>;

/** One assertion for every gh invocation that returns a runChild result. */
export function assertGhSuccess(result: ChildResult, label = "gh command"): void {
  if (result.code !== 0) {
    throw new Error(`${label} failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
  }
}

// The one child runner. The retry and the test-mode write guard recognize it by identity, so it must have exactly one instance.
// `stdinText` is optional and additive: omit it and stdin stays closed exactly
// as before. Supply it (a `gh api ... --input -` payload) and it is piped in,
// so a caller that needs stdin no longer has to reach for a second, separately
// injected runner — every gh call in a script can route through the ONE
// runChild its tests already stub.
// `timeoutMs` is optional and additive: when set, spawn kills the child at the bound, so the close handler settles with a signal exit and `timedOut: true`.
// Every default-runner `gh` call takes a gh-throttle slot first.
// A secondary rate limit or pre-send transport failure backs off once, retakes a slot and retries; a second secondary limit throws RATE_LIMITED, and a second transport failure returns the failed result unchanged.
// `sleep` is a test seam. gh-throttle and gh are imported lazily to avoid an import cycle.
// `cwd` is optional: it sets the child's working directory and the checkout the gh slot is taken for.
export async function runChild(command: string, args: string[], env: NodeJS.ProcessEnv = process.env, stdinText: string | undefined = undefined, { timeoutMs, sleep, cwd, remainingMs }: RunChildOptions = {}): Promise<ChildResult> {
  const timeLeft = (delayMs = 0) => {
    const left = remainingMs?.() ?? Infinity;
    if (left <= delayMs) throw Object.assign(new Error("The GitHub read could not finish within the remaining wait budget."), { code: "GH_TIMEOUT" });
    return left;
  };
  const boundedSleep = remainingMs ? (ms: number) => {
    timeLeft(ms);
    return (sleep ?? delay)(ms);
  } : undefined;
  const once = async () => {
    timeLeft();
    if (command === "gh") await (await import("./gh-throttle.ts")).takeGhSlot({ env, cwd, sleep: boundedSleep });
    const budget = timeLeft();
    const childTimeout = remainingMs ? Math.ceil(Math.min(timeoutMs ?? Infinity, budget)) : timeoutMs;
    return spawnChild(command, args, env, stdinText, childTimeout, cwd);
  };
  if (command !== "gh") return once();
  return (await import("./gh.ts")).withSecondaryLimitBackoff(once, { sleep: boundedSleep ?? sleep });
}

function spawnChild(command: string, args: string[], env: NodeJS.ProcessEnv, stdinText: string | undefined, timeoutMs: number | undefined, cwd: string | undefined) {
  return new Promise<ChildResult>((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(command, args, { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    // Decode on the stream, so a character split between two chunks stays whole.
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk) => { stderr += String(chunk); });
    if (stdinText !== undefined) {
      child.stdin!.end(stdinText);
    }
    child.on("error", reject);
    child.on("close", (code) => {
      // `child.killed` is true only when this process sent the signal, so the spawn timer's kill is the one a signal death can be told from.
      resolve(timeoutMs !== undefined && child.killed ? { code, stdout, stderr, timedOut: true } : { code, stdout, stderr });
      if (command === "gh") recordGhCall(args, { durationMs: Date.now() - startedAt, status: code ?? 1, stderr });
    });
  });
}
