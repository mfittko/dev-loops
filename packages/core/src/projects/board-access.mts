// Projects V2 board policy over the board reads and writes of gh-wire: repository check, project,
// field and item lookup and the result of a write.
//
// Project, item, field and value are parameters. It holds no queue policy, settings read,
// cache or result shaping: each caller owns those and passes a `client`.
// It imports only the gh transport and repo slugs; dev-loops callers import queue-board-access.mts, which
// loads the throttle settings and binds the field name.
import {
  createGitHubClient,
  getItemsOfContent,
  getOwnerId,
  getProjectItem,
  listProjectFields,
  listProjects,
} from "../github/board-transport.mts";
import { repoSlugEquals } from "../github/repo-slug.mts";

/** A parsed `--item` word: an issue or PR number, or a project item node id. */
export type ItemRef = { kind: "number"; value: number } | { kind: "id"; value: string };

/** A parsed `--project` word. */
export type ProjectRef =
  | { kind: "number"; value: number }
  | { kind: "id"; value: string }
  | { kind: "uri"; number: number; owner: string; ownerKind: "user" | "org" };

/** A parsed board selector: a project ref, else a board title. */
export interface ProjectSelector {
  projectRef: ProjectRef | null;
  projectTitle: string | null;
}

// The wait of a secondary rate limit is longer than the deadline of any caller, or ends at it.
const refuseBackoff = () => Promise.reject(new Error("gh rate limit or transport failure: the backoff retry would end after the board deadline"));

/** The client of one board operation. `signal` is its deadline; with one, no request is repeated. */
export async function openBoard({ env = process.env, signal }: { env?: any; signal?: AbortSignal } = {}) {
  const client = await createGitHubClient({ env, signal, sleep: signal && refuseBackoff });
  // The wait between two retries does not end at the deadline, so none starts.
  if (signal) client.hook.before("request", (sent: any) => { sent.request = { ...sent.request, retries: 0 }; });
  return client;
}

/** The data of a board write. A rejected or unknown write throws the error of GitHub. */
export function writtenData(outcome: any, advice = "run `queue list` to read the board before you repeat it"): any {
  if (outcome.result === "confirmed") return outcome.data;
  if (outcome.result === "unknown") {
    outcome.error.message += ` The result of the write is unknown: ${advice}.`;
  }
  throw outcome.error;
}

// ── Repository validation ──────────────────────────────────────────────────

const OWNER_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
const REPO_NAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?$/;

/**
 * Validate a `--repo` value as exactly `owner/name`. Throws INVALID_REPO on
 * empty/missing input, leading/trailing whitespace, a missing slash, or an
 * owner/name that fails GitHub's slug shape. Returns the input unchanged on
 * success. This is the strict Projects repository acceptance rule — narrower
 * than the general repo-slug parser, which is intentionally not substituted.
 */
export function validateProjectsRepo(repo: unknown): string {
  if (!repo || typeof repo !== "string") {
    throw Object.assign(new Error("--repo is required"), { code: "INVALID_REPO" });
  }
  const trimmed = repo.trim();
  if (trimmed !== repo) {
    throw Object.assign(
      new Error(`--repo must not have leading/trailing whitespace, got "${repo}"`),
      { code: "INVALID_REPO" },
    );
  }
  const slashIdx = repo.indexOf("/");
  if (slashIdx === -1) {
    throw Object.assign(new Error(`--repo must be exactly owner/name, got "${repo}"`), { code: "INVALID_REPO" });
  }
  const owner = repo.slice(0, slashIdx);
  const name = repo.slice(slashIdx + 1);
  if (!owner || !name || !OWNER_RE.test(owner) || !REPO_NAME_RE.test(name)) {
    throw Object.assign(new Error(`--repo must be exactly owner/name, got "${repo}"`), { code: "INVALID_REPO" });
  }
  return repo;
}

// ── Project discovery ──────────────────────────────────────────────────────

/**
 * Resolve a board owner login to its node id and kind. The user namespace is probed first;
 * a GRAPHQL_ERROR answer (an org login is no user) falls through to the org namespace, and any
 * other error is rethrown. A login that is neither fails closed with NO_USER_ID, with the error
 * of the org probe as `cause`.
 */
export async function resolveBoardOwner(login: string, client: any): Promise<{ id: string; kind: "user" | "org" }> {
  let cause: unknown;
  for (const kind of ["user", "org"] as const) {
    try {
      const id = await getOwnerId(client, login, kind);
      if (id) return { id, kind };
      cause = undefined;
    } catch (error: any) {
      if (error?.code !== "GRAPHQL_ERROR") throw error;
      cause = error;
    }
  }
  throw Object.assign(new Error(`Could not resolve owner ID for "${login}"`), { code: "NO_USER_ID", cause });
}

