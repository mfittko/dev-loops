/**
 * Provision + boot orchestrator for the ui_review route (Stage 1).
 *
 * Provisions an isolated worktree for a PR head (or, for the usability study,
 * a branch head) and boots the branch's app to a ready state, then hands off a
 * booted app for the running-app review stages.
 * The orchestration is a fail-closed sequence:
 *
 *   1. create-or-reuse the PR worktree (fetch before) and provision it
 *   2. refuse to operate in the primary checkout (worktree guard)
 *   3. install ONLY the dependency-lock delta vs. the primary checkout (or a
 *      full frozen install when the worktree has no node_modules)
 *   4. run pending dev-DB migrations; a destructive one stops for explicit ack
 *   5. resolve a per-project run recipe (no app is ever guessed)
 *   6. boot the app and poll an HTTP readiness probe (never a fixed sleep)
 *
 * Every bounded cap (install skipped, migration ack required, boot timeout) is
 * logged — no silent truncation. This module is pure orchestration: all IO
 * (git/worktree, config, spawn, HTTP probe, clock) is injected so it is fully
 * testable against a fixture project. The thin CLI wires the real seams.
 *
 * Out of scope (later stages): browser driving, auth, screenshots, review
 * posting, production DB.
 */

import path from "node:path";
import { MUST_FIX } from "./ui-review-drive.mts";

type ClearablePromise<T> = Promise<T> & { clear?: () => void };

/** The fields that this module reads from a resolved run recipe. */
interface RunRecipe {
  cwd?: string;
  migrate?: unknown;
  readyUrl: string;
  readyTimeoutMs: number;
  readyIntervalMs: number;
}

interface BootResult {
  pid: number | null;
  detail: string;
  logFile?: string;
  exited?: () => { code: number | null; signal: string | null } | null;
  logTail?: () => string;
  onExit?: Promise<unknown>;
}

interface MigrateArgs {
  worktreePath: string;
  recipe: RunRecipe;
  runCwd: string;
}

interface Finding {
  kind: string;
  severity: string;
  message: string;
  recovery?: string;
  requiresAck?: boolean;
  destructive?: string[];
  exitCode?: number | null;
  exitSignal?: string | null;
  logFile?: string | null;
  logTail?: string;
}

interface ProvisionSeams {
  ensureWorktree: (a: { repoRoot: string; pr?: number | null; branch?: string | null }) => Promise<{ path: string; created: boolean; reused: boolean }>;
  assertNotPrimary: (a: { worktreePath: string; repoRoot: string }) => { ok: boolean; message?: string; mainWorktreePath?: string | null };
  pinPrHead?: (a: { worktreePath: string; repoRoot: string; pr?: number | null }) => Promise<{ ok: boolean; sha?: string | null; detail?: string }>;
  detectDepDelta: (a: { repoRoot: string; worktreePath: string }) => Promise<{ changed: boolean; detail: string }>;
  installDeps: (a: { worktreePath: string }) => Promise<{ ok: boolean; detail: string }>;
  resolveRunRecipe: (worktreePath: string) => Promise<RunRecipe | null>;
  refuseRecipe?: (recipe: RunRecipe) => { stopReason: string; kind: string; message: string; recovery: string } | null;
  inspectMigrations: (a: MigrateArgs) => Promise<{ pending: string[]; destructive: string[]; detail: string }>;
  applyMigrations: (a: MigrateArgs) => Promise<{ ok: boolean; applied: number; detail: string }>;
  bootApp: (a: MigrateArgs & { pr?: number | null }) => Promise<BootResult>;
  probe: (url: string) => Promise<boolean>;
  probeTimeout?: (ms: number) => ClearablePromise<unknown>;
  delay?: (ms: number) => ClearablePromise<unknown>;
  now?: () => number;
  log?: (msg: string) => void;
}

