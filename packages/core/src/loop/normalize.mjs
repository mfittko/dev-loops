/**
 * Shared string-normalization primitive used across the loop layer:
 * trim a value and return it, or null when it isn't a non-empty string.
 */
export function trimmedOrNull(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** @param {unknown} value @returns {boolean} */
export function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** Escape a value for literal use inside a RegExp source. */
export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Recursively freeze a plain object/array's own nested objects/arrays. Recurses
 * into children even when the container is already frozen; a WeakSet guards cycles.
 * @param {unknown} value @param {WeakSet<object>} [seen] @returns {unknown}
 */
export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}