/**
 * Discover every ProjectV2 (id/number/title/url) owned by `login`; `kind` "org" selects the
 * organization root. Returns raw nodes, which can include null entries.
 */
export const discoverProjects = (login: string, kind: string, client: any) =>
  listProjects(client, { login, kind: kind === "org" ? "org" : "user" });

// Find the project in `projects` matching the resolved selector; throws
// PROJECT_NOT_FOUND (desc: "<id>" / number N / title "T" / URI number N under "<owner>").
export function findProject(projects: any[], { projectRef, projectTitle }: ProjectSelector, owner: string) {
  let project;
  if (projectRef) {
    if (projectRef.kind === "id") {
      project = projects.find((p) => p.id === projectRef.value);
    } else if (projectRef.kind === "uri") {
      project = projects.find((p) => p.number === projectRef.number);
    } else {
      project = projects.find((p) => p.number === projectRef.value);
    }
  } else {
    project = projects.find((p) => p.title === projectTitle);
  }
  if (!project) {
    const desc = projectRef
      ? (projectRef.kind === "id"
          ? `"${projectRef.value}"`
          : projectRef.kind === "uri"
            ? `URI number ${projectRef.number} under "${projectRef.owner}"`
            : `number ${projectRef.value}`)
      : `title "${projectTitle}"`;
    throw Object.assign(
      new Error(`Project ${desc} not found under owner "${owner}"`),
      { code: "PROJECT_NOT_FOUND" },
    );
  }
  return project;
}

/**
 * Resolve the board for `selector` (`{ projectRef, projectTitle }`, where
 * `projectRef` is `{ kind, value }` or a URI's `{ kind, number, owner, ownerKind }`).
 * A board URI encodes its owner and kind, which skips the owner lookup and overrides the
 * repo-derived owner so cross-scope boards resolve unambiguously.
 */
export async function resolveBoardProject({ owner, selector, client }: { owner: string; selector: ProjectSelector; client: any }) {
  const uri = selector.projectRef?.kind === "uri" ? selector.projectRef : null;
  const projectOwner = uri ? uri.owner : owner;
  const ownerKind = uri ? uri.ownerKind : (await resolveBoardOwner(owner, client)).kind;
  const projects = await discoverProjects(projectOwner, ownerKind, client);
  return findProject(projects, selector, projectOwner);
}

/**
 * Resolve the single-select field `fieldName` and, when `optionName` is given,
 * the option with that name. Throws FIELD_NOT_FOUND or COLUMN_NOT_FOUND.
 * Returns `{ field, option }` (option is null without an option name).
 */
export async function resolveFieldOption({ project, fieldName, optionName = null, client }: {
  project: any; fieldName: string; optionName?: string | ((names: string[]) => string) | null; client: any;
}) {
  const fieldNodes = await listProjectFields(client, project.id);
  const field = fieldNodes.find((f) => f.name === fieldName && f.options);
  if (!field) {
    throw Object.assign(
      new Error(`${fieldName} field not found in project "${project.title}" (number ${project.number})`),
      { code: "FIELD_NOT_FOUND" },
    );
  }
  if (optionName === null) return { field, option: null };
  // A function picks the name from the options that the board has.
  // `!`: the `find` above keeps only a field with options
  const wanted = typeof optionName === "function" ? optionName(field.options!.map((o: any) => o.name)) : optionName;
  const option = field.options!.find((o: any) => o.name === wanted);
  if (!option) {
    const available = field.options!.map((o: any) => o.name).join(", ");
    throw Object.assign(
      new Error(`Column "${wanted}" not found in ${fieldName} field. Available: ${available}`),
      { code: "COLUMN_NOT_FOUND" },
    );
  }
  return { field, option };
}

// ── Field value extraction ─────────────────────────────────────────────────

/**
 * Read the value of `fieldName` on a resolved item or scan a board listing's field values.
 * A resolved item holds only the field that resolveProjectItem read, so the
 * caller passes the same `fieldName`.
 */
export function readFieldValue(node: any, fieldName: string) {
  if (node?.fieldValueByName !== undefined) return node.fieldValueByName?.name ?? null;
  const fvs = node?.fieldValues?.nodes ?? [];
  for (const fv of fvs) {
    if (fv && fv.field && fv.field.name === fieldName) return fv.name;
  }
  return null;
}

// ── Single item resolution ─────────────────────────────────────────────────

function itemNotFound(message: string) {
  return Object.assign(new Error(message), { code: "ITEM_NOT_FOUND" });
}

function checkedItem(node: any, errors: unknown[] | undefined, fieldName: string) {
  const value = node.fieldValueByName;
  // Only an explicit null in a successful response establishes an empty field.
  if (value === null && !errors?.length) return node;
  if (typeof value?.name === "string" && value.name.trim()) return node;
  throw Object.assign(new Error(`${fieldName} lookup failed for project item ${node.id}`), { code: "GH_API_ERROR" });
}

