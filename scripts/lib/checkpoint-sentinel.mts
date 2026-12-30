import path from "node:path";

/** True when the resolved path is the directory or inside it (the reviewer locality guard). */
export const isWithinDirectory = (resolved: string, dir: string) => resolved === dir || resolved.startsWith(dir + path.sep);

// The live-sentinel filename prefix, shared by the sentinel producer (verify-fresh-review-context) and every consumer
// that globs sentinels, so the vocabulary cannot drift.
export const CHECKPOINT_SENTINEL_PREFIX = "checkpoint-context-sentinel-";