/**
 * Run the provision+boot sequence.
 *
 * @param {object} input
 * @param {string} input.repoRoot - Absolute path to the primary checkout.
 * @param {number} [input.pr] - PR number whose head is provisioned.
 * @param {string} [input.branch] - Branch to check out (default: pr-<n>). A call
 *   without `pr` targets the head of this branch.
 * @param {boolean} [input.ackDestructiveMigration] - Explicit ack unblocking a
 *   destructive/blocked migration. Fail-closed: absent means "not acknowledged".
 * @param {object} seams - Injected IO (all required except clock/log defaults).
 * @param {(a:{repoRoot:string,pr?:number,branch?:string})=>Promise<{path:string,created:boolean,reused:boolean}>} seams.ensureWorktree
 * @param {(a:{worktreePath:string,repoRoot:string})=>{ok:boolean,message?:string,mainWorktreePath?:string|null}} seams.assertNotPrimary
 * @param {(a:{worktreePath:string,repoRoot:string,pr?:number})=>Promise<{ok:boolean,sha?:string|null,detail?:string}>} [seams.pinPrHead] -
 *   Pin the worktree to the PR head (to the branch head for a call without `pr`)
 *   and report the resolved SHA. Optional only
 *   for back-compat: omitting it leaves the ref UNVERIFIED and is logged as such.
 *   Runs after the primary-checkout guard, never before.
 * @param {(a:{repoRoot:string,worktreePath:string})=>Promise<{changed:boolean,detail:string}>} seams.detectDepDelta
 * @param {(a:{worktreePath:string})=>Promise<{ok:boolean,detail:string}>} seams.installDeps
 * @param {(worktreePath:string)=>Promise<object|null>} seams.resolveRunRecipe
 * @param {(recipe:object)=>({stopReason:string,kind:string,message:string,recovery:string}|null)} [seams.refuseRecipe] -
 *   Caller policy on the resolved recipe; a non-null result stops before migrate and boot.
 * @param {(a:{worktreePath:string,recipe:object,runCwd:string})=>Promise<{pending:string[],destructive:string[],detail:string}>} seams.inspectMigrations — MUST run in `runCwd` (the guard-validated absolute cwd), never re-derive it
 * @param {(a:{worktreePath:string,recipe:object,runCwd:string})=>Promise<{ok:boolean,applied:number,detail:string}>} seams.applyMigrations — MUST run in `runCwd`
 * @param {(a:{worktreePath:string,recipe:object,runCwd:string,pr?:number})=>Promise<{pid:number|null,detail:string,logFile?:string,exited?:()=>({code:number|null,signal:string|null}|null),logTail?:()=>string,onExit?:Promise<unknown>}>} seams.bootApp — MUST run in `runCwd`.
 *   Optional `exited()`/`logTail()`/`logFile`: when `exited()` returns a value after a
 *   failed probe, the poll stops at once with a `boot-exited` finding (exit code/signal + log tail).
 * @param {(url:string)=>Promise<boolean>} seams.probe
 * @param {(ms:number)=>Promise<false> & {clear?:()=>void}} [seams.probeTimeout] -
 *   Per-attempt cap: resolves false once `ms` elapses, so a hung probe can't
 *   outlive the budget. May expose `clear()`; the poll calls it after each race
 *   resolves so a pending timer is cancelled rather than left to fire.
 * @param {(ms:number)=>Promise<void>} [seams.delay]
 * @param {()=>number} [seams.now]
 * @param {(msg:string)=>void} [seams.log]
 * @returns {Promise<object>} A result envelope (see fields assembled below).
 */
