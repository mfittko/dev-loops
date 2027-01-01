#!/usr/bin/env node
// The commands of the controller (record 2996, sections 2 and 3). `run` is the controller process. `start`, `resume`
// and `stop` write a request that it carries out, and `status` only reads.
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { parseCommandArgs, parsePositiveInteger } from "@dev-loops/core/cli/primitives";
import { detectRepoSlug } from "@dev-loops/core/github/repo-slug";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/gate-actions";
import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/harness-detect";
import { NATIVE_PI_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { main as listQueueItems } from "@dev-loops/core/projects/list-queue-items";
import { applyDevloopsBoard, readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";
import { resolveOperatorPathRefusal } from "../github/_operator-path-commits.mts";
import { defaultPostMergeComment, mergePr } from "../github/merge-pr.mts";
import { watchCiStatus } from "../github/probe-ci-status.mts";
import { reconcileGateEvidenceStatus } from "../github/reconcile-gate-evidence-status.mts";
import { viewPr } from "../github/view-pr.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { resolveBaseBranch } from "../lib/git-delta.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { Target } from "../loop/_pr-claim-rules.mts";
import { resolveRepoCoordinationRoot } from "../loop/_pr-runner-coordination.mts";
import { listWorktreeEntries } from "../loop/_repo-root-resolver.mts";
import { detectPrGateCoordinationState } from "../loop/detect-pr-gate-coordination-state.mts";
import { runCli as emitWorkOrder } from "../loop/emit-coordinator-work-order.mts";
import { ensureWorktree } from "../loop/ensure-worktree.mts";
import { refreshPrBase } from "../loop/refresh-pr-base.mts";
import { runCli as checkHandback } from "../loop/validate-coordinator-handback.mts";
import { createControllerLoop, type LoopOptions, type Wait } from "./loop.mts";
import { createMergeOrder, type MergeOrderOptions } from "./merge-order.mts";
import { controllerRuns, openClaimStore, startController, type ControllerRequest, type WaitText } from "./store.mts";

const USAGE = `Usage:
  dev-loops controller run
  dev-loops controller status
  dev-loops controller start (--issue <n> | --pr <n>)
  dev-loops controller resume [--issue <n> | --pr <n>]
  dev-loops controller stop (--issue <n> | --pr <n>)
  dev-loops controller permit --pr <n> --base <branch> --approved-by <login>
  dev-loops controller withdraw --pr <n>
One controller for one checkout. The repository is the origin of the checkout.
  run       Run the controller in this terminal (macOS only). The first Ctrl-C or SIGTERM waits for the
            coordinators, the second one stops them.
  status    Show for each target who must act, what runs, the last result, the permission and the next command.
  start     Ask the running controller to manage an issue or pull request.
  resume    Confirm that no command of an earlier run is left, and release the waits of the target.
            Without a target: confirm the same for a new claim database.
  stop      Ask the running controller to stop the coordinator of a target.
  permit    Give the permission to merge one pull request into one base branch.
  withdraw  Withdraw that permission, until the merge is sent.
\`run\`, \`resume\` and \`permit\` refuse inside a harness session: run them in a terminal.
${JQ_OUTPUT_USAGE}
`;

/** Per subcommand: the flags that it takes, and whether it needs one of `--issue` and `--pr`. */
const SUBCOMMANDS: Record<string, { flags: string[]; target?: "required" | "optional" }> = {
  run: { flags: [] },
  status: { flags: [] },
  start: { flags: ["issue", "pr"], target: "required" },
  resume: { flags: ["issue", "pr"], target: "optional" },
  stop: { flags: ["issue", "pr"], target: "required" },
  permit: { flags: ["pr", "base", "approvedBy"] },
  withdraw: { flags: ["pr"] },
};
const OPTIONS = { ...COMMAND_OPTIONS, issue: { type: "string" }, pr: { type: "string" }, base: { type: "string" }, "approved-by": { type: "string" } } as const;
/** These start a process that works on its own, or confirm or permit what only the operator may. */
const TERMINAL_ONLY = new Set(["run", "resume", "permit"]);
/** The controller waits these out itself. */
const AUTOMATIC: string[] = [PR_CHECKPOINT_ACTION.WAIT_FOR_CI, PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW, "run_active", "parked"];
const MERGE_READY: string[] = [PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY];
const PASS_MS = 60_000;
const REQUEST_MS = 1000;
const READ_LIMIT_MS = 5 * 60_000;

interface Options extends OutputOptions {
  command: string;
  issue?: number;
  pr?: number;
  base?: string;
  approvedBy?: string;
}

/** The GitHub and v1 operations of `run`. A test passes its own. */
export type Deps = {
  loop: LoopOptions;
  merge: Omit<MergeOrderOptions, "startRun" | "root">;
};

export interface Seams {
  platform?: NodeJS.Platform;
  signals?: { on: (signal: string, fn: () => void) => unknown; off: (signal: string, fn: () => void) => unknown };
  deps?: (root: string) => Deps;
  passMs?: number;
}

type Refusal = { ok: false; error: string; message: string; recovery: string };
const refusal = (error: string, message: string, action: string): Refusal => ({ ok: false, error, message, recovery: `operator: ${action}` });

function parse(argv: string[]): Options {
  const named = argv[0] !== undefined && !argv[0].startsWith("-");
  const args = parseCommandArgs<OutputOptions & { issue?: string; pr?: string; base?: string; approvedBy?: string }>(named ? argv.slice(1) : argv, OPTIONS, null);
  if (args.help) return { command: "", help: true };
  const command = named ? argv[0]! : "";
  const fail = (message: string): never => { throw Object.assign(new Error(message), { recovery: "run the command with --help for the usage" }); };
  const spec = SUBCOMMANDS[command] ?? fail(`Name one subcommand: ${Object.keys(SUBCOMMANDS).join(", ")}.`);
  for (const flag of ["issue", "pr", "base", "approvedBy"] as const) {
    if (args[flag] !== undefined && !spec.flags.includes(flag)) fail(`\`${command}\` takes no --${flag === "approvedBy" ? "approved-by" : flag}.`);
  }
  const number = (flag: "issue" | "pr") => (args[flag] === undefined ? undefined : parsePositiveInteger(args[flag], `--${flag}`));
  const [issue, pr] = [number("issue"), number("pr")];
  if (issue !== undefined && pr !== undefined) fail("Give one of --issue and --pr.");
  if (spec.target === "required" && issue === undefined && pr === undefined) fail(`\`${command}\` needs --issue or --pr.`);
  if (command === "permit" && (pr === undefined || !args.base || !args.approvedBy)) fail("`permit` needs --pr, --base and --approved-by.");
  if (command === "withdraw" && pr === undefined) fail("`withdraw` needs --pr.");
  return { ...args, command, issue, pr };
}

function platformRefusal(platform: NodeJS.Platform): Refusal | null {
  return platform === "darwin" ? null : refusal(
    "unsupported_platform",
    `The controller runs on macOS only, not on ${platform}.`,
    "run the lane by hand with `/dev-loop` (Claude Code) or `/skill:dev-loop` (Pi).",
  );
}

function harnessRefusal(command: string, env: NodeJS.ProcessEnv): Refusal | null {
  const inSession = resolveRuntimeHarness(env) !== "pi" || Boolean(env[NATIVE_PI_SESSION_MARKER]) || env.PI_CODING_AGENT === "true" || env.PI_SESSION === "1";
  return TERMINAL_ONLY.has(command) && inSession
    ? refusal("harness_session", `\`controller ${command}\` does not run inside a harness session.`, `run \`dev-loops controller ${command}\` in a terminal.`)
    : null;
}

const withLimit = <T,>(read: Promise<T>, what: string): Promise<T> => {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not end in ${READ_LIMIT_MS / 60_000} minutes.`)), READ_LIMIT_MS); });
  return Promise.race([read, limit]).finally(() => clearTimeout(timer));
};

function liveDeps(root: string, env: NodeJS.ProcessEnv): Deps {
  const readPr = async ({ repo, pr }: { repo: string; pr: number }) =>
    (await viewPr({ repo, pr, fields: "state,baseRefName,headRefOid,headRefName,closingIssuesReferences,body" }, { env })).pr as Awaited<ReturnType<MergeOrderOptions["readPr"]>>;
  const readState: LoopOptions["readState"] = (target, worktree) =>
    withLimit(detectPrGateCoordinationState(target, { env: gitEnvNoDirOverrides(env), ghCommand: "gh", repoRoot: worktree }) as ReturnType<LoopOptions["readState"]>, "The state read");
  const worktreeOf = async (target: Target): Promise<string> => {
    const branch = target.pr === undefined ? undefined : (await readPr({ repo: target.repo, pr: target.pr })).headRefName;
    // The first entry is the main checkout, which no run works in.
    const present = branch && listWorktreeEntries(root).slice(1).find((entry) => entry.branch === `refs/heads/${branch}`);
    if (present) return present.path as string;
    const { config } = await loadDevLoopConfigStrict({ repoRoot: root });
    const base = `origin/${resolveBaseBranch(config as Parameters<typeof resolveBaseBranch>[0], { cwd: root })}`;
    return (await ensureWorktree({ repoRoot: root, issue: target.issue, pr: target.pr, branch, base })).path as string;
  };
  return {
    loop: { commands: { emitWorkOrder, checkHandback }, env, readState, readPr, worktreeOf },
    merge: {
      env, readState, readPr, worktreeOf,
      boardOrder: async (repo) => {
        const config = readDevloopsSettings(root);
        if (config.tracker?.board === undefined) return [];
        const request: { repo: string; project?: string; projectTitle?: string } = { repo };
        await applyDevloopsBoard(request, root, config);
        const { items = [] } = (await listQueueItems(request, { env })) as { items?: { prNumber?: number | null }[] };
        return items.flatMap((item) => (item.prNumber ? [item.prNumber] : []));
      },
      commands: {
        refreshBase: refreshPrBase as MergeOrderOptions["commands"]["refreshBase"],
        merge: mergePr as MergeOrderOptions["commands"]["merge"],
        checkOperatorPathCommits: resolveOperatorPathRefusal,
        postMergeComment: defaultPostMergeComment,
        // One read without a wait, and no run claim of the file store.
        watchCi: (target) => watchCiStatus({ ...target, timeoutMs: 0, pollIntervalMs: 1000 }, { env, ensureOwnershipImpl: () => {}, headsNeverCheckless: true }),
        reconcile: reconcileGateEvidenceStatus as MergeOrderOptions["commands"]["reconcile"],
      },
    },
  };
}

const textOf = ({ repo, issue, pr, name, detail, recovery }: Wait): WaitText =>
  ({ repo, issue, pr, name, message: recovery && !detail.includes(recovery.replace(/^operator: /, "")) ? `${detail} ${recovery}` : detail });

/** The controller process. It runs the requests, one loop pass and one merge pass, one after the other. */
async function runController(root: string, { env, stderr, signals = process, deps, passMs = PASS_MS }: Seams & CommandContext) {
  if (!deps) loadCommentTrustConfigOrExit();
  const controller = startController(root);
  const { store, notice } = controller;
  const say = (line: string) => stderr.write(`[controller] ${renderCliText(line, { env })}\n`);
  let mode: "wait" | "stop" | null = null;
  let wake = (): void => {};
  let loop: ReturnType<typeof createControllerLoop> | undefined;
  const onSignal = (): void => {
    mode = mode ? "stop" : "wait";
    loop?.close();
    if (mode === "stop") void loop?.stopRuns();
    else say(`Stopping. ${loop?.runCount() ?? 0} coordinator(s) run. Press Ctrl-C again to stop them.`);
    wake();
  };
  const sleep = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  try {
    const wired = deps ? deps(root) : liveDeps(root, env);
    const live = createControllerLoop(store, wired.loop);
    loop = live;
    const order = createMergeOrder(store, { ...wired.merge, root, startRun: live.startRun });
    signals.on("SIGINT", onSignal);
    signals.on("SIGTERM", onSignal);
    say(notice ?? "The controller runs.");

    const carryOut = async ({ action, target }: ControllerRequest): Promise<Wait | null> =>
      action === "start" ? live.manage(target) : action === "stop" ? live.stop(target) : live.resume(target);
    let requests: ControllerRequest[] = [];
    while (!mode) {
      try {
        const waits: Wait[] = [];
        for (const request of requests) {
          if (mode) break;
          const wait = await carryOut(request);
          if (wait) waits.push(wait);
          say(`${request.action} ${JSON.stringify(request.target)}: ${wait ? `${wait.name}. ${wait.detail} ${wait.recovery ?? ""}` : "done."}`);
        }
        requests = [];
        waits.push(...(await live.pass()));
        if (!mode) waits.push(...(await order.pass()));
        // A later wait of the same target and name is the present one.
        store.saveWaits([...new Map(waits.map((wait) => [`${wait.pr}:${wait.issue}:${wait.name}`, textOf(wait)])).values()]);
      } catch (error) {
        say(`The pass failed: ${(error as Error).message}`);
      }
      for (let waited = 0; !mode && waited < passMs; waited += REQUEST_MS) {
        await sleep(Math.min(REQUEST_MS, passMs));
        try {
          requests = store.takeRequests();
        } catch (error) {
          say(`The requests cannot be read: ${(error as Error).message}`);
        }
        if (requests.length > 0) break;
      }
    }
    try {
      await live.shutdown(mode);
    } catch (error) {
      return { ok: false, error: "run_end_not_recorded", message: (error as Error).message, recovery: (error as Error & { recovery?: string }).recovery };
    }
    return { ok: true, stopped: mode };
  } finally {
    signals.off("SIGINT", onSignal);
    signals.off("SIGTERM", onSignal);
    controller.release();
  }
}

/** One row per target that has a claim, a wait or a run that waits for its confirmation. */
function status(root: string, env: NodeJS.ProcessEnv) {
  const store = openClaimStore(root);
  const alive = controllerRuns(root);
  const claims = store.controllerTargets();
  const texts = store.waitTexts();
  const pending = store.pendingRuns();
  const runs = store.runs();
  const permissions = store.mergePermissions();
  type Item = { repo: string; issue: number | null; pr: number | null };
  const same = (a: Item, b: Item): boolean => a.repo === b.repo && ((a.pr !== null && a.pr === b.pr) || (a.issue !== null && a.issue === b.issue));
  const targets: Item[] = [];
  for (const { repo, issue, pr } of [...claims, ...texts, ...pending]) {
    if (!targets.some((item) => same(item, { repo, issue, pr }))) targets.push({ repo, issue, pr });
  }
  const command = (text: string) => renderCliText(`dev-loops controller ${text}`, { env });
  return {
    ok: true,
    controller: alive ? "running" : "stopped",
    ...(!store.earlierRunsConfirmed() && { notice: `The claim database is new. Check that no command of an earlier run is left, and confirm with \`${command("resume")}\`.` }),
    targets: targets.map((target) => {
      const mine = runs.filter((run) => same(target, run));
      const running = mine.find((run) => run.endedAt === null);
      const last = mine.filter((run) => run.endedAt !== null).at(-1);
      const waits = texts.filter((text) => same(target, text)).map(({ name, message }) => ({ name, message }));
      // A controller that ended wrote no text for a run that it did not see end.
      for (const run of pending.filter((entry) => same(target, entry))) {
        if (!waits.some((wait) => wait.name === "unconfirmed_run")) waits.push({ name: "unconfirmed_run", message: run.message });
      }
      const permission = permissions.find((entry) => entry.repo === target.repo && entry.pr === target.pr);
      const blocked = waits.filter((wait) => !AUTOMATIC.includes(wait.name));
      const flag = target.pr === null ? `--issue ${target.issue}` : `--pr ${target.pr}`;
      const next = !alive ? "run"
        : running ? `stop ${flag}`
          : blocked.some((wait) => wait.name === "run_failed") ? "run"
            : blocked.some((wait) => MERGE_READY.includes(wait.name)) ? (permission ? `withdraw ${flag}` : `permit ${flag} --base <branch> --approved-by <login>`)
              : blocked.length > 0 ? `resume ${flag}`
                : permission ? `withdraw ${flag}` : "status";
      return {
        ...target,
        // While a run works, a text can be from the pass before it started.
        mustAct: !alive ? "operator" : running ? "coordinator" : blocked.length > 0 ? "operator" : "controller",
        running: running?.runId ?? null,
        lastResult: last ? { runId: last.runId, result: last.result, endedAt: last.endedAt } : null,
        permission: permission ? { base: permission.base, approvedBy: permission.approvedBy } : null,
        waits,
        next: command(next),
      };
    }),
  };
}

