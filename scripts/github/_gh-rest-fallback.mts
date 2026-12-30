// Minimal REST fallback transport for gh-less sessions:
// gate-evidence reads normally shell out to the `gh` binary. When that binary is
// not on PATH (spawn ENOENT — never an auth/rate-limit/network failure, which must
// still surface as a real error), the read-only evidence detector falls back to
// calling GitHub's REST API directly over a bearer token from GH_TOKEN or
// GITHUB_TOKEN. This lets a remote/MCP session with no gh CLI installed still
// verify gate evidence instead of having no option but to bypass the check.
const GITHUB_API_BASE = "https://api.github.com";

export function isGhBinaryMissing(error: unknown) {
  return Boolean(error) && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT"; // cast: a truthy object.
}

function resolveToken(env: NodeJS.ProcessEnv | undefined) {
  const token = env?.GH_TOKEN || env?.GITHUB_TOKEN;
  return typeof token === "string" && token.trim().length > 0 ? token.trim() : null;
}

function authHeaders(env: NodeJS.ProcessEnv | undefined) {
  const token = resolveToken(env);
  if (!token) {
    throw new Error("gh binary not found and no GH_TOKEN/GITHUB_TOKEN set for the REST fallback");
  }
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

function parseNextLink(linkHeader: unknown) {
  if (typeof linkHeader !== "string" || linkHeader.length === 0) return null;
  const match = /<([^>]+)>;\s*rel="next"/.exec(linkHeader);
  return match ? match[1]! : null; // cast: the group matched.
}

export async function restGetJson(path: string, env: NodeJS.ProcessEnv | undefined, { fetchImpl = fetch } = {}): Promise<any> {
  const res = await fetchImpl(`${GITHUB_API_BASE}/${path}`, { headers: authHeaders(env) });
  if (!res.ok) {
    throw new Error(`GitHub REST fallback GET ${path} failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

// Mirrors `gh api --paginate --slurp`: follows RFC 5988 `Link: rel="next"` and
// flattens every page's array into one list.
export async function restGetPaginatedJson(path: string, env: NodeJS.ProcessEnv | undefined, { fetchImpl = fetch } = {}) {
  const all: any[] = [];
  let url: string | null = `${GITHUB_API_BASE}/${path}`;
  while (url) {
    const res: Response = await fetchImpl(url, { headers: authHeaders(env) });
    if (!res.ok) {
      throw new Error(`GitHub REST fallback GET ${url} failed: ${res.status} ${res.statusText}`);
    }
    const page = await res.json();
    if (Array.isArray(page)) {
      all.push(...page);
    }
    url = parseNextLink(res.headers.get("link"));
  }
  return all;
}

// Fetches the fields gate-evidence reads off `gh pr view --json headRefOid` /
// `--json baseRefOid,labels` in one call (`gh pr view` itself always fetches the
// full PR object; requesting a subset is a gh-side projection, not a smaller API
// call), so one REST GET covers both call sites.
export async function restFetchPrView(repo: string, pr: number | string, env: NodeJS.ProcessEnv | undefined, { fetchImpl = fetch } = {}) {
  const data = await restGetJson(`repos/${repo}/pulls/${pr}`, env, { fetchImpl });
  return {
    headRefOid: typeof data?.head?.sha === "string" ? data.head.sha : null,
    baseRefOid: typeof data?.base?.sha === "string" ? data.base.sha : null,
    baseRefName: typeof data?.base?.ref === "string" ? data.base.ref : null,
    labels: Array.isArray(data?.labels)
      ? data.labels.map((label: any) => (typeof label?.name === "string" ? label.name : label))
      : [],
  };
}
