/**
 * The version readers of the release scripts. Only node: builtins: the release workflows load
 * them before any install.
 */

/**
 * Extract the full version token (`major.minor.patch[-prerelease]`) from a
 * semver version or npm range. Anchored at the start of the spec: only leading
 * range operators (^, ~, >=, <, =) and whitespace plus a `v`/`V` shorthand may
 * precede the version, so a spec that merely CONTAINS a version substring
 * (e.g. `workspace:^1.0.0-rc.7`, `file:core-1.0.0-rc.7.tgz`) fails closed
 * instead of false-passing. Takes the first
 * version token in a compound range; build metadata (`+build`) is dropped
 * because it does not affect version precedence.
 * @returns e.g. "1.0.0-rc.7"
 */
export function extractFullVersion(spec: unknown) {
  const match = String(spec).match(
    /^[\s^~>=<]*[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?/,
  );
  if (!match) {
    throw new Error(`cannot parse a full version from "${spec}"`);
  }
  const [, major, minor, patch, prerelease] = match;
  return prerelease === undefined
    ? `${major}.${minor}.${patch}`
    : `${major}.${minor}.${patch}-${prerelease}`;
}

// A release-safety helper must fail closed: a non-SemVer input (e.g. "foo", a
// truncated tag, or one with a leading-zero component like "01.2.3") must NOT
// slip through as a stable release and publish under the default `latest`
// dist-tag. This is the canonical SemVer 2.0.0 regex (semver.org) — it forbids
// leading zeros in numeric identifiers and validates prerelease/build fields.
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function resolveNpmDistTag(version: unknown) {
  if (typeof version !== "string" || version.trim().length === 0) {
    throw new Error("version must be a non-empty string");
  }
  const v = version.trim();
  if (!SEMVER_RE.test(v)) {
    throw new Error(`not a valid SemVer version: ${version}`);
  }
  // SemVer: the prerelease component is everything after the first `-` and
  // before any `+build` metadata.
  const withoutBuild = v.split("+", 1)[0]!;
  const dashIndex = withoutBuild.indexOf("-");
  if (dashIndex === -1) return "latest"; // stable release
  const prerelease = withoutBuild.slice(dashIndex + 1);
  const firstIdentifier = prerelease.split(".")[0] ?? "";
  const alpha = (firstIdentifier.match(/^[a-zA-Z]+/) ?? [])[0];
  const tag = alpha ? alpha.toLowerCase() : "next";
  // A prerelease NEVER publishes under `latest`. A purely-numeric prerelease
  // (`1.0.0-1`) has no alpha token, and the pathological `1.0.0-latest` would
  // otherwise resolve to `latest` — both fall back to `next` so the invariant
  // holds for every input, not just bump-script-generated `rc.N` tags.
  return tag === "latest" ? "next" : tag;
}
