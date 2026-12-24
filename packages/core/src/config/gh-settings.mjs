// Passes the dev-loops config value that the gh throttle needs into it, on import.
// The throttle also preloads this module into its slot child.
import { configureGhThrottle } from "../github/gh-throttle.mjs";

configureGhThrottle({
  // config.mjs stays lazy: a load failure reaches the throttle's fallback and warning.
  loadIntervalMs: async (root) => (await (await import("./config.mjs")).loadDevLoopConfig({ repoRoot: root })).config?.queue?.ghMinIntervalMs,
  settingsModule: import.meta.url,
});
