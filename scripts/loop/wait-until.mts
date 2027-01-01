#!/usr/bin/env node
/**
 * wait-until.mjs — a bounded foreground wait on a LOCAL condition. It runs the probe
 * command (no shell) every 2 s until the probe exits 0 or the timeout ends. It makes
 * no GitHub call itself, and it is not the wait for PR, CI or Copilot state: those keep
 * their capped probes (COPILOT-FOLLOWUP-WAIT-TOOLS).
 */
import { spawn as spawnChild } from "node:child_process";
import { isDirectCliRun } from "../_core-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand, shellWord } from "../lib/timeout-flag.mts";

export const RECHECK_INTERVAL_MS = 2000;
// shortcut: a `--timeout 0` check and the final check at the deadline get one second to run; raise it if a probe needs longer.
const MIN_PROBE_MS = 1000;
const EXIT = { met: 0, timeout: 2, pending: 2 };

const USAGE_LINE = "wait-until.mjs --timeout <seconds> -- <command> [args...]";
const USAGE = `Usage: ${USAGE_LINE}
Wait in the foreground until <command> exits 0, or the timeout ends. <command> must be a \`dev-loops-run --repo-root <checkout> <script>\` call; any other program is refused before it runs. It runs without a shell, every ${RECHECK_INTERVAL_MS / 1000} seconds.
One call waits at most ${WAIT_CAP_MS / 1000} seconds: a longer --timeout returns pending (exit 2) with a \`reissue\` command that carries the remaining --timeout; run it.
Each probe runs in its own process group; the deadline or the probe's exit kills that group.
For a local condition only. PR, CI and Copilot waits keep their capped probes.
Outcomes (JSON on stdout): met (exit 0, with attempts), timeout (exit 2, with attempts and lastExitCode), pending (exit 2). Invalid input: ok false, exit 1.
  --timeout <seconds>  0 for one immediate check`;

const usageError = (message: string) => Object.assign(new Error(message), {
  code: "wait_until_usage",
  recovery: `Run \`dev-loops-run --repo-root <checkout> scripts/loop/${USAGE_LINE}\`; the probe argv follows a literal \`--\`.`,
});

interface ParsedArgs {
  help?: boolean;
  timeoutMs?: number;
  probe?: string[];
}

interface SpawnOptions {
  stdio: "ignore";
  shell: boolean;
  timeout: number;
  killSignal: NodeJS.Signals;
}

interface ProbeRun {
  status: number | null;
  error?: Error & { code?: string };
}

interface Outcome {
  ok: boolean;
  outcome?: keyof typeof EXIT;
  attempts?: number;
  elapsedMs?: number;
  lastExitCode?: number | null;
  error?: string;
  code?: string;
  recovery?: string;
  reissue?: string;
}

export function parseWaitUntilArgs(argv: string[]): ParsedArgs {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  const sep = argv.indexOf("--");
  if (sep < 0) throw usageError("missing `--` before the probe command");
  const probe = argv.slice(sep + 1);
  if (probe.length === 0 || probe[0] === "") throw usageError("the probe command is empty");
  const flags = argv.slice(0, sep);
  const timeoutFlags = flags.filter((flag) => flag === "--timeout" || flag.startsWith("--timeout="));
  if (timeoutFlags.length !== 1 || flags.length !== (timeoutFlags[0] === "--timeout" ? 2 : 1)) throw usageError("pass exactly one `--timeout <seconds>` before `--`");
  const value = timeoutFlags[0] === "--timeout" ? flags[1] : timeoutFlags[0].slice("--timeout=".length);
  let timeoutMs;
  try {
    timeoutMs = resolveTimeoutMs({ timeout: value });
  } catch (error) {
    throw usageError(error instanceof Error ? error.message : String(error));
  }
  // The outer call runs under the `dev-loops-run` allow rule, so the probe must be a `dev-loops-run` call too.
  if (probe[0] !== "dev-loops-run") {
    throw Object.assign(new Error(`the probe must be a \`dev-loops-run\` call, not \`${probe[0]}\``), { code: "wait_until_probe_refused", recovery: "Pass the probe as `dev-loops-run --repo-root <checkout> <script> [args...]` after `--`. For a local file, use `dev-loops-run --repo-root <checkout> scripts/loop/path-exists.mjs --path <file>`." });
  }
  return { timeoutMs, probe };
}

