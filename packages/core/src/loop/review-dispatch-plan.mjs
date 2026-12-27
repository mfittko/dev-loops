/**
 * review-dispatch-plan.mjs — the per-gate-round dispatch-plan builder, the
 * reviewer-prompt layout and the diff filtering of a review round.
 *
 * Pure and offline: no GitHub, no harness, no clock; runtime execution
 * adapters consume it, it never executes a reviewer itself.
 */
import { createHash } from "node:crypto";
import { isDevLoopConfigSourcePath, matchesGlob } from "../analysis/diff-analyzer.mjs";
import { HARNESS_VALUES } from "./reviewer-unit-bound.mjs";

/* ------------------------------------------------------------------ *
 * 1. Hashing
 * ------------------------------------------------------------------ */

const HEX = /^[0-9a-f]{64}$/;

/** @param {string} value @returns {boolean} */
function isSha256Hex(value) {
  return typeof value === "string" && HEX.test(value.trim().toLowerCase());
}

/**
 * Deterministic sha256 hex of a canonical-JSON serialization. Content may be a
 * string, Buffer, or the live object; buffers are canonicalized by hex so a
 * push/pull through memory vs disk yields identical bytes.
 *
 * @param {unknown} content
 * @returns {string} `sha256:<64-hex>`
 */
