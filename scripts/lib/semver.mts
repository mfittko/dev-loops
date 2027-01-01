// SemVer precedence and the npm registry read behind `doctor`. No @dev-loops/core import:
// the CLI loads this statically in a checkout without installed packages.
import https from "node:https";

// Split off build metadata (ignored for precedence per SemVer) and the
// prerelease suffix, e.g. "1.0.0-rc.3+abc" -> { core: "1.0.0", prerelease: "rc.3" }.
function splitVersion(version: unknown): { core: string; prerelease: string | null } {
  const withoutBuild = String(version).split("+")[0];
  const dashIndex = withoutBuild.indexOf("-");
  return dashIndex === -1
    ? { core: withoutBuild, prerelease: null }
    : { core: withoutBuild.slice(0, dashIndex), prerelease: withoutBuild.slice(dashIndex + 1) };
}

function compareCoreVersions(a: string, b: string): number {
  const numsA = a.split(".").map(Number);
  const numsB = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (numsA[i] || 0) - (numsB[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

// SemVer prerelease precedence: compare dot-separated identifiers left to
// right; numeric identifiers compare numerically, a shorter identifier list
// is lower, numeric identifiers are always lower than alphanumeric ones.
function comparePrereleaseIdentifiers(a: string, b: string): number {
  const idsA = a.split(".");
  const idsB = b.split(".");
  const len = Math.max(idsA.length, idsB.length);
  for (let i = 0; i < len; i++) {
    const idA = idsA[i];
    const idB = idsB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA < numB ? -1 : 1;
      continue;
    }
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    if (idA !== idB) return idA < idB ? -1 : 1;
  }
  return 0;
}

// -1/0/1 per SemVer 2.0.0 precedence rules (build metadata ignored).
export function compareSemver(a: unknown, b: unknown): number {
  const va = splitVersion(a);
  const vb = splitVersion(b);
  const coreDiff = compareCoreVersions(va.core, vb.core);
  if (coreDiff !== 0) return coreDiff;
  if (va.prerelease === vb.prerelease) return 0;
  if (va.prerelease === null) return 1; // a stable release outranks any prerelease
  if (vb.prerelease === null) return -1;
  return comparePrereleaseIdentifiers(va.prerelease, vb.prerelease);
}

const MIN_CLAUDE_CODE_VERSION = "2.1.356";

// The running session's version comes from AI_AGENT; the `claude` on the PATH can be another installation.
// Null outside Claude Code and for an unknown version.
export function checkClaudeCodeVersion(env: Record<string, string | undefined> = process.env): { ok: boolean; detail: string } | null {
  const match = env.CLAUDECODE === "1" ? /^claude-code_(\d+)-(\d+)-(\d+)_agent$/.exec(env.AI_AGENT ?? "") : null;
  if (!match) return null;
  const version = match.slice(1).join(".");
  const ok = compareSemver(version, MIN_CLAUDE_CODE_VERSION) >= 0;
  const detail = ok
    ? `Claude Code ${version} reaches the minimum ${MIN_CLAUDE_CODE_VERSION}.`
    : `Tell the operator: this session runs Claude Code ${version}, and dev-loops is not verified below ${MIN_CLAUDE_CODE_VERSION}. Update Claude Code and start a new session.`;
  return { ok, detail };
}

// Shape/length gate a registry-controlled dist-tag value must pass before it
// can reach compareSemver's max-reduction or doctor's stdout: a plain
// `x.y.z` numeric core (splitVersion already strips any prerelease/build
// suffix off the core check) AND, since that core check alone leaves the
// prerelease/build suffix unvalidated, the WHOLE string must also match
// SemVer's own identifier charset. Rejects control/escape bytes, empty/
// absurdly long strings, and non-numeric cores — the class of value that
// otherwise coerces to 0.0.0 in compareCoreVersions (`Number("x") || 0`) or
// gets echoed verbatim into doctor's output.
export function isPlausibleDistTagVersion(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > 64) return false;
  if (!/^\d+\.\d+\.\d+$/.test(splitVersion(v).core)) return false;
  return /^[0-9A-Za-z.+-]+$/.test(v);
}

const REGISTRY_TIMEOUT_MS = 2000;
const REGISTRY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// ponytail: bare `https.get` (no `fetch`/dependency) keeps `doctor` zero-dep;
// resolves null (never rejects) on any failure so a flaky/offline registry
// degrades the freshness check instead of ever crashing `doctor`.
// `getImpl` is an injectable https.get seam so tests can drive the
// status/size-cap/deadline/dist-tag paths without network.
export function fetchLatestPublishedVersion(packageName: string, { timeoutMs = REGISTRY_TIMEOUT_MS, getImpl = https.get }: { timeoutMs?: number; getImpl?: typeof https.get } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const settle = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    // The abbreviated packument's dist-tags, not /latest: a prerelease line
    // (dist-tag `rc`) can be ahead of `latest`, and an rc install behind the
    // rc tag must still warn. The freshest published version is the MAX
    // across all dist-tags.
    const req = getImpl(`https://registry.npmjs.org/${packageName}`, {
      timeout: timeoutMs,
      headers: { accept: "application/vnd.npm.install-v1+json" },
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); settle(null); return; }
      let body = "";
      let bodyBytes = 0;
      res.on("data", (chunk) => {
        bodyBytes += chunk.length;
        // Response-size cap: `timeout` above is a socket INACTIVITY timeout, so
        // an endpoint that keeps trickling bytes would otherwise let `body`
        // grow unbounded. Abort and degrade rather than accumulate forever.
        if (bodyBytes > REGISTRY_MAX_RESPONSE_BYTES) {
          req.destroy();
          settle(null);
          return;
        }
        body += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          const tagVersions = Object.values(parsed?.["dist-tags"] ?? {}).filter(isPlausibleDistTagVersion);
          if (tagVersions.length === 0) { settle(null); return; }
          settle(tagVersions.reduce((max, v) => (compareSemver(v, max) > 0 ? v : max)));
        } catch {
          settle(null);
        }
      });
    });
    req.on("timeout", () => { req.destroy(); settle(null); });
    req.on("error", () => settle(null));
    // Wall-clock deadline: `timeout` above only fires on socket INACTIVITY, so
    // a slow-drip response that keeps resetting it would otherwise hang this
    // promise (and `doctor`) indefinitely. This is a hard ceiling regardless
    // of activity.
    deadline = setTimeout(() => { req.destroy(); settle(null); }, timeoutMs);
  });
}
