/**
 * Tracker adapter interface (issue #1408, the tracker-agnostic seam).
 *
 * The loop reads the spec issue of a work item through one generic method.
 * The seam has two callers, `resolve-tracker-local-spec.mjs` and
 * `spec-context.mjs`. Other issue reads call the core `gh` modules directly.
 * Mirrors the harness-adapter idiom (`../harness/adapter.mts`):
 * `createTrackerAdapter(impl)` validates the required method and freezes the
 * result; `resolveTrackerAdapter(config)` (see `./index.mts`) picks a provider
 * by config, with GitHub as the built-in default.
 *
 * @typedef {Object} TrackerIssue
 * @property {string|number} id
 * @property {string} title
 * @property {string} body
 * @property {string} url
 * @property {string} state
 * @property {string[]} assignees
 *
 * @typedef {Object} TrackerRef
 * @property {string} repo
 * @property {string|number} id
 *
 * @typedef {Object} TrackerAdapter
 * @property {(ref: TrackerRef) => Promise<TrackerIssue>} getIssue
 */

/**
 * Validate and freeze a tracker-adapter implementation.
 *
 * @param {Partial<TrackerAdapter>} impl
 * @returns {TrackerAdapter}
 */
export function createTrackerAdapter(impl) {
  if (!impl || typeof impl !== "object") {
    throw new TypeError("createTrackerAdapter: impl must be an object");
  }
  if (typeof impl.getIssue !== "function") {
    throw new TypeError('createTrackerAdapter: missing required method "getIssue"');
  }
  return Object.freeze({ getIssue: impl.getIssue });
}
