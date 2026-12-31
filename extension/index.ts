import { executeDevLoopsCommand, inspectResultSeverity } from '../lib/dev-loops-core.mts';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createExtensionCoreRuntime } from './checks.ts';
import { createPostMergeUpdateHook } from './post-merge-update.ts';
import { createPiExtensionAdapter, type ExtensionAPI } from './pi-extension-adapter.ts';
import { loadSettingsForReport } from '@dev-loops/core/config';
import { resolveRoleModel } from '@dev-loops/core/config/role-routing';
import { NATIVE_PI_CHILD_MARKER } from '@dev-loops/core/loop/run-context';
import { commandNamesMergeScript, DEVLOOPS_CONFIG_VARIANTS } from '@dev-loops/core/loop/bash-command-classify';
import { decideSubagentHarnessCliDeny } from '@dev-loops/core/loop/bash-gate-decisions';
import {
  checkLaunchedAgent,
  decideApprovalDirDeny,
  holdsRawMerge,
  normalizeMaxSubagentDepth,
  rawMergeDenial,
  readSubagentLaunch,
  subagentDepthRefusal,
} from './tool-call-policy.ts';
import { ASK_APPROVAL_RECOVERY, commandNamesApprovalDir, isApprovalPath, writeMergeOwnerGrant } from '@dev-loops/core/github/ask-merge-approval';
import {
  createChildRoleGateRegistrar,
  loadRegisterRequiredChildExtensions,
} from './required-child-extensions.ts';
import {
  buildEntrypointLines,
  buildHelpLines,
  buildInspectLines,
  buildInspectNotification,
  buildNotificationMessage,
  buildWidgetLines,
  type DevLoopsAction,
  type InspectAction,
} from './presentation.ts';

type ExtensionRuntimeOverrides = NonNullable<Parameters<typeof createExtensionCoreRuntime>[1]> & {
  postMergeUpdateHook?: ReturnType<typeof createPostMergeUpdateHook>;
  /** Test seam: override the `pi-subagents` required-child-extension loader. */
  loadRegisterRequiredChildExtensions?: typeof loadRegisterRequiredChildExtensions;
  /** Test seam: the env that locates the approval directory. The real `process.env` ignores the directory override. */
  approvalEnv?: NodeJS.ProcessEnv;
};

// Managed: the nearest directory with a `.git` entry holds a `.devloops` config. File system only, no git process.
function inManagedCheckout(cwd: string): boolean {
  for (let dir = realpathSync(cwd); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return DEVLOOPS_CONFIG_VARIANTS.some((variant) => existsSync(path.join(dir, `.devloops${variant}`)));
    if (dir === path.dirname(dir)) return false;
  }
}

const STATUS_KEY = 'dev-loops';
const WIDGET_KEY = 'dev-loops.setup';

