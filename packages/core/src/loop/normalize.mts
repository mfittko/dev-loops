/**
 * Shared string-normalization primitive used across the loop layer:
 * trim a value and return it, or null when it isn't a non-empty string.
 */
export function trimmedOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** @param {unknown} value @returns {value is string} */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Escape a value for literal use inside a RegExp source. */
export function escapeRegExp(value: unknown): string {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Recursively freeze a plain object/array's own nested objects/arrays. Recurses
 * into children even when the container is already frozen; a WeakSet guards cycles.
 * @param {unknown} value @param {WeakSet<object>} [seen] @returns {unknown}
 */
export function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key], seen);
  return Object.freeze(value);
}
