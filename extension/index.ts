import { executeDevLoopsCommand, inspectResultSeverity } from '../lib/dev-loops-core.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExtensionCoreRuntime } from './checks.ts';
import { createPostMergeUpdateHook } from './post-merge-update.ts';
import { createPiExtensionAdapter, type ExtensionAPI } from './pi-extension-adapter.ts';
import { loadDevLoopConfig, resolveRoleModel } from '@dev-loops/core/config';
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
};

const STATUS_KEY = 'dev-loops';
const WIDGET_KEY = 'dev-loops.setup';

// pi-subagents ceilings the gate round depends on: the round runs dev-loop -> fresh-context gate
// coordinator -> reviewers, so the top-level process needs a nesting depth of 3. Both knobs are
// read when pi-subagents registers its extension, so raising one needs a pi restart.
const MIN_GATE_ROUND_SUBAGENT_DEPTH = 3;
const DEFAULT_SUBAGENT_MAX_DEPTH = 2;
const SUBAGENT_MAX_DEPTH_ENV = 'PI_SUBAGENT_MAX_DEPTH';
const CODING_AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';
const SUBAGENT_CONFIG_SUBPATH = path.join('extensions', 'subagent', 'config.json');
/** The two launch targets the depth preflight owns: the bare and the plugin-namespaced `dev-loop`. */
const OWNED_DEV_LOOP_LAUNCH_TARGETS = new Set(['dev-loop', 'dev-loops:dev-loop']);

/** pi-subagents' own non-negative-integer parse of a depth value; anything else is unset. */
function parseSubagentDepth(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** The agent dir pi-subagents resolves its `config.json` under, mirroring its `getAgentDir()`. */
function piAgentDir(env: NodeJS.ProcessEnv): string {
  const configured = env[CODING_AGENT_DIR_ENV];
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (configured === '~') return home;
  if (configured?.startsWith('~/') || configured?.startsWith('~\\')) return path.join(home, configured.slice(2));
  return configured || path.join(home, '.pi', 'agent');
}

/** `maxSubagentDepth` from the pi-subagents config file; unreadable or malformed yields undefined. */
function configuredSubagentDepth(configPath: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parseSubagentDepth((parsed as { maxSubagentDepth?: unknown }).maxSubagentDepth);
  } catch {
    return undefined;
  }
}

/**
 * Refuse a `dev-loop` launch whose effective nesting ceiling forbids the gate round.
 * Only the two owned launch targets count, after trimming outer whitespace: the bare `dev-loop`
 * and the plugin-namespaced `dev-loops:dev-loop`. No namespace is stripped, so another plugin's
 * agent such as `another-plugin:dev-loop`, and every other role, is never refused here.
 * Only the top-level process's ceiling is load-bearing: pi-subagents clamps a child's value with
 * `Math.min(parent, agent)` and a child reads its parent's runtime value, so only a child session
 * is exempt — established by caller-local evidence: the shared native-async markers and the
 * `active_agent` tag pi-subagents writes into the calling session's own system prompt.
 * pi-subagents sets the child flag in-process, so the bare flag, and a parent marker that names
 * another child's session, would exempt every session in the process. The hook reads the current
 * values, so a config edit without a pi restart passes here and still fails closed at the round's
 * fan-out.
 */
