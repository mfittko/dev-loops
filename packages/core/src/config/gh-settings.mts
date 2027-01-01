// Passes the dev-loops config value that the gh throttle needs into it, on import.
// The throttle also preloads this module into its slot child.
import { configureGhThrottle } from "../github/gh-throttle.mts";

configureGhThrottle({
  // config.mts stays lazy: a load failure reaches the throttle's fallback and warning.
  // Report read: it runs inside every gh call, the ones that repair a broken file included.
  loadIntervalMs: async (root) => (await (await import("./config.mts")).loadSettingsForReport({ repoRoot: root })).config?.queue?.ghMinIntervalMs,
  settingsModule: import.meta.url,
});