async function operate(options: Options, context: CommandContext & Seams) {
  const { command } = options;
  const { env, platform = process.platform, cwd = process.cwd() } = context;
  const refused = (command === "run" ? platformRefusal(platform) : null) ?? harnessRefusal(command, env);
  if (refused) return refused;
  const root = resolveRepoCoordinationRoot(cwd);
  if (command === "run") return runController(root, context);
  if (command === "status") return status(root, env);

  const store = openClaimStore(root);
  const repo = detectRepoSlug(root);
  const target: Target | null = !repo ? null : options.pr !== undefined ? { repo, pr: options.pr } : options.issue !== undefined ? { repo, issue: options.issue } : null;
  if (!repo && (options.pr !== undefined || options.issue !== undefined)) return refusal("no_repository", "The origin of this checkout names no GitHub repository.", "set the origin remote, then run the command again.");
  if (command === "permit") {
    const result = store.grantMerge(target!, { base: options.base!, approvedBy: options.approvedBy! });
    return result.ok ? { ok: true, message: `The controller may merge PR ${repo}#${options.pr} into ${options.base}.` } : result;
  }
  if (command === "withdraw") {
    const result = store.withdrawMerge(target!);
    return result.ok ? { ok: true, message: `PR ${repo}#${options.pr} has no merge permission now.` } : result;
  }
  if (!controllerRuns(root)) return refusal("no_controller", "No controller runs for this checkout.", "start it with `dev-loops controller run` in a terminal, then run this command again.");
  if (!target) {
    store.confirmNoEarlierRuns();
    return { ok: true, message: "Confirmed: no command of an earlier run is left." };
  }
  if (command === "stop" && !store.runs().some((run) => run.repo === repo && run.endedAt === null && (options.pr === undefined ? run.issue === options.issue : run.pr === options.pr))) {
    return refusal("no_run", "No run of the controller runs for this target.", "run `dev-loops controller status` to see what it waits for.");
  }
  store.addRequest({ action: command as ControllerRequest["action"], target });
  return {
    ok: true,
    message: command === "stop"
      ? "The controller stops the coordinator. Commands of the run can still work: check that none is left, then confirm with `resume`."
      : "The controller takes the request. `status` shows the result.",
  };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: USAGE,
  parse,
  strictPaths: false,
  operate,
  formatError: (error) => {
    const { message, recovery } = error as Error & { recovery?: string };
    return JSON.stringify({ ok: false, error: message, ...(recovery && { recovery }) });
  },
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