function subagentDepthRefusal(
  input: { agent?: unknown } | undefined,
  env: NodeJS.ProcessEnv,
  session: { sessionId?: string; systemPrompt?: string } = {},
): string | null {
  if (typeof input?.agent !== 'string' || !OWNED_DEV_LOOP_LAUNCH_TARGETS.has(input.agent.trim())) return null;
  if (isNativePiAsyncChildSession(env, session.sessionId) && hasActiveAgentTag(session.systemPrompt)) return null;
  const configPath = path.join(piAgentDir(env), SUBAGENT_CONFIG_SUBPATH);
  const ceiling =
    parseSubagentDepth(env[SUBAGENT_MAX_DEPTH_ENV]) ?? configuredSubagentDepth(configPath) ?? DEFAULT_SUBAGENT_MAX_DEPTH;
  if (ceiling >= MIN_GATE_ROUND_SUBAGENT_DEPTH) return null;
  return (
    `subagent_depth_insufficient: a dev-loop drive needs subagent nesting depth ${MIN_GATE_ROUND_SUBAGENT_DEPTH} ` +
    '(dev-loop, then the fresh-context gate coordinator of GATE-EXEC-GATE-COORDINATOR, then its reviewers) and the ' +
    `gate round has no two-level fallback, but the effective pi-subagents ceiling is ${ceiling}. Fix the ceiling before the ` +
    `run: set ${SUBAGENT_MAX_DEPTH_ENV}=${MIN_GATE_ROUND_SUBAGENT_DEPTH} in the top-level pi process environment, or unset ` +
    `${SUBAGENT_MAX_DEPTH_ENV} and set "maxSubagentDepth": ${MIN_GATE_ROUND_SUBAGENT_DEPTH} in ${configPath}, then restart pi ` +
    `(pi-subagents reads both when its extension registers, and ${SUBAGENT_MAX_DEPTH_ENV} outranks the config file).`
  );
}

// `syncPackagedAgents` remaps the harness-neutral `tools:` frontmatter to Pi
// builtins at session-start sync time (#1583); the pure transform + IO live in
// a dedicated module so they stay testable offline. Import for local use AND
// re-export so tests can reach the same binding the session_start handler calls.
import { checkAgentSetRendered, findProjectRoot, isDevLoopsAgentsCheckout, renderProjectAgents, syncPackagedAgents } from './sync-packaged-agents.ts';
export { syncPackagedAgents };
import { decidePiToolCall, hasActiveAgentTag, isNativePiAsyncChildSession, isReadOnlyPiRole, resolvePiRole } from './readonly-role-gate.ts';

// The calling session's own role for one handler call: resolved from its system prompt, with the
// session id scoping the untagged native-async-child fail-closed row (readonly-role-gate.ts).
const resolveSessionRole = (ctx: { getSystemPrompt?: () => string; getSessionId?: () => string }) =>
  resolvePiRole({ systemPrompt: ctx?.getSystemPrompt?.(), sessionId: ctx?.getSessionId?.() });

async function dispatchDevLoopIntent(ctx: { sendUserMessage?: (message: string) => unknown }, intent: string) {
  await ctx.sendUserMessage?.(`/skill:dev-loop ${intent}`);
}

export default function (pi: ExtensionAPI, runtimeOverrides: ExtensionRuntimeOverrides = {}) {
  // Wrap the Pi harness at the entry boundary; everything below talks to the neutral seam.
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
        const { config, errors } = await loadDevLoopConfig({ repoRoot: projectRoot });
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
  adapter.on('tool_call', (event, ctx) => {
    const { toolName, input } = event as { toolName?: string; input?: { agent?: unknown; command?: unknown } };
    if (toolName === 'subagent') {
      const depthRefusal = subagentDepthRefusal(input, process.env, {
        sessionId: ctx.getSessionId?.(),
        systemPrompt: ctx.getSystemPrompt?.(),
      });
      if (depthRefusal) return { block: true, reason: depthRefusal };
      if (ctx.cwd) {
        // refuse a child launch when a rendered dev-loops agent file carries raw non-Pi tools;
        // the launch cwd may sit at the top level or inside `options`.
        type Sub = { cwd?: unknown; options?: Sub };
        const sub = (input ?? {}) as Sub;
        const launchCwd = [sub.options?.cwd, sub.cwd].find((c): c is string => typeof c === 'string' && c.length > 0);
        const reason = checkAgentSetRendered(launchCwd ? path.resolve(ctx.cwd, launchCwd) : ctx.cwd);
        if (reason) return { block: true, reason };
      }
    }
    return decidePiToolCall({ toolName, input, agentType: resolveSessionRole(ctx) });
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