async function readConfiguredSubagentDepth(pi: ExtensionAPI): Promise<number | undefined> {
  try {
    // Follow Pi's registered subagent tool, not the launch cwd or another installed copy.
    const sourcePath = pi.getAllTools?.().find((tool) => tool.name === 'subagent')?.sourceInfo?.path;
    if (!sourcePath || !path.isAbsolute(sourcePath)) return undefined;
    // An explicit Pi extension path can point inside the package (e.g. bundle/index.js).
    for (let dir = path.dirname(realpathSync(sourcePath)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const manifest = path.join(dir, 'package.json');
      if (!existsSync(manifest)) continue;
      if (JSON.parse(readFileSync(manifest, 'utf8')).name !== 'pi-subagents') return undefined;
      // pi-subagents does not export its config loader publicly; this private path may move.
      const { loadConfig } = await import(pathToFileURL(path.join(dir, 'src', 'extension', 'config.js')).href);
      return normalizeMaxSubagentDepth(loadConfig().maxSubagentDepth);
    }
  } catch {
    // Unavailable registration, loader, or config cannot establish a configured ceiling.
    return undefined;
  }
}

async function devLoopDepthRefusal(pi: ExtensionAPI): Promise<string | undefined> {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const agentDir = process.env.PI_CODING_AGENT_DIR?.replace(/^~(?:[/\\]|$)/, () => home + path.sep) || path.join(home, '.pi', 'agent');
  const configPath = path.join(agentDir, 'extensions', 'subagent', 'config.json');
  // Mirror the top-level branch of pi-subagents resolveCurrentMaxSubagentDepth. The hook
  // reads the live config file; a Pi restart is still needed for pi-subagents to load it.
  const configuredDepth = normalizeMaxSubagentDepth(process.env.PI_SUBAGENT_MAX_DEPTH)
    ?? await readConfiguredSubagentDepth(pi);
  return subagentDepthRefusal(configuredDepth, configPath, 'PI_SUBAGENT_MAX_DEPTH');
}

// `syncPackagedAgents` remaps the harness-neutral `tools:` frontmatter to Pi
// builtins at session-start sync time (#1583); the pure transform + IO live in
// a dedicated module so they stay testable offline. Import for local use AND
// re-export so tests can reach the same binding the session_start handler calls.
import { checkAgentSetRendered, findProjectRoot, isDevLoopsAgentsCheckout, renderProjectAgents, syncPackagedAgents } from './sync-packaged-agents.ts';
export { syncPackagedAgents };
import { decidePiToolCall, isReadOnlyPiRole, resolvePiRole } from './readonly-role-gate.ts';

// The calling session's own role for one handler call: resolved from its system prompt, with the
// session id scoping the untagged native-async-child fail-closed row (readonly-role-gate.ts).
const resolveSessionRole = (ctx: { getSystemPrompt?: () => string; getSessionId?: () => string }) =>
  resolvePiRole({ systemPrompt: ctx?.getSystemPrompt?.(), sessionId: ctx?.getSessionId?.() });

async function dispatchDevLoopIntent(ctx: { sendUserMessage?: (message: string) => unknown }, intent: string) {
  await ctx.sendUserMessage?.(`/skill:dev-loop ${intent}`);
}

export default function (pi: ExtensionAPI, runtimeOverrides: ExtensionRuntimeOverrides = {}) {
  // Dispatch pointers and templates name dev-loops-run, and Pi puts no package bin on PATH.
  const launcherDir = fileURLToPath(new URL('../.claude/bin', import.meta.url));
  process.env.PATH = [launcherDir, ...(process.env.PATH ?? '').split(path.delimiter).filter((dir) => dir && dir !== launcherDir)].join(path.delimiter);
  // The adapter keeps shared commands harness-neutral and exposes the Pi model catalogue.
  const adapter = createPiExtensionAdapter(pi);
  const postMergeUpdateHook = runtimeOverrides.postMergeUpdateHook ?? createPostMergeUpdateHook({ exec: adapter.exec });
  // A foreground (`async: false`) child never loads ambient extensions, so the read-only
  // role gate stayed inert in dispatched judge/reviewer children. Register the extension
  // itself as a required child extension so every child loads it; see
  // skills/docs/cross-harness-regression-contract.md "Read-only role enforcement on Pi".
  const childRoleGate = createChildRoleGateRegistrar({
    // This module is the extension entry (`pi.extensions`), so its own URL is the path a
    // child must load to run the same `tool_call` handler.
    extensionPath: fileURLToPath(import.meta.url),
    load: runtimeOverrides.loadRegisterRequiredChildExtensions ?? loadRegisterRequiredChildExtensions,
  });

  adapter.on('session_start', async (_event, ctx) => {
    postMergeUpdateHook.onSessionStart();
    try {
      const projectRoot = ctx.cwd ? findProjectRoot(ctx.cwd) : undefined;
      const devLoopsCheckout = !!projectRoot && isDevLoopsAgentsCheckout(projectRoot);
      // The unpinned project sync would strip provisioned `model:` pins in a dev-loops checkout; render there instead.
      syncPackagedAgents({ projectRoot: devLoopsCheckout ? undefined : projectRoot });
      // A fresh dev-loops clone has no `.pi/agents`; render it from the checkout's own agents/ (decision record 0173).
      if (projectRoot && devLoopsCheckout) {
        // Same pinned-model resolution as provisioning; an invalid config pins nothing; children inherit.
        // Report read: a broken settings file must not stop the session that repairs it.
        const { config, errors } = await loadSettingsForReport({ repoRoot: projectRoot });
        const safeConfig = errors && errors.length > 0 ? null : config;
        renderProjectAgents(projectRoot, path.join(projectRoot, 'agents'), (role: string) => resolveRoleModel(safeConfig, { role, harness: 'pi' }));
      }
    } catch {
      // Best-effort agent sync — do not break session start
    }
    try {
      await childRoleGate.register(ctx.getSessionId?.());
    } catch {
      // Best-effort child-extension registration — never break session start
    }
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  adapter.on('session_shutdown', () => {
    childRoleGate.disposeAll();
  });

  // Read-only role enforcement on Pi (cross-harness-regression-contract.md): block shell for
  // read-only roles; Pi honours `{ block, reason }` from `tool_call`.
  adapter.on('tool_call', async (event, ctx) => {
    const { toolName, input } = event as { toolName?: string; input?: { command?: unknown; path?: unknown } };
    const launch = ctx.cwd ? readSubagentLaunch(toolName, input) : null;
    if (launch) {
      if (launch.fresh && process.env[NATIVE_PI_CHILD_MARKER] !== '1' && launch.agent === 'dev-loop') {
        const reason = await devLoopDepthRefusal(pi);
        if (reason) return { block: true, reason };
      }
      if (launch.checked) {
        const discoveryCwd = !launch.placed && launch.launchCwd ? path.resolve(ctx.cwd, launch.launchCwd) : ctx.cwd;
        const reason = checkAgentSetRendered(discoveryCwd, undefined, launch.selected ? {
          name: launch.selected,
          only: !launch.direct,
          check: (agent) => checkLaunchedAgent(agent, {
            offered: new Set(pi.getAllTools().map(({ name }) => name)),
            requestedModel: launch.model,
            hasAvailableModel: (reference) => ctx.hasAvailableModel(reference),
          }),
        } : undefined);
        if (reason) return { block: true, reason };
      }
    }
    const role = resolveSessionRole(ctx);
    const approvalEnv = runtimeOverrides.approvalEnv ?? process.env;
    if (role !== null) {
      const denied = decideApprovalDirDeny(toolName, input, {
        cwd: ctx.cwd ?? process.cwd(),
        home: homedir(),
        namesDir: (text) => commandNamesApprovalDir(text, approvalEnv),
        isApprovalPath: (target) => isApprovalPath(target, approvalEnv),
        recovery: ASK_APPROVAL_RECOVERY,
      });
      if (denied) return denied;
      const harnessCli = (toolName === 'bash' || toolName === 'powershell') && typeof input?.command === 'string' && decideSubagentHarnessCliDeny({ command: input.command, role });
      if (harnessCli) return { block: true, reason: harnessCli.reason };
    }
    // Read-only roles stay under decidePiToolCall alone. This runs before the grant write, so a blocked call leaves no grant.
    if ((toolName === 'bash' || toolName === 'powershell') && !isReadOnlyPiRole(role) && typeof input?.command === 'string'
      && holdsRawMerge(input.command) && inManagedCheckout(ctx.cwd ?? process.cwd())) {
      return rawMergeDenial();
    }
    // merge_owner_required: only an untagged main session gets the one-use grant the merge wrapper consumes.
    if (toolName === 'bash' && role === null && typeof input?.command === 'string' && commandNamesMergeScript(input.command)) {
      // A write error leaves the decision unchanged; the wrapper then refuses with its recovery.
      try { writeMergeOwnerGrant(input.command, approvalEnv); } catch {}
    }
    return decidePiToolCall({ toolName, input, agentType: role });
  });

  // A read-only child must never run the mutation-capable post-merge hooks: `isMergeCapableCommand`
  // splits shell segments without quote awareness, so a reviewer's allowed read form such as
  // `grep '; gh pr merge 42 ;' README.md` is misread as a merge and would queue post-merge updates,
  // main-checkout sync and cleanup even though no merge ran. The `tool_call` gate already denies a
  // read-only session any real merge, so these hooks have nothing legitimate to do there.
  const readOnlySession = (ctx: { getSystemPrompt?: () => string; getSessionId?: () => string }) =>
    isReadOnlyPiRole(resolveSessionRole(ctx));

  adapter.on('tool_result', async (event, ctx) => {
    if (readOnlySession(ctx)) return;
    await postMergeUpdateHook.onToolResult(event, ctx);
  });

  adapter.on('user_bash', async (event, ctx) => {
    if (readOnlySession(ctx)) return undefined;
    return postMergeUpdateHook.onUserBash(event, ctx);
  });

  adapter.on('agent_end', async (event, ctx) => {
    if (readOnlySession(ctx)) return;
    await postMergeUpdateHook.onAgentEnd(event, ctx);
  });

  adapter.registerCommand('dev-loops', {
    description: 'Run a dev-loop entrypoint or manage readiness: /dev-loops [start <issue>|auto <issue>|continue [issue|pr]|start-spike <question>|info <issue|pr>|status|doctor|gates|hide|inspect ...]',
    handler: async (args, ctx) => {
      const result = await executeDevLoopsCommand({
        input: args,
        surface: 'extension',
        runtime: createExtensionCoreRuntime(adapter, runtimeOverrides),
      });

      switch (result.kind) {
        case 'hide':
          ctx.ui.setWidget(WIDGET_KEY, undefined);
          ctx.ui.notify('dev-loops widget hidden', 'info');
          return;
        case 'help':
          ctx.ui.setWidget(WIDGET_KEY, buildHelpLines(), { placement: 'belowEditor' });
          ctx.ui.notify('dev-loops help', 'info');
          return;
        case 'entrypoint':
          ctx.ui.setWidget(WIDGET_KEY, buildEntrypointLines(result.action, result.intent), { placement: 'belowEditor' });
          await dispatchDevLoopIntent(ctx, result.intent);
          ctx.ui.notify(`dev-loops ${result.action}: ${result.intent}`, 'info');
          return;
        case 'start_spike':
          ctx.ui.setWidget(WIDGET_KEY, buildEntrypointLines('start-spike', result.intent), { placement: 'belowEditor' });
          await dispatchDevLoopIntent(ctx, result.intent);
          ctx.ui.notify(`dev-loops start-spike: ${result.intent}`, 'info');
          return;
        case 'checks':
          ctx.ui.setWidget(WIDGET_KEY, buildWidgetLines(result.action as Extract<DevLoopsAction, 'doctor' | 'status'>, result.checks), {
            placement: 'belowEditor',
          });
          ctx.ui.notify(buildNotificationMessage(result.action as Extract<DevLoopsAction, 'doctor' | 'status'>, result.checks), 'info');
          return;
        case 'gates':
          ctx.ui.notify('Gate angles printed to console. Run `dev-loops gates` in a terminal to see review prompts.', 'info');
          return;
        case 'inspect_result': {
          // Severity is shared with the CLI surface so both classify identically.
          const notificationLevel = inspectResultSeverity(result);
          ctx.ui.setWidget(WIDGET_KEY, buildInspectLines(result.action as InspectAction, result), {
            placement: 'belowEditor',
          });
          ctx.ui.notify(buildInspectNotification(result.action as InspectAction, result.state), notificationLevel);
          return;
        }
        case 'malformed':
          ctx.ui.setWidget(WIDGET_KEY, [result.message, ...buildHelpLines()], { placement: 'belowEditor' });
          ctx.ui.notify(`dev-loops ${result.usageAction ?? 'help'}: invalid arguments`, 'error');
          return;
        case 'unsupported': {
          const message = result.message || 'This command is not supported here.';
          ctx.ui.setWidget(WIDGET_KEY, [message, ...buildHelpLines()], { placement: 'belowEditor' });
          ctx.ui.notify(message, 'error');
          return;
        }
        default: {
          const exhaustiveCheck: never = result;
          throw new Error(`Unhandled extension result: ${JSON.stringify(exhaustiveCheck)}`);
        }
      }
    },
  });
}