/**
 * Runs one probe in its own process group and kills the whole group (launcher and its script) at `options.timeout` or when the probe closes.
 * Resolves `{ status, error? }` like spawnSync: `status` is null after the deadline kill.
 */
export function runProbe(command: string, args: string[], options: SpawnOptions): Promise<ProbeRun> {
  return new Promise((resolve) => {
    // `detached` makes the child a process-group leader, so `-pid` reaches every descendant.
    const child = spawnChild(command, args, { stdio: options.stdio, shell: options.shell, detached: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // `!`: a timer only runs while the child exists, and a failed start resolves on "error".
      try { process.kill(-child.pid!, options.killSignal); } catch { /* the group already exited */ }
    }, options.timeout);
    child.on("error", (error) => { clearTimeout(timer); resolve({ status: null, error }); });
    child.on("close", (status) => {
      clearTimeout(timer);
      // A descendant may outlive the probe; kill the group (a gone group raises nothing).
      if (child.pid) { try { process.kill(-child.pid, options.killSignal); } catch { /* the group already exited */ } }
      resolve(timedOut ? { status: null, error: Object.assign(new Error("probe timed out"), { code: "ETIMEDOUT" }) } : { status });
    });
  });
}

interface Wait {
  probe: string[];
  timeoutMs: number;
  now?: () => number;
  delay?: (ms: number) => Promise<unknown>;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ProbeRun | Promise<ProbeRun>;
}

export async function waitUntil({ probe, timeoutMs, now = Date.now, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), spawn = runProbe }: Wait): Promise<Outcome> {
  const started = now();
  let attempts = 0;
  for (;;) {
    const remaining = timeoutMs - (now() - started);
    // The probe is killed when the remaining time ends.
    const run = await spawn(probe[0], probe.slice(1), { stdio: "ignore", shell: false, timeout: Math.max(remaining, MIN_PROBE_MS), killSignal: "SIGKILL" });
    attempts += 1;
    if (run.error && run.error.code !== "ETIMEDOUT") throw Object.assign(new Error(`the probe ${probe[0]} did not start: ${run.error.message}`), { code: "wait_until_probe_failed", recovery: `Check that \`${probe[0]}\` is on PATH, then re-run with the same arguments.` });
    if (run.status === 0) return { ok: true, outcome: "met", attempts, elapsedMs: now() - started };
    const left = timeoutMs - (now() - started);
    if (left <= 0) return { ok: true, outcome: "timeout", attempts, lastExitCode: run.status, elapsedMs: now() - started };
    await delay(Math.min(RECHECK_INTERVAL_MS, left));
  }
}

interface Options extends OutputOptions, ParsedArgs {
  refused?: unknown;
}

interface Seams {
  wait?: typeof waitUntil;
}

// A refused input is a result on stdout, so the parse keeps its error for the operation.
function parse(argv: string[]): Options {
  try {
    return parseWaitUntilArgs(argv);
  } catch (error) {
    return { refused: error };
  }
}

async function operate(options: Options, { wait = waitUntil }: Seams): Promise<Outcome> {
  let result: Outcome;
  try {
    if (options.refused) throw options.refused;
    // `!`: parseWaitUntilArgs throws without exactly one `--timeout`, so the value is set here.
    const { timeoutMs, remainingMs } = capWait(options.timeoutMs!);
    // `!`: a parse without a refusal has the probe.
    const probe = options.probe!;
    result = await wait({ probe, timeoutMs });
    if (result.outcome === "timeout" && remainingMs > 0) {
      // The re-issue keeps the probe after `--`, so the remaining --timeout goes ahead of it.
      const { reissue, ...pending } = pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv: [] });
      result = { ...result, ...pending, reissue: `${reissue} -- ${probe.map(shellWord).join(" ")}` } as Outcome;
    }
  } catch (error) {
    // cast: the errors above add code and recovery to an Error.
    const { code, recovery } = (error ?? {}) as { code?: unknown; recovery?: unknown };
    result = { ok: false, error: error instanceof Error ? error.message : String(error), ...(typeof code === "string" ? { code } : {}), recovery: typeof recovery === "string" ? recovery : undefined };
  }
  return result;
}

const SHELL: CommandShell<Options, Outcome, Seams> = {
  usage: `${USAGE}\n`,
  parse,
  operate,
  // `!`: an ok result has an outcome.
  exitCode: (result) => (result.ok ? EXIT[result.outcome!] : 1),
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