export async function provisionAndBoot(
  { repoRoot, pr, branch, ackDestructiveMigration = false }: { repoRoot: string; pr?: number | null; branch?: string | null; ackDestructiveMigration?: boolean },
  {
    ensureWorktree,
    assertNotPrimary,
    pinPrHead,
    detectDepDelta,
    installDeps,
    resolveRunRecipe,
    refuseRecipe,
    inspectMigrations,
    applyMigrations,
    bootApp,
    probe,
    probeTimeout = (ms: number) => {
      let t: ReturnType<typeof setTimeout>;
      const p = (new Promise<false>((resolve) => {
        t = setTimeout(() => resolve(false), ms);
        // `clear` is assigned below.
      })) as ClearablePromise<false>;
      // Self-clearing: the poll calls clear() after the race resolves, so a
      // still-pending timer is cancelled outright (never left to fire, never
      // holds the process open) — bounding any injected probe seam.
      p.clear = () => clearTimeout(t);
      return p;
    },
    delay = (ms: number) => {
      let t: ReturnType<typeof setTimeout>;
      // `clear` is assigned on the next line.
      const p = (new Promise<void>((r) => { t = setTimeout(r, ms); })) as ClearablePromise<void>;
      p.clear = () => clearTimeout(t);
      return p;
    },
    now = () => Date.now(),
    log = () => {},
  // The default only keeps the destructure safe; a caller passes the required seams.
  }: ProvisionSeams = {} as ProvisionSeams,
) {
  const logs: string[] = [];
  const findings: Finding[] = [];
  const record = (msg: string) => {
    logs.push(msg);
    log(msg);
  };
  let headSha: string | null = null;
  const targetKind = pr ? "PR" : "branch";
  const targetLabel = pr ? `PR #${pr}` : `branch ${branch}`;
  const base = () => ({ pr: pr ?? null, branch: branch ?? null, headSha, findings, logs });
  const stop = (stopReason: string, finding: Finding | null, extra: object = {}) => {
    if (finding) findings.push(finding);
    record(`STOP: ${stopReason}`);
    return { ok: false, stopped: true, stopReason, ...base(), ...extra };
  };

  // 1. Create-or-reuse the PR worktree (ensureWorktree fetches + provisions).
  const wt = await ensureWorktree({ repoRoot, pr, branch });
  const worktreePath = wt.path;
  record(`worktree ${wt.created ? "created" : "reused"}: ${worktreePath}`);

  // 2. Fail closed if that path is the primary checkout — never operate there.
  const guard = assertNotPrimary({ worktreePath, repoRoot });
  if (!guard.ok) {
    return stop(
      "worktree guard: refusing to operate in the primary checkout",
      { kind: "worktree-guard", severity: MUST_FIX, message: guard.message ?? "resolved worktree is the primary checkout" },
      { worktreePath },
    );
  }

  // 2b. Pin the worktree to the PR head, AFTER the primary-checkout guard above
  //     (this checks out a ref, so it must never run in the primary checkout).
  //     ensureWorktree resolves `branch` against what already exists, so the
  //     default `pr-<n>` lands wherever that name happens to point — the base
  //     branch when no remote carries it, and a same-named remote branch that
  //     is not this PR's head when one does. A fork PR's head branch is on no
  //     candidate remote at all. Reviewing the wrong commit still reports
  //     ok:true, so pin the head explicitly and record the resolved SHA.
  if (pinPrHead) {
    const pin = await pinPrHead({ worktreePath, repoRoot, pr });
    if (!pin?.ok) {
      return stop(
        `cannot pin ${targetKind} head: ${pin?.detail ?? "unknown failure"}`,
        {
          kind: "pr-head-unpinned",
          severity: MUST_FIX,
          message: `the worktree could not be pinned to ${targetLabel}'s head, so it cannot be reviewed as that ${targetKind}: ${pin?.detail ?? "unknown failure"}`,
        },
        { worktreePath },
      );
    }
    headSha = pin.sha ?? null;
    record(`worktree pinned to ${targetKind} head ${headSha ?? "(sha unknown)"}${pin.detail ? ` (${pin.detail})` : ""}`);
  } else {
    // Never silent: a caller without the seam gets an unverified ref, which is
    // exactly the failure mode this step exists to close.
    record("WARNING: PR head not pinned (no pinPrHead seam) — worktree ref is UNVERIFIED");
  }

  // The recipe is read before the install, so broken branch settings stop before it.
  let recipe: RunRecipe | null;
  try {
    recipe = await resolveRunRecipe(worktreePath);
  } catch (error) {
    if ((error as { code?: string }).code !== "config_load_failed") throw error;
    const { message, recovery } = error as Error & { recovery?: string };
    return stop("the branch's settings file is broken", { kind: "run-recipe-unreadable", severity: MUST_FIX, message, recovery }, { worktreePath, recovery });
  }

  // 3. Install only the dependency-lock delta vs. the primary checkout. No delta
  //    => deps are shared; installing anything would be a blind re-install.
  const delta = await detectDepDelta({ repoRoot, worktreePath });
  let depInstall = { installed: false, detail: delta.detail };
  if (delta.changed) {
    record(`dependency-lock delta detected (${delta.detail}); installing branch deps`);
    const inst = await installDeps({ worktreePath });
    depInstall = { installed: inst.ok, detail: inst.detail };
    record(`dependency install ${inst.ok ? "ok" : "FAILED"}: ${inst.detail}`);
    if (!inst.ok) {
      const recovery = `read depInstall.detail, fix the cause in the worktree ${worktreePath}, remove that worktree's own node_modules so that the re-run installs again, then re-run provision with a new --out path; when the detail holds ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY, set CI=true in the environment of that re-run, so pnpm replaces the isolated worktree's own node_modules without a prompt`;
      return stop(
        "dependency install failed",
        { kind: "dep-install", severity: MUST_FIX, message: inst.detail, recovery },
        { worktreePath, depInstall, recovery },
      );
    }
  } else {
    record(`dependency install skipped: no lock delta vs primary checkout (${delta.detail})`);
  }

  // 4. A run recipe is required before migrate/boot (no app guessed).
  if (!recipe) {
    return stop(
      "no run recipe: the branch declares no uiReview.run recipe (cannot boot the app)",
      { kind: "run-recipe-missing", severity: MUST_FIX, message: "declare uiReview.run.command + readyUrl in .devloops" },
      { worktreePath, depInstall },
    );
  }

  const refusal = refuseRecipe?.(recipe);
  if (refusal) {
    const { stopReason, kind, message, recovery } = refusal;
    return stop(stopReason, { kind, severity: MUST_FIX, message, recovery }, { worktreePath, depInstall, recovery });
  }

  // 4b. Resolve + validate the run recipe's cwd ONCE, here — the single source
  //     of cwd truth. The recipe's cwd is worktree-relative; a recipe that
  //     escapes the worktree (e.g. cwd "../..") would run migrate/boot in
  //     another checkout, so fail closed unless the resolved cwd stays inside
  //     the provisioned tree. The validated ABSOLUTE path (`runCwd`) is what the
  //     migrate/boot seams execute in — they consume it verbatim and never
  //     re-derive it, so the guarded path and the executed path cannot drift.
  let runCwd = worktreePath;
  if (recipe.cwd) {
    const resolvedCwd = path.resolve(worktreePath, recipe.cwd);
    const insideWorktree = resolvedCwd === worktreePath || resolvedCwd.startsWith(worktreePath + path.sep);
    if (!insideWorktree) {
      return stop(
        "run recipe cwd escapes the provisioned worktree",
        { kind: "cwd-traversal", severity: MUST_FIX, message: `uiReview.run.cwd (${recipe.cwd}) resolves outside the worktree: ${resolvedCwd}` },
        { worktreePath, depInstall },
      );
    }
    runCwd = resolvedCwd;
  }

  // 4c. An app from an earlier run may still hold readyUrl. It would answer the
  //     ready poll before the new process exits on the busy port and give a false
  //     ready, so refuse. A false, thrown or timed-out probe continues.
  const preTimeout = probeTimeout(recipe.readyTimeoutMs);
  let inUse = false;
  let preOutcome = "free";
  try {
    const answer = await Promise.race([Promise.resolve(probe(recipe.readyUrl)), preTimeout.then(() => "timeout")]);
    inUse = answer === true;
    preOutcome = inUse ? "in use" : answer === "timeout" ? `timed out after ${recipe.readyTimeoutMs}ms` : "free";
  } catch {
    inUse = false;
    preOutcome = "threw";
  } finally {
    preTimeout.clear?.();
  }
  record(`pre-boot probe of ${recipe.readyUrl}: ${preOutcome}${inUse ? "" : "; continuing to boot"}`);
  if (inUse) {
    const recovery = `run loop ui-review-teardown --repo-root <p> --provision-result <earlier provision --out file> only while that file still holds the earlier boot pid, then re-run provision with a new --out path (every provision run needs a --out path no earlier run used, because a run on a reused path overwrites the earlier result; this stop result has no boot pid); when the earlier --out file was overwritten by this stop result or no earlier result file exists, stop the process that serves ${recipe.readyUrl}`;
    return stop(
      `readyUrl ${recipe.readyUrl} already answers; an earlier app still holds it`,
      {
        kind: "ready-url-in-use",
        severity: MUST_FIX,
        message: `${recipe.readyUrl} already answers before boot; a new app would fail with EADDRINUSE while the probe reports ready`,
        recovery,
      },
      { worktreePath, depInstall, recovery },
    );
  }

  // 5. Dev-DB migrations. A destructive/blocked migration fails closed to a
  //    finding requiring explicit ack; nothing is applied until acknowledged.
  let migrations: { pending: number; applied: number; destructive: string[]; detail: string } = { pending: 0, applied: 0, destructive: [], detail: "no migrate recipe" };
  if (recipe.migrate) {
    const mig = await inspectMigrations({ worktreePath, recipe, runCwd });
    record(`migration status: ${mig.pending.length} pending, ${mig.destructive.length} destructive (${mig.detail})`);
    if (mig.destructive.length > 0 && !ackDestructiveMigration) {
      return stop(
        "destructive migration requires explicit acknowledgement",
        {
          kind: "destructive-migration",
          severity: MUST_FIX,
          requiresAck: true,
          message: `${mig.destructive.length} destructive migration(s) blocked pending ack`,
          destructive: mig.destructive,
        },
        { worktreePath, depInstall, migrations: { pending: mig.pending.length, applied: 0, destructive: mig.destructive, detail: mig.detail } },
      );
    }
    if (mig.pending.length > 0) {
      if (mig.destructive.length > 0) {
        record(`destructive migration(s) acknowledged; applying ${mig.pending.length} pending migration(s)`);
      }
      const applied = await applyMigrations({ worktreePath, recipe, runCwd });
      if (!applied.ok) {
        return stop(
          "migration apply failed",
          { kind: "migration-apply", severity: MUST_FIX, message: applied.detail },
          { worktreePath, depInstall, migrations: { pending: mig.pending.length, applied: 0, destructive: mig.destructive, detail: applied.detail } },
        );
      }
      migrations = { pending: mig.pending.length, applied: applied.applied, destructive: mig.destructive, detail: applied.detail };
      record(`migrations applied: ${applied.applied} (${applied.detail})`);
    } else {
      migrations = { pending: 0, applied: 0, destructive: mig.destructive, detail: "no pending migrations" };
      record("no pending migrations");
    }
  } else {
    record("migrations skipped: branch declares no migrate recipe");
  }

  // 6. Boot the app, then poll the readiness probe against an explicit deadline.
  const boot = await bootApp({ worktreePath, recipe, runCwd, pr });
  record(`app booting (pid ${boot.pid ?? "n/a"}): ${boot.detail}`);

  const timeoutMs = recipe.readyTimeoutMs;
  const intervalMs = recipe.readyIntervalMs;
  const deadline = now() + timeoutMs;
  let ready = false;
  let attempts = 0;
  let exitInfo = null;
  const EXITED = Symbol("boot-exited");
  // Optional onExit interrupts a pending probe or interval wait the moment the boot dies.
  const exitP = boot.onExit ? Promise.resolve(boot.onExit).then(() => EXITED, () => EXITED) : new Promise(() => {});
  // Bounded poll (never a fixed sleep): probe, then wait one interval, until the
  // deadline. The injected clock/delay make the timeout deterministic in tests.
  while (now() <= deadline) {
    attempts += 1;
    // Fail closed: a probe that throws/rejects counts as "not ready yet" so the
    // deadline path produces the clean boot-timeout stop instead of crashing.
    // Bound each attempt by the remaining budget (raced against probeTimeout) so
    // a slow/hung probe can't exceed the deadline or block forever — a per-attempt
    // timeout is just "not ready yet", keeping boot-timeout deterministic.
    let probeOk = false;
    const timeout = probeTimeout(Math.max(0, deadline - now()));
    try {
      probeOk = (await Promise.race([Promise.resolve(probe(recipe.readyUrl)), timeout, exitP])) === true;
    } catch {
      probeOk = false;
    } finally {
      timeout.clear?.(); // cancel the pending per-attempt timer once the race is decided
    }
    // Early exit first: a boot process that already died can never become ready (a 2xx
    // may come from another app owning readyUrl), so stop now with its exit status
    // and output tail instead of accepting the probe or waiting out the deadline.
    const exit = boot.exited?.();
    if (exit) {
      exitInfo = exit;
      break;
    }
    if (probeOk) {
      ready = true;
      break;
    }
    if (now() + intervalMs > deadline) break; // would overshoot the deadline
    const wait = delay(intervalMs);
    try {
      await Promise.race([wait, exitP]);
    } finally {
      wait?.clear?.();
    }
  }

  // A late exit (after the last probe, before the deadline break) is still an exit.
  if (!ready && !exitInfo) exitInfo = boot.exited?.() ?? null;

  const bootResult: Record<string, unknown> = { pid: boot.pid ?? null, ready, attempts, readyUrl: recipe.readyUrl, timeoutMs, intervalMs };
  if (boot.logFile) bootResult.logFile = boot.logFile;
  if (!ready && exitInfo) {
    const code = exitInfo.code ?? null;
    const signal = exitInfo.signal ?? null;
    const tail = boot.logTail?.() ?? "";
    bootResult.exitCode = code;
    bootResult.exitSignal = signal;
    const how = code !== null ? `code ${code}` : `signal ${signal}`;
    record(`boot process exited early (${how}) after ${attempts} probe attempt(s)`);
    return stop(
      `boot command exited early (${how}) before the app became ready`,
      {
        kind: "boot-exited",
        severity: MUST_FIX,
        message: `boot command exited (${how}) before ${recipe.readyUrl} became ready${boot.logFile ? `; log: ${boot.logFile}` : ""}\n${tail}`.trimEnd(),
        exitCode: code,
        exitSignal: signal,
        logFile: boot.logFile ?? null,
        logTail: tail,
      },
      { worktreePath, depInstall, migrations, boot: bootResult },
    );
  }
  if (!ready) {
    record(`boot timeout: not ready after ${timeoutMs}ms (${attempts} probe attempt(s)) at ${recipe.readyUrl}`);
    return stop(
      `readiness probe timed out after ${timeoutMs}ms (${attempts} attempt(s) at ${recipe.readyUrl})`,
      { kind: "boot-timeout", severity: MUST_FIX, message: `app never became ready within ${timeoutMs}ms` },
      { worktreePath, depInstall, migrations, boot: bootResult },
    );
  }

  record(`app ready after ${attempts} probe attempt(s) at ${recipe.readyUrl}`);
  return {
    ok: true,
    stopped: false,
    stopReason: null,
    worktreePath,
    created: wt.created,
    reused: wt.reused,
    depInstall,
    migrations,
    boot: bootResult,
    ...base(),
  };
}