export function sha256Hex(content) {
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
function isPlainObject(value) {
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
function stableStringify(value, keyPath = "$") {
  if (Array.isArray(value)) return value.map((entry, i) => stableStringify(entry, `${keyPath}[${i}]`));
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
    const out = Object.create(null);
    for (const key of Object.keys(value).sort()) out[key] = stableStringify(value[key], `${keyPath}.${key}`);
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ *
 * 2. Dispatch-plan builder
 * ------------------------------------------------------------------ */

/**
 * Build a deterministic per-gate-round dispatch plan. The plan stores the
 * shared-prefix path + hash, not the briefing bytes.
 *
 * @param {object} input
 * @param {string} input.gate - draft_gate | pre_approval_gate | ...
 * @param {string} input.headSha - full reviewed head SHA.
 * @param {string} [input.harness] - selected reviewer harness.
 * @param {string} [input.sharedPrefixPath] - path to the materialized briefing-prefix file.
 * @param {string} [input.sharedPrefixHash] - `sha256:<hex>` of those bytes.
 * @param {Array<object>} [input.requestGroups] - each { model, angles[] }.
 * @returns {object} validated dispatch-plan object.
 */
export function buildReviewDispatchPlan({ gate, headSha, harness, sharedPrefixPath, sharedPrefixHash, requestGroups = [] } = {}) {
  if (typeof gate !== "string" || gate.length === 0) {
    throw new Error("buildReviewDispatchPlan requires a non-empty gate");
  }
  if (typeof headSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(headSha.trim())) {
    throw new Error("buildReviewDispatchPlan requires a hex headSha");
  }
  if (harness != null && !HARNESS_VALUES.includes(harness)) {
    throw new Error(`Unknown harness ${JSON.stringify(harness)}`);
  }
  if (sharedPrefixHash != null && !isSha256Hex(String(sharedPrefixHash).replace(/^sha256:/, ""))) {
    throw new Error(`sharedPrefixHash must be sha256:<64 hex> or absent, got ${JSON.stringify(sharedPrefixHash)}`);
  }
  // Normalize the stored artifact to a single canonical `sha256:<hex>` form so
  // the plan never depends on whether the caller passed a raw 64-hex string or
  // an already-prefixed one for identical bytes.
  const normalizedSharedPrefixHash = sharedPrefixHash != null
    ? `sha256:${String(sharedPrefixHash).replace(/^sha256:/, "").trim().toLowerCase()}`
    : null;
  return Object.freeze({
    gate,
    headSha: headSha.trim().toLowerCase(),
    ...(harness != null ? { harness } : {}),
    ...(sharedPrefixPath != null ? { sharedPrefixPath } : {}),
    ...(normalizedSharedPrefixHash != null ? { sharedPrefixHash: normalizedSharedPrefixHash } : {}),
    requestGroups: validateRequestGroups(requestGroups),
  });
}

function validateRequestGroups(requestGroups) {
  if (!Array.isArray(requestGroups)) {
    throw new Error("requestGroups must be an array");
  }
  return requestGroups.map((g, i) => {
    if (typeof g.model !== "string" || g.model.trim().length === 0) {
      throw new Error(`requestGroups[${i}].model must be a non-empty concrete model`);
    }
    if (!Array.isArray(g.angles) || g.angles.length === 0) {
      throw new Error(`requestGroups[${i}].angles must be a non-empty array of angle names`);
    }
    return Object.freeze({
      model: g.model.trim(),
      angles: [...new Set(g.angles.map(String))],
    });
  });
}

/* ------------------------------------------------------------------ *
 * 3. Angle model bucketing (per-caller angle -> concrete model resolution)
 * ------------------------------------------------------------------ */

/**
 * `requestGroups` bucket key for angles whose model resolution is "no
 * override" (inherit). Reserved: a caller-resolved concrete model literally
 * named this would otherwise collide with the "no override" bucket and
 * become indistinguishable from genuine inherit.
 */
export const INHERIT_MODEL_KEY = "inherit";

/**
 * Partition a caller's angle -> concrete-model resolutions into
 * request groups ready for {@link buildReviewDispatchPlan}'s `requestGroups`
 * input. Angles resolving to the same concrete model id share one group;
 * angles with no override (`model: null`/`undefined`) form their own explicit
 * {@link INHERIT_MODEL_KEY} bucket, never merged with a concrete id. An angle
 * listed twice with two DIFFERENT models throws (it cannot belong to two
 * request groups); a concrete model literally named {@link INHERIT_MODEL_KEY}
 * also throws, since it would otherwise collide with the reserved bucket key.
 *
 * @param {object} input
 * @param {Array<{angle: string, model: string|null}>} input.angleModels
 * @returns {Array<{model: string, angles: string[]}>} sorted by model (code-unit
 *   order, never localeCompare — ICU-dependent sorting could order the same two
 *   model ids differently across runtimes); angles sorted within a group.
 */
export function buildAngleRequestGroups({ angleModels } = {}) {
  if (!Array.isArray(angleModels)) {
    throw new Error("buildAngleRequestGroups: angleModels must be an array of { angle, model }");
  }

  const angleToModelKey = new Map();
  const anglesByModelKey = new Map();
  for (const entry of angleModels) {
    const angle = typeof entry?.angle === "string" ? entry.angle.trim() : "";
    if (angle.length === 0) {
      throw new Error("buildAngleRequestGroups: every angleModels entry needs a non-empty string angle");
    }
    const rawModel = entry.model;
    if (rawModel != null && (typeof rawModel !== "string" || rawModel.trim().length === 0)) {
      throw new Error(`buildAngleRequestGroups: angleModels entry for "${angle}" has an invalid model (must be a non-empty string, or null/undefined for inherit)`);
    }
    const modelKey = rawModel == null ? INHERIT_MODEL_KEY : rawModel.trim();
    if (rawModel != null && modelKey === INHERIT_MODEL_KEY) {
      throw new Error(`buildAngleRequestGroups: angle "${angle}" has a concrete model literally named ${JSON.stringify(INHERIT_MODEL_KEY)}, which collides with the bucket key reserved for "no override" — rename the model, or resolve it to null/undefined instead of the literal string`);
    }

    const priorKey = angleToModelKey.get(angle);
    if (priorKey !== undefined && priorKey !== modelKey) {
      throw new Error(`buildAngleRequestGroups: angle "${angle}" is listed with two different models ("${priorKey}" and "${modelKey}") — an angle cannot belong to two request groups`);
    }
    angleToModelKey.set(angle, modelKey);

    if (!anglesByModelKey.has(modelKey)) anglesByModelKey.set(modelKey, new Set());
    anglesByModelKey.get(modelKey).add(angle);
  }

  return [...anglesByModelKey.entries()]
    .map(([model, angleSet]) => ({ model, angles: [...angleSet].sort() }))
    .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
}

/* ------------------------------------------------------------------ *
 * 4. Dispatch-prompt layout alignment
 * ------------------------------------------------------------------ */

// Leading-bytes capture cap for a dispatched reviewer prompt (the
// record-dispatch-prompt-layout.mjs cap). Sized comfortably above
// write-gate-context.mjs's BRIEFING_PREFIX_INLINE_DIFF_CAP_BYTES (200 KiB) so
// a full byte-for-byte alignment check never runs out of captured bytes for
// an inline-mode round.
export const DISPATCH_PROMPT_LEADING_CAP_BYTES = 512 * 1024;

/**
 * Render the byte-identical pointer LINE a reviewer prompt must lead with
 * under pointer-seeding mode (GATE-EXEC-BRIEFING-PREFIX's "Cache alignment"
 * paragraph): the orchestrator points every reviewer of the round at the SAME
 * invariant-prefix file path rather than inlining its bytes. Deterministic in
 * `prefixPath` alone, so two reviewers given the same path render the
 * identical line, and a per-reviewer/angle-varying path (which would defeat
 * prefix matching) renders a DIFFERENT line, exactly reproducing the defect
 * this line exists to catch.
 *
 * @param {string} prefixPath — the invariant-prefix file path every reviewer
 *   of the round is pointed at (e.g. the `<gate>-<headSha>.briefing-prefix.txt`
 *   path).
 * @returns {string}
 */
export function renderBriefingPointerLine(prefixPath) {
  if (typeof prefixPath !== "string" || prefixPath.trim().length === 0) {
    throw new Error("renderBriefingPointerLine requires a non-empty prefixPath");
  }
  return `Read ${prefixPath.trim()} FIRST, in full, before anything else in this prompt — it is this round's byte-identical invariant briefing prefix (GATE-EXEC-BRIEFING-PREFIX). Your angle-specific instructions follow below, after it.`;
}

/**
 * Deterministically compose a full reviewer prompt: the round's
 * byte-identical invariant prefix INLINED as the leading bytes, followed by
 * the round-invariant volatile tail, followed by the per-group angle suffix.
 * This is the ONE function every reviewer prompt on the canonical
 * fan-out path is built from — never a hand-assembled per-group preamble that
 * leads with dynamic prose ahead of the prefix (the "angle-first" failure
 * mode `verifyPromptLeadingAlignment` exists to catch).
 *
 * Byte-identical-prefix-across-groups follows from the arguments alone: any
 * two calls sharing `prefixBytes`/`volatileBytes` (true for every dispatch
 * unit of one round) produce prompts whose leading span is identical
 * regardless of `angleSuffix` — provable by construction, not by review.
 *
 * Pure and offline: takes already-read bytes, never reads a file itself (the
 * CLI wrapper, `compose-reviewer-prompt.mjs`, owns I/O and the capture that
 * makes the composed prompt's layout binding on
 * `verify-dispatch-prompt-layout.mjs`).
 *
 * @param {object} input
 * @param {string} input.prefixBytes — non-empty, the round's invariant-prefix bytes.
 * @param {string} [input.volatileBytes] — round's volatile-tail bytes; absent treated as "".
 * @param {string} input.angleSuffix — non-empty per-group angle-specific prompt text.
 * @returns {string} the exact full reviewer prompt text.
 */
export function composeReviewerPromptText({ prefixBytes, volatileBytes, angleSuffix } = {}) {
  if (typeof prefixBytes !== "string" || prefixBytes.length === 0) {
    throw new Error("composeReviewerPromptText requires non-empty prefixBytes (the round's invariant prefix)");
  }
  if (typeof angleSuffix !== "string" || angleSuffix.trim().length === 0) {
    throw new Error("composeReviewerPromptText requires a non-empty angleSuffix (the per-group angle-specific prompt)");
  }
  const volatile = typeof volatileBytes === "string" ? volatileBytes : "";
  return prefixBytes + volatile + angleSuffix;
}

/**
 * Decide whether a dispatched reviewer prompt's LEADING bytes are
 * cache-aligned (GATE-EXEC-BRIEFING-PREFIX layout): either the
 * prompt's leading bytes are byte-identical to the round's invariant prefix
 * (inline mode), or the prompt leads with the byte-identical pointer line
 * naming the round's invariant-prefix path (pointer-seeding mode), with any
 * angle-specific text strictly AFTER it. An angle-first prompt matches
 * neither and is REJECTED.
 *
 * Pure and offline: takes already-captured bytes, never reads a file itself.
 *
 * @param {object} input
 * @param {string} input.promptLeading — captured leading bytes of the actual reviewer prompt.
 * @param {string} input.prefixBytes — the round's recorded invariant-prefix bytes.
 * @param {string} input.prefixPath — the path used to render this round's pointer line.
 * @returns {{ aligned: boolean, mode: "inline"|"pointer"|null, reason: string|null }}
 */
export function verifyPromptLeadingAlignment({ promptLeading, prefixBytes, prefixPath } = {}) {
  const leading = typeof promptLeading === "string" ? promptLeading : "";
  if (typeof prefixBytes === "string" && prefixBytes.length > 0 && leading.startsWith(prefixBytes)) {
    return { aligned: true, mode: "inline", reason: null };
  }
  if (typeof prefixPath === "string" && prefixPath.trim().length > 0) {
    const pointerLine = renderBriefingPointerLine(prefixPath);
    if (leading.startsWith(pointerLine)) {
      return { aligned: true, mode: "pointer", reason: null };
    }
  }
  return {
    aligned: false,
    mode: null,
    reason: "reviewer prompt does not LEAD with the round's byte-identical invariant prefix (inline mode) or its byte-identical pointer line (pointer-seeding mode) — an angle-first prompt (dynamic per-unit prose ahead of the prefix/pointer) defeats prefix matching (GATE-EXEC-BRIEFING-PREFIX)",
  };
}

/* ------------------------------------------------------------------ *
 * 5. Diff filtering for the shared per-head block
 * ------------------------------------------------------------------ */

/**
 * Default excluded path patterns for the filtered diff that
 * write-gate-context.mjs persists as the reviewer's required `diff` read:
 * lockfiles (high-churn, not review-relevant — the file's CHANGE is still
 * listed in the changed-files summary, only its hunk text is dropped from
 * the filtered diff) and common
 * generated/vendored trees. ALWAYS applied on top of any caller-supplied
 * `excludeGlobs` in {@link filterDiffForInline} — never replaced by it, so a
 * project-specific config gap can't silently un-exclude a lockfile. A file
 * excluded here is not deleted from the repo or the diff on disk; it stays
 * readable on demand (`git diff -- <path>` in the reviewed worktree, or the
 * full unfiltered `.diff` file), only left out of the filtered diff.
 *
 * Glob subset: `**\/` matches zero-or-more whole path segments, a lone `**`
 * matches any suffix, a single `*` matches within one path segment only —
 * see {@link matchesGlob}.
 */
export const DEFAULT_DIFF_EXCLUDE_GLOBS = Object.freeze([
  // Lockfiles.
  "bun.lock", "**/bun.lock",
  "package-lock.json", "**/package-lock.json",
  "npm-shrinkwrap.json", "**/npm-shrinkwrap.json",
  "yarn.lock", "**/yarn.lock",
  "pnpm-lock.yaml", "**/pnpm-lock.yaml",
  "*-lock.yaml", "**/*-lock.yaml",
  "*-lock.yml", "**/*-lock.yml",
  "Cargo.lock", "**/Cargo.lock",
  "Gemfile.lock", "**/Gemfile.lock",
  "composer.lock", "**/composer.lock",
  "uv.lock", "**/uv.lock",
  "poetry.lock", "**/poetry.lock",
  // Generated/vendored trees.
  "dist/**", "**/dist/**",
  "coverage/**", "**/coverage/**",
  "node_modules/**", "**/node_modules/**",
]);

// Every file loadDevLoopConfig reads, plus each ancestor directory of those
// files: a diff block for an ancestor directory is a symlink swap that
// redirects the config read, so it must stay visible too.
const EXTENSION_DEFAULTS_RE = /^packages\/core\/src\/config\/extension-defaults(\.(ya?ml|json))?$/;
const CONFIG_SOURCE_DIRS = [".pi/dev-loop", "packages/core/src/config"];
function isProtectedConfigPath(path) {
  // Lowercase: loadDevLoopConfig reads through a filesystem that is
  // case-insensitive on default macOS/Windows checkouts, so ".DevLoops" loads
  // as config. Lowercasing only widens protection (fail closed).
  const posix = path.toLowerCase();
  return isDevLoopConfigSourcePath(posix)
    || EXTENSION_DEFAULTS_RE.test(posix)
    || posix.startsWith(".pi/dev-loop/")
    || CONFIG_SOURCE_DIRS.some((dir) => dir === posix || dir.startsWith(`${posix}/`));
}

/**
 * Classify why a diff file is excluded from the filtered diff, or `null`
 * when it is kept. Checks {@link DEFAULT_DIFF_EXCLUDE_GLOBS} first, then
 * any caller-supplied `excludeGlobs` — the default set can never be
 * disabled by a caller's config. The dev-loop config sources
 * ({@link isDevLoopConfigSourcePath}: `.devloops` and its `.yaml`/`.yml`/`.json`
 * variants), `extension-defaults` with or without a `.yaml`/`.yml`/`.json`
 * extension, `.pi/dev-loop/**`, and every ancestor directory of those files
 * (a symlink swap) are never excluded as `configured`: the globs load from
 * the reviewed head, so a PR that widens them keeps that config edit in the
 * filtered diff (fail closed).
 * @param {string} relPath
 * @param {{ excludeGlobs?: string[] }} [opts]
 * @returns {"default"|"configured"|null}
 */
export function classifyDiffFileExclusion(relPath, { excludeGlobs = [] } = {}) {
  const posix = String(relPath).replace(/\\/g, "/");
  for (const pattern of DEFAULT_DIFF_EXCLUDE_GLOBS) {
    if (matchesGlob(posix, pattern)) return "default";
  }
  if (isProtectedConfigPath(posix)) return null;
  for (const pattern of excludeGlobs) {
    if (matchesGlob(posix, pattern)) return "configured";
  }
  return null;
}

/**
 * Extract a diff file-block's resulting path. Prefers the `+++ b/<path>`
 * line (present for every non-deletion block), falls back to `--- a/<path>`
 * (deletions), then to the `diff --git a/X b/Y` header's second token. This
 * is a best-effort extraction for FILTERING purposes only (unlike a
 * content-fidelity transform, a path this misses just fails open to
 * "kept" — never mis-drops a file), so it does not attempt full
 * git-quoted-path decoding (rare: a path containing a quote/control
 * byte/non-ASCII byte under core.quotePath) — see
 * `scripts/github/write-gate-context.mjs`'s `decodeGitDiffPathToken` for
 * that fuller decode if this ever needs it.
 * @param {string[]} blockLines
 * @returns {string|null}
 */
function extractDiffBlockPath(blockLines) {
  for (const line of blockLines) {
    if (line.startsWith("+++ ") && !line.includes("/dev/null")) {
      return line.slice(4).trim().replace(/^[abiwco]\//, "");
    }
  }
  for (const line of blockLines) {
    if (line.startsWith("--- ") && !line.includes("/dev/null")) {
      return line.slice(4).trim().replace(/^[abiwco]\//, "");
    }
  }
  const header = blockLines[0] ?? "";
  const m = /^diff --git \S+ (\S+)$/.exec(header);
  return m ? m[1].replace(/^[abiwco]\//, "") : null;
}

/**
 * Every path a diff file-block touches, read from its header lines only
 * (before the first `@@` hunk): the `diff --git a/X b/Y` tokens,
 * `rename from`/`rename to`, `copy from`/`copy to`, and `---`/`+++`. A
 * configured exclusion drops a block only when every one of these paths
 * matches a configured glob (a default-excluded or protected partner keeps
 * the block), so a rename or copy across the boundary of a configured tree
 * stays in the filtered diff (same rule as ADR 0108's scope count).
 * @param {string[]} blockLines
 * @returns {string[]}
 */
function extractDiffBlockTouchedPaths(blockLines) {
  const paths = new Set();
  const strip = (p) => p.trim().replace(/^[abiwco]\//, "");
  const header = /^diff --git (\S+) (\S+)$/.exec(blockLines[0] ?? "");
  if (header) {
    paths.add(strip(header[1]));
    paths.add(strip(header[2]));
  }
  for (const line of blockLines.slice(1)) {
    if (line.startsWith("@@")) break;
    const renameOrCopy = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (renameOrCopy) paths.add(renameOrCopy[1].trim());
    else if ((line.startsWith("--- ") || line.startsWith("+++ ")) && !line.includes("/dev/null")) {
      paths.add(strip(line.slice(4)));
    }
  }
  return [...paths];
}

/**
 * Filter a unified diff (`git diff` output) down to the files the filtered
 * diff keeps (the reviewer's required `diff` read):
 * lockfiles, generated/vendored trees, and any caller-configured
 * `excludeGlobs` are dropped whole-file (header + all hunks), every other
 * file's block passes through byte-for-byte unchanged. Excluding a file here
 * only affects what this function returns — it never touches the diff on
 * disk or in the reviewed worktree, so an excluded file stays readable on
 * demand.
 *
 * Pure and offline: string in, string out, no I/O — the caller (currently
 * `write-gate-context.mjs`, before rendering the invariant prefix) supplies
 * already-captured diff text.
 *
 * @param {string} diffText — `git diff` output (or `""`/absent).
 * @param {{ excludeGlobs?: string[] }} [opts] — additional exclude globs,
 *   layered on top of {@link DEFAULT_DIFF_EXCLUDE_GLOBS} (never replacing it).
 * @returns {{ filteredDiff: string, excludedFiles: Array<{path: string, reason: "default"|"configured"}>, includedFiles: string[] }}
 */
export function filterDiffForInline(diffText, { excludeGlobs = [] } = {}) {
  if (typeof diffText !== "string" || diffText.length === 0) {
    return { filteredDiff: typeof diffText === "string" ? diffText : "", excludedFiles: [], includedFiles: [] };
  }
  const lines = diffText.split("\n");
  const blockStarts = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("diff --git ")) blockStarts.push(i);
  }
  // No recognizable `diff --git` file boundary — not a shape this filter
  // understands; pass through unfiltered rather than guess.
  if (blockStarts.length === 0) {
    return { filteredDiff: diffText, excludedFiles: [], includedFiles: [] };
  }
  const keptChunks = [];
  const excludedFiles = [];
  const includedFiles = [];
  if (blockStarts[0] > 0) keptChunks.push(lines.slice(0, blockStarts[0]).join("\n"));
  for (let b = 0; b < blockStarts.length; b++) {
    const start = blockStarts[b];
    const end = b + 1 < blockStarts.length ? blockStarts[b + 1] : lines.length;
    const blockLines = lines.slice(start, end);
    const relPath = extractDiffBlockPath(blockLines);
    let reason = relPath ? classifyDiffFileExclusion(relPath, { excludeGlobs }) : null;
    if (reason === "configured"
      && !extractDiffBlockTouchedPaths(blockLines).every((p) => classifyDiffFileExclusion(p, { excludeGlobs }) === "configured")) {
      reason = null;
    }
    if (reason) {
      excludedFiles.push({ path: relPath, reason });
    } else {
      if (relPath) includedFiles.push(relPath);
      keptChunks.push(blockLines.join("\n"));
    }
  }
  return { filteredDiff: keptChunks.join("\n"), excludedFiles, includedFiles };
}

/** Largest persisted diff part, sized to fit one Read in every harness. */
export const DIFF_PART_MAX_BYTES = 40_000;
export const DIFF_PART_MAX_LINES = 2_000;

/**
 * Split a newline-terminated diff into parts that each fit one Read. Cuts fall
 * only before a `diff --git ` line, or before an `@@` line when one file alone
 * exceeds the cap. A file header stays with its first hunk. One hunk above the
 * cap becomes its own part with `oversized: true`. Joining the parts returns
 * the input. Pure: string in, parts out.
 *
 * @param {string} diffText
 * @param {{ maxBytes?: number, maxLines?: number }} [opts]
 * @returns {Array<{ text: string, oversized: boolean }>}
 */
export function splitDiffIntoParts(diffText, { maxBytes = DIFF_PART_MAX_BYTES, maxLines = DIFF_PART_MAX_LINES } = {}) {
  if (typeof diffText !== "string" || diffText.length === 0) return [];
  const lineCount = (text) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const fits = (text) => Buffer.byteLength(text, "utf8") <= maxBytes && lineCount(text) <= maxLines;
  // Cut `text` before every line that `isStart` accepts; a leading run stays with the first chunk.
  const cutBefore = (text, isStart) => {
    const chunks = [];
    let current = "";
    for (const line of text.split(/(?<=\n)/)) {
      if (isStart(line) && current.length > 0) {
        chunks.push(current);
        current = "";
      }
      current += line;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  };
  // The file header rides with the first hunk: a cut before the first `@@` would leave a bare header.
  const toHunkUnits = (fileBlock) => {
    let sawHunk = false;
    return cutBefore(fileBlock, (line) => {
      if (!line.startsWith("@@")) return false;
      const cut = sawHunk;
      sawHunk = true;
      return cut;
    });
  };
  const parts = [];
  let current = "";
  const flush = () => {
    if (current.length > 0) parts.push({ text: current, oversized: false });
    current = "";
  };
  const place = (unit) => {
    if (fits(current + unit)) {
      current += unit;
      return true;
    }
    flush();
    if (fits(unit)) current = unit;
    return fits(unit);
  };
  for (const fileBlock of cutBefore(diffText, (line) => line.startsWith("diff --git "))) {
    if (place(fileBlock)) continue;
    for (const unit of toHunkUnits(fileBlock)) {
      if (!place(unit)) parts.push({ text: unit, oversized: true });
    }
  }
  flush();
  return parts;
}
