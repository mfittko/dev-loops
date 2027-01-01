/** The sha256 helper of the dev-loops digests. A leaf: it imports only `node:crypto`. */
import { createHash } from "node:crypto";

/**
 * Deterministic sha256 hex of a canonical-JSON serialization. Content may be a
 * string, Buffer, or the live object; buffers are canonicalized by hex so a
 * push/pull through memory vs disk yields identical bytes.
 *
 * @param {unknown} content
 * @returns {string} `sha256:<64-hex>`
 */
export function sha256Hex(content: unknown) {
  const h = createHash("sha256");
  if (Buffer.isBuffer(content)) {
    h.update(content);
  } else if (typeof content === "string") {
    h.update(content);
  } else {
    // Deterministic canonical key ordering via stable stringify.
    const canonical = stableStringify(content);
    h.update(JSON.stringify(canonical));
  }
  return `sha256:${h.digest("hex")}`;
}

/** True for a non-null value whose prototype is exactly Object.prototype or null (a JSON-shaped record, never a Date/Map/Set/class instance). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively sort object keys for byte-deterministic serialization (array
 * order is preserved — order is itself cache-relevant).
 *
 * Fails closed rather than silently colliding distinct inputs onto one
 * hash: a non-finite number is rejected rather than collapsed to
 * `null`, a non-plain object (Date/Map/Set/...) is rejected rather than
 * treated as keyless, and undefined/function/symbol/bigint are rejected
 * rather than dropped or crash-serialized. The accumulator is null-prototype
 * so an own `__proto__` key stays a plain data property instead of vanishing
 * into the prototype chain.
 * @param {*} value
 * @param {string} [keyPath] — dotted path to `value`, for the error message
 * @returns {*}
 */
function stableStringify(value: unknown, keyPath = "$"): unknown {
  if (Array.isArray(value)) return value.map((entry, i): unknown => stableStringify(entry, `${keyPath}[${i}]`));
  // Canonicalize nested Buffers to hex (the `__buffer:` prefix keeps a Buffer
  // distinct from a string that happens to equal its hex, so bytes and text can
  // never collide). Mirrors sha256Hex's top-level Buffer handling so a push/pull
  // through memory vs disk yields identical bytes even for nested buffers.
  if (Buffer.isBuffer(value)) return `__buffer:${value.toString("hex")}`;
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`sha256Hex: hash input at ${keyPath} is a non-finite number (${value}) — refusing to collapse it to JSON null`);
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
    throw new Error(`sha256Hex: hash input at ${keyPath} is a ${typeof value} — refusing to silently drop or crash-serialize it`);
  }
  if (value !== null && typeof value === "object") {
    if (!isPlainObject(value)) {
      throw new Error(`sha256Hex: hash input at ${keyPath} is not a plain object (got ${Object.prototype.toString.call(value)}) — refusing to canonicalize a keyless collision`);
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) out[key] = stableStringify(value[key], `${keyPath}.${key}`);
    return out;
  }
  return value;
}
