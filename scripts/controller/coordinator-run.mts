// One coordinator process: its start, its end with the hand-back packet, and `stop` (record 2996, sections 4 and 8).
// Only this file knows the Claude Code command line. It signals a child that it holds, never a stored pid.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { buildHeadlessClaudeInvocation } from "@dev-loops/core/claude/headless-entry";
import { claudeAgentType } from "../github/_work-order-protocol.mts";
import { TOOLCHAIN_ROOT, gitEnvNoDirOverrides } from "../loop/_repo-root-resolver.mts";
import type { Target } from "../loop/_pr-claim-rules.mts";
import type { openClaimStore } from "./store.mts";

type Store = ReturnType<typeof openClaimStore>;
type Packet = { pr?: number | null; head?: string | null; nextAction: string; status?: string; openQuestions?: unknown[] };
/** The named waits for a harness that cannot work (record 2996, section 8). */
export const HARNESS_WAITS = ["login_missing", "quota_used_up"] as const;
export type HarnessCause = { name: (typeof HARNESS_WAITS)[number]; detail: string };
export type Outcome =
  | { ok: true; runId: string; result: "handback"; packet: Packet }
  /** The pull request stops until the operator confirms the end of the run. */
  | { ok: false; runId: string; result: "crashed" | "stopped"; reason: string; message: string; recovery: string; cause?: HarnessCause };
export type Refusal = { ok: false; error?: string; message?: string; recovery?: string };
export type Started = {
  ok: true;
  runId: string;
  done: Promise<Outcome>;
  /** Ends the process of the run. After its exit, `stop` changes nothing and returns the recorded outcome. */
  stop: () => Promise<Outcome>;
};
/** The `runCli` of the two v1 commands. The caller passes them in: a library module imports no command. */
export type Commands = {
  emitWorkOrder: (argv: string[], io: { stdout: any; stderr: any; cwd: string; templateKeys: string[] }) => Promise<unknown>;
  checkHandback: (argv: string[], io: { stdout: any; stderr: any; cwd: string; env: NodeJS.ProcessEnv }) => Promise<unknown>;
};
export type Options = {
  commands: Commands;
  /** The folder in which the coordinator runs. One worktree per lane: a run that waits blocks every start in its worktree. */
  worktree: string;
  /** The issue that a pull request target belongs to, or null. Its unconfirmed or active run blocks the start. */
  linkedIssue: number | null;
  /** The run whose end the operator confirms. */
  resumes?: string;
  claudeBin?: string;
  env?: NodeJS.ProcessEnv;
};

/** Runs a v1 command of this process and returns the JSON line that it prints on stdout. */
async function json(run: (stdout: any, stderr: any) => Promise<unknown>): Promise<any> {
  let text = "";
  // The commands type their streams as the process streams and only write to them.
  const out = new Writable({ write: (chunk, _encoding, done) => { text += chunk; done(); } });
  // stderr can hold plain text such as the usage, so it is not parsed.
  const discard = new Writable({ write: (_chunk, _encoding, done) => done() });
  // Each command sets the exit code of its process; a refusal must not become the controller's.
  const previous = process.exitCode;
  await run(out, discard);
  process.exitCode = previous ?? 0;
  return JSON.parse(text.trim().split("\n")[0] || "{}");
}

