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
} from '@dev-loops/core/harness/extension-adapter';

type PiHarnessContext = HarnessContext & {
  hasAvailableModel(reference: string): boolean;
};
type PiLifecycleHandler = (event: unknown, ctx: PiHarnessContext) => unknown;
type PiExtensionAdapter = Omit<ExtensionHarnessAdapter, 'on'> & {
  on(event: HarnessLifecycleEvent, handler: PiLifecycleHandler): void;
};

const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/;
// Use the same separator (a dash or nothing) in both positions of a plausible date stamp.
const DATE_STAMP = /-(?:19|20)\d{2}(-?)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])$/;

function normalizeModelSegment(segment: string): string {
  return segment.toLowerCase().replace(/[._-]+/g, '-').replace(/^-|-$/g, '');
}

// Match the catalogue rules in pi-subagents' Models guide without discovering agents or probing providers.
function hasAvailableModel(ctx: Partial<ExtensionContext> | undefined, reference: string): boolean {
  const registry = ctx?.modelRegistry;
  if (!registry) return false;
  const available = registry.getAvailable();
  const preferred = ctx?.model?.provider;
  const normalizedPreferred = preferred && normalizeModelSegment(preferred);
  let knownProviders: Set<string> | undefined;
  const matches = (query: string): boolean => {
    if (available.some(({ provider, id }) => `${provider}/${id}` === query)) return true;

    let providerPrefix: string | undefined;
    let modelId = query;
    // Slash takes precedence. An unknown first segment remains part of an owner/name ID.
    for (const separator of query.includes('/') ? ['/'] : [':', '.']) {
      const split = query.indexOf(separator);
      if (split <= 0) continue;
      const provider = normalizeModelSegment(query.slice(0, split));
      // A provider with no usable credentials is still a qualifier, not an ID namespace.
      knownProviders ??= new Set([...registry.getAll(), ...available].map(({ provider }) => normalizeModelSegment(provider)));
      if (knownProviders.has(provider)) {
        providerPrefix = provider;
        modelId = query.slice(split + 1);
        break;
      }
    }

    if (!providerPrefix) {
      const exact = available.filter(({ id }) => id === query);
      if (exact.length === 1 || exact.some(({ provider }) => provider === preferred)) return true;
    }
    const normalizedId = normalizeModelSegment(modelId).replace(DATE_STAMP, '');
    const candidates = available.filter(({ provider, id }) =>
      (!providerPrefix || normalizeModelSegment(provider) === providerPrefix) &&
      normalizeModelSegment(id).replace(DATE_STAMP, '') === normalizedId,
    );
    if (candidates.length === 1 || candidates.some(({ provider }) => normalizeModelSegment(provider) === normalizedPreferred)) return true;
    // Some catalogues repeat the provider as part of the id (e.g. openrouter/auto-beta).
    return !!providerPrefix && available.filter(({ provider, id }) =>
      normalizeModelSegment(provider) === providerPrefix && normalizeModelSegment(id) === normalizeModelSegment(query),
    ).length === 1;
  };
  // Try the literal ID first; an unknown suffix stays part of that ID.
  const base = reference.replace(THINKING_SUFFIX, '');
  return matches(reference) || (base !== reference && matches(base));
}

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
    hasAvailableModel: (reference) => hasAvailableModel(ctx, reference),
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