/**
 * Throw GRAPHQL_ERROR for any GraphQL error in `payload` other than NOT_FOUND.
 * Use it on a read with `errors` where NOT_FOUND means "no such entity" and
 * every other error must keep its message.
 */
export function assertOnlyNotFoundErrors(payload: any) {
  const other = (payload?.errors ?? []).filter((e: any) => e?.type !== "NOT_FOUND");
  if (other.length > 0) {
    throw Object.assign(
      new Error(`GraphQL errors: ${other.map((e: any) => e.message).join("; ")}`),
      { code: "GRAPHQL_ERROR", errors: other },
    );
  }
}

/**
 * Resolve one project item without the whole-board `ProjectV2.items` listing,
 * which can lag behind GitHub by hours and omit newly added items.
 *
 *   - number ref: read the issue or PR's own `projectItems` and pick the
 *     unarchived item on `projectId`.
 *   - id ref: look the item node up directly, then verify that it belongs to
 *     `projectId` and that its content is in `repo`.
 *
 * Every miss or mismatch fails closed with code ITEM_NOT_FOUND. Returns a node
 * with a verified `fieldName` value in fieldValueByName, or throws if it is inconclusive.
 *
 * `projectTitle` is shown in ITEM_NOT_FOUND messages when present, `repo` is a
 * validated `owner/name`, `itemRef` is a content number or item node id, and
 * `fieldName` is the single-select field to read.
 */
export async function resolveProjectItem({ projectId, projectTitle, repo, itemRef, fieldName, client }: {
  projectId: string; projectTitle?: string; repo: string; itemRef: ItemRef; fieldName: string; client: any;
}) {
  const projectLabel = projectTitle ?? projectId;
  if (itemRef.kind === "number") {
    const [owner, name] = repo.split("/");
    let after = null;
    const seen = new Set<string>();
    while (true) {
      const payload = await getItemsOfContent(client, { owner, name, number: itemRef.value, fieldName, after });
      const content = payload?.data?.repository?.issueOrPullRequest;
      const connection = content?.projectItems;
      if (content && !connection && !payload.errors?.length) {
        throw Object.assign(new Error("Invalid projectItems payload: projectItems is missing"), { code: "GH_API_ERROR" });
      }
      // A page without `nodes` is never an empty page: the add would move a present card.
      if (connection && !Array.isArray(connection.nodes)) {
        throw Object.assign(new Error("Invalid projectItems payload: nodes is missing"), { code: "GH_API_ERROR" });
      }
      if (connection && typeof connection.pageInfo?.hasNextPage !== "boolean") {
        throw Object.assign(new Error("Invalid projectItems payload: pageInfo.hasNextPage is missing"), { code: "GH_API_ERROR" });
      }
      const match = (connection?.nodes ?? []).find((n: any) => n && n.project?.id === projectId && !n.isArchived);
      // Other boards can be unreadable. A populated value on this board still
      // wins, but a null in a partial response cannot authorize a write.
      if (match) return checkedItem(match, payload.errors, fieldName);
      const pageInfo = connection?.pageInfo ?? {};
      if (!pageInfo.hasNextPage) {
        assertOnlyNotFoundErrors(payload);
        throw itemNotFound(`Item #${itemRef.value} not found in project "${projectLabel}" for repo "${repo}"`);
      }
      if (!pageInfo.endCursor) {
        throw Object.assign(
          new Error("Invalid projectItems payload: hasNextPage is true but endCursor is missing"),
          { code: "GH_API_ERROR" },
        );
      }
      after = pageInfo.endCursor;
      if (seen.has(after)) {
        throw Object.assign(new Error("Invalid projectItems payload: endCursor repeated"), { code: "GH_API_ERROR" });
      }
      seen.add(after);
    }
  }

  const payload = await getProjectItem(client, { id: itemRef.value, fieldName });
  assertOnlyNotFoundErrors(payload);
  const node = payload?.data?.node;
  if (!node?.id || node.isArchived) {
    throw itemNotFound(`Item "${itemRef.value}" not found in project "${projectLabel}" for repo "${repo}"`);
  }
  if (node.project?.id !== projectId) {
    throw itemNotFound(
      `Item "${itemRef.value}" belongs to project "${node.project?.id ?? "(unknown)"}", not "${projectId}"`,
    );
  }
  const itemRepo = node.content?.repository?.nameWithOwner ?? null;
  if (!repoSlugEquals(itemRepo, repo)) {
    throw itemNotFound(`Item "${itemRef.value}" is for repo "${itemRepo ?? "(none)"}", not "${repo}"`);
  }
  return checkedItem(node, payload.errors, fieldName);
}