/** The last `result` event of the stream names the packet: `handback-packet: <path>`, as the role template says. */
function packetPath(log: string, worktree: string): string | null {
  let result: unknown;
  for (const line of readFileSync(log, "utf8").split("\n")) {
    try {
      const event = JSON.parse(line);
      if (event.type === "result") result = event.is_error ? undefined : event.result;
    } catch {
      // stderr shares the file
    }
  }
  // The answer is Markdown, so the line or the path can stand in backticks or asterisks.
  const named = typeof result === "string" ? [...result.matchAll(/^[`*]*handback-packet:(.+)$/gm)].at(-1)?.[1]?.replace(/^[\s`*]+|[\s`*]+$/g, "") : undefined;
  return named ? path.resolve(worktree, named) : null;
}

/**
 * Why Claude Code ended the turn of the main thread with an error, or undefined for an unknown cause. The fields are
 * those of the stream-json messages in the Claude Code documentation; `resetsAt` is in Unix seconds.
 */
function harnessCause(log: string): HarnessCause | undefined {
  let error: unknown;
  let rejected: { resetsAt?: unknown } | undefined;
  let ended: { is_error?: unknown; result?: unknown } | undefined;
  for (const line of readFileSync(log, "utf8").split("\n")) {
    try {
      const event = JSON.parse(line);
      if (event.type === "result") ended = event;
      else if (event.type === "assistant" && !event.parent_tool_use_id) error = event.error;
      // A later event of another window must not clear a rejection. One that extra usage covers cuts nothing off.
      else if (event.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected" && !["allowed", "allowed_warning"].includes(event.rate_limit_info.overageStatus)) rejected = event.rate_limit_info;
    } catch {
      // stderr shares the file
    }
  }
  if (ended?.is_error !== true) return undefined;
  if (error === "authentication_failed" || String(ended.result).startsWith("Not logged in · Please run /login")) {
    return { name: "login_missing", detail: "The login of Claude Code is missing." };
  }
  // `rate_limit` alone is also a server throttle, which names no rejected quota.
  if (error !== "rate_limit" || !rejected) return undefined;
  const reset = new Date(typeof rejected.resetsAt === "number" ? rejected.resetsAt * 1000 : NaN);
  const when = Number.isNaN(reset.getTime()) ? "Claude Code named no reset time." : `It resets at ${reset.toISOString()}.`;
  return { name: "quota_used_up", detail: `The quota of Claude Code is used up. ${when}` };
}

/** Emits the v1 work order and starts `claude -p` in its own process group. */
async function launch(store: Store, target: Target, runId: string, { worktree, claudeBin, env, commands }: Required<Pick<Options, "worktree" | "env">> & Options) {
  const number = target.pr === undefined ? ["--issue", String(target.issue)] : ["--pr", String(target.pr)];
  // `--auto`: no one answers a question of an unattended run.
  const order = await json((stdout, stderr) => commands.emitWorkOrder(["--entry", "fresh", "--harness", "claude", "--repo", target.repo, ...number, "--auto"], { stdout, stderr, cwd: worktree, templateKeys: ["run:controller"] }));
  if (!order.ok) throw new Error(`the work order was refused: ${order.error} ${order.recovery ?? ""}`);
  const { config } = await loadDevLoopConfigStrict({ repoRoot: worktree });
  const invocation = buildHeadlessClaudeInvocation({
    prompt: order.dispatchPrompt, runId, claudeBin, baseEnv: env,
    extraTools: { config, repoRoot: TOOLCHAIN_ROOT, projectRoot: worktree },
  });
  const agent = claudeAgentType("dev-loop", worktree, invocation.env);
  const model: string | undefined = order.dispatchPayload.model;
  // Not bare mode, which skips the hooks.
  const args = [...invocation.args, "--agent", agent, ...(model ? ["--model", model] : []), "--output-format", "stream-json", "--verbose"];
  const log = path.join(store.dir, "runs", `${runId}.log`);
  mkdirSync(path.dirname(log), { recursive: true });
  // The transcript holds every tool result, so only the owner reads it.
  const out = openSync(log, "w", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(invocation.command, args, { cwd: worktree, env: invocation.env, detached: true, stdio: ["ignore", out, out] });
  } finally {
    closeSync(out);
  }
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  return { child, exited, log, execution: order.executionIdentity as string };
}

/**
 * Claims the target, records a run and starts its coordinator. A new run derives its state from GitHub and the gate
 * files; nothing of an earlier harness session is resumed.
 */
export async function startCoordinatorRun(store: Store, target: Target, options: Options): Promise<Started | Refusal> {
  const { worktree, linkedIssue, resumes, env = process.env } = options;
  const git = (...args: string[]): string => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", env: gitEnvNoDirOverrides(env), timeout: 30_000 }).trim();
  const startCommit = git("rev-parse", "HEAD");
  const clean = git("status", "--porcelain") === "";
  const runId = `ctl-${randomUUID()}`;
  const claimed = store.beginRun(target, { runId, worktree, linkedIssue, startCommit, clean, resumes });
  if (!claimed.ok) return { ok: false, error: claimed.error, message: claimed.message, recovery: claimed.recovery };

  const { resumed } = claimed;
  let run: Awaited<ReturnType<typeof launch>>;
  try {
    // The record says that a fresh coordinator compares uncommitted changes with the start of the interrupted run.
    const runEnv = resumed ? { ...env, DEVLOOPS_INTERRUPTED_RUN_START: `${resumed.startCommit} ${resumed.clean ? "clean" : "uncommitted"}` } : { ...env, DEVLOOPS_INTERRUPTED_RUN_START: undefined };
    run = await launch(store, target, runId, { ...options, env: runEnv });
  } catch (error) {
    // No process started, so no command of this run exists and nothing waits for a confirmation.
    store.handoff(target, { runId });
    store.endRun(runId, "unstarted", resumed?.runId);
    return { ok: false, error: "coordinator_not_started", message: `The coordinator of run ${runId} did not start: ${(error as Error).message}`, recovery: "operator: fix the cause and start the run again." };
  }
  const { child, exited, log, execution } = run;
  const kill = (): void => {
    try {
      process.kill(-(child.pid as number), "SIGKILL");
    } catch (error) {
      // The group has ended already (on macOS, EPERM when only its zombie is left).
      if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  };
  try {
    store.recordProcessGroup(runId, child.pid as number);
  } catch (error) {
    // No caller gets a handle to this process, so it must not stay.
    kill();
    await exited;
    store.endRun(runId, "crashed");
    throw error;
  }

  let stopped = false;
  const fail = (result: "crashed" | "stopped", reason: string, cause?: HarnessCause): Outcome => {
    store.endRun(runId, result);
    const wait = store.pendingRuns().find((entry) => entry.runId === runId);
    return { ok: false, runId, result, reason, message: `${wait?.message} Cause: ${reason}`, recovery: wait?.recovery ?? "", ...(cause && { cause }) };
  };
  const finish = async (): Promise<Outcome> => {
    if (stopped) return fail("stopped", "`stop` ended the coordinator.");
    let packet: Packet;
    try {
      const file = packetPath(log, worktree);
      if (!file) {
        // Only a stderr line counts: a tool result in the JSON stream can quote the same words.
        const untrusted = /^(?!\{).*this workspace has not been trusted/m.test(readFileSync(log, "utf8"));
        const cause = harnessCause(log);
        return fail("crashed", `The output ${log} names no hand-back packet.${untrusted ? " Claude Code ignored the permissions.allow rules of the worktree, because the workspace has not been trusted." : ""}${cause ? ` ${cause.detail}` : ""}`, cause);
      }
      const check = await json((stdout, stderr) => options.commands.checkHandback(["--packet", file, "--execution", execution], { stdout, stderr, cwd: worktree, env }));
      if (!check.ok) return fail("crashed", `The hand-back packet ${file} is refused: ${check.message ?? check.error}`);
      packet = JSON.parse(readFileSync(file, "utf8"));
      // The claim of an issue covers the pull request that its run opened.
      if (target.pr === undefined && packet.pr != null) {
        const bound = store.bindPr(target, packet.pr, { runId });
        if (!bound.ok) return fail("crashed", `PR ${packet.pr} cannot be bound: ${bound.message}`);
      }
      store.handoff(target, { runId });
      store.endRun(runId, "handback");
    } catch (error) {
      return fail("crashed", `The hand-back of ${log} cannot be read or recorded: ${(error as Error).message}`);
    }
    return { ok: true, runId, result: "handback", packet };
  };
  const done = exited.then(finish);
  const stop = (): Promise<Outcome> => {
    // Only while the child has not exited, so the pid still names it.
    if (child.exitCode === null && child.signalCode === null) {
      kill();
      stopped = true;
    }
    return done;
  };
  return { ok: true, runId, done, stop };
}
