import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import { createExtensionHarnessAdapter } from '@dev-loops/core/harness';

// Re-exported so the rest of the extension can name the Pi entry type without importing
// `@earendil-works/pi-*` directly — this module owns that import boundary.
export type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import type {
  ExtensionHarnessAdapter,
  HarnessContext,
  HarnessCommandConfig,
  HarnessExecOptions,
  HarnessLifecycleEvent,
} from './harness-types.ts';

type PiHarnessContext = HarnessContext & {
  getAvailableModels(): readonly { provider: string; id: string }[];
};
type PiLifecycleHandler = (event: unknown, ctx: PiHarnessContext) => unknown;
type PiExtensionAdapter = Omit<ExtensionHarnessAdapter, 'on'> & {
  on(event: HarnessLifecycleEvent, handler: PiLifecycleHandler): void;
};

/**
 * The single module allowed to import `@earendil-works/pi-*`.
 *
 * Wraps a Pi `ExtensionAPI` into the neutral `ExtensionHarnessAdapter` so the rest of
 * the extension talks only to the neutral seam. Pi's per-invocation `ExtensionContext`
 * is converted to a neutral `HarnessContext` at call time, so UI/cwd flow through
 * unchanged — preserving today's behavior exactly.
 */

export function toHarnessContext(ctx: Partial<ExtensionContext> | undefined): PiHarnessContext {
  const ui = ctx?.ui;
  const sender = (ctx as { sendUserMessage?: (message: string, options?: Record<string, unknown>) => unknown } | undefined)?.sendUserMessage;
  const sessionManager = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager;
  return {
    cwd: (ctx?.cwd as string) ?? process.cwd(),
    hasUI: Boolean(ctx?.hasUI),
    ui: {
      notify: (message, level = 'info') => ui?.notify?.(message, level),
      setWidget: (key, lines, options) => ui?.setWidget?.(key, lines as never, options as never),
      setStatus: (key, text) => ui?.setStatus?.(key, text as never),
    },
    sendUserMessage: sender ? (message, options) => sender.call(ctx, message, options) : undefined,
    getSystemPrompt: typeof ctx?.getSystemPrompt === 'function' ? () => ctx.getSystemPrompt!() : undefined,
    getSessionId: typeof sessionManager?.getSessionId === 'function' ? () => sessionManager.getSessionId!() : undefined,
    getAvailableModels: () => ctx?.modelRegistry?.getAvailable() ?? [],
  };
}

export function createPiExtensionAdapter(pi: ExtensionAPI): PiExtensionAdapter {
  // Route through the shared factory so the Pi adapter gets the same validation + freeze
  // guarantee as the Claude adapter (symmetric construction across harnesses).
  return createExtensionHarnessAdapter({
    async exec(command: string, options: HarnessExecOptions = {}) {
      return pi.exec('bash', ['-lc', command], {
        cwd: options.cwd,
        timeout: options.timeout,
      });
    },

    on(event: HarnessLifecycleEvent, handler: PiLifecycleHandler) {
      pi.on(event as never, (async (piEvent: unknown, piCtx: ExtensionContext) =>
        handler(piEvent, toHarnessContext(piCtx))) as never);
    },

    registerCommand(name: string, config: HarnessCommandConfig) {
      pi.registerCommand(name, {
        description: config.description,
        handler: (async (args: string | string[], piCtx: ExtensionContext) =>
          config.handler(args, toHarnessContext(piCtx))) as never,
      });
    },
  }) as PiExtensionAdapter;
}
