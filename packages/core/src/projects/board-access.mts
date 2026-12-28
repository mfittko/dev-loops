// Projects V2 board field and position access: repository check, pagination, project,
// field and item lookup, item listings and the field and position mutations.
//
// Project, item, field and value are parameters. It holds no queue policy, settings read,
// cache, result shaping or runner: each caller passes `runChild` and owns those.
// It imports only the gh transport; dev-loops callers import queue-board-access.mts, which
// loads the throttle settings and binds the field name.
import { ghGraphql, resolveOwner } from "../github/gh.mts";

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
export function validateProjectsRepo(repo) {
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

// ── Generic connection cursor traversal ────────────────────────────────────

/**
 * Walk a GraphQL Relay-style connection to completion, accumulating every
 * page's `nodes` in order. Each caller supplies the query, the base variables
 * (the `$after` cursor is injected only once a page reports one), and a
 * `selectConnection(payload)` selector that returns the `{ nodes, pageInfo }`
 * connection for that query. `entity` names the connection in the malformed
 * -page error only.
 *
 * Preserved boundary semantics (identical to every migrated copy):
 *   - pages are concatenated in returned order (position/continuation order)
 *   - `after` is set from `pageInfo.endCursor` only when `hasNextPage` is true
 *   - a page that reports `hasNextPage` with no `endCursor` fails closed with
 *     code GH_API_ERROR (an unpaginatable continuation is never silently
 *     truncated)
 *
 * @param {object} opts
 * @param {string} opts.query
 * @param {object} [opts.variables]
 * @param {(payload:any)=>any} opts.selectConnection
 * @param {object} opts.env
 * @param {Function} opts.runChild
 * @param {string} [opts.entity]
 * @returns {Promise<any[]>}
 */
export async function paginateNodes({ query, variables = {}, selectConnection, env, runChild, entity = "connection" }) {
  const acc = [];
  let after = null;
  while (true) {
    const vars = { ...variables };
    if (after) vars.after = after;
    const payload = await ghGraphql(query, vars, env, runChild);
    const connection = selectConnection(payload);
    const nodes = connection?.nodes ?? [];
    acc.push(...nodes);
    const pageInfo = connection?.pageInfo ?? {};
    if (!pageInfo.hasNextPage) break;
    if (!pageInfo.endCursor) {
      throw Object.assign(
        new Error(`Invalid ${entity} payload: hasNextPage is true but endCursor is missing`),
        { code: "GH_API_ERROR" },
      );
    }
    after = pageInfo.endCursor;
  }
  return acc;
}

// ── Project discovery ──────────────────────────────────────────────────────

const LIST_USER_PROJECTS = [
  "query($login:String!, $after:String) {",
  "  user(login:$login) {",
  "    projectsV2(first:50, after:$after) {",
  "      pageInfo { hasNextPage endCursor }",
  "      nodes { id number title url }",
  "    }",
  "  }",
  "}",
].join("\n");

const LIST_ORG_PROJECTS = [
  "query($login:String!, $after:String) {",
  "  organization(login:$login) {",
  "    projectsV2(first:50, after:$after) {",
  "      pageInfo { hasNextPage endCursor }",
  "      nodes { id number title url }",
  "    }",
  "  }",
  "}",
].join("\n");

/**
 * Discover every ProjectV2 (id/number/title/url) owned by `login`, resolving
 * the user vs organization query from `kind` ("org" selects the organization
 * root, anything else the user root). Traverses all pages. Returns raw nodes,
 * which can include null entries.
 */
export function discoverProjects(login, kind, env, runChild) {
  const isOrg = kind === "org";
  return paginateNodes({
    query: isOrg ? LIST_ORG_PROJECTS : LIST_USER_PROJECTS,
    variables: { login },
    selectConnection: (payload) =>
      isOrg ? payload?.data?.organization?.projectsV2 : payload?.data?.user?.projectsV2,
    env,
    runChild,
    entity: "projects list",
  });
}

// Find the project in `projects` matching the resolved selector; throws
// PROJECT_NOT_FOUND (desc: "<id>" / number N / title "T" / URI number N under "<owner>").
export function findProject(projects, { projectRef, projectTitle }, owner) {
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

// ── Field listing ──────────────────────────────────────────────────────────

const GET_PROJECT_FIELDS = [
  "query($projectId:ID!, $after:String) {",
  "  node(id:$projectId) {",
  "    ... on ProjectV2 {",
  "      fields(first:50, after:$after) {",
  "        pageInfo { hasNextPage endCursor }",
  "        nodes {",
  "          ... on ProjectV2SingleSelectField {",
  "            id name",
  "            options { id name }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

/**
 * List every single-select field (id/name + `options{id name}`) on a project,
 * traversing all pages. An operation that needs a wider option projection
 * (such as option color or description) calls `paginateNodes` with its own
 * field query.
 */
export function listProjectFields(projectId, env, runChild) {
  return paginateNodes({
    query: GET_PROJECT_FIELDS,
    variables: { projectId },
    selectConnection: (payload) => payload?.data?.node?.fields,
    env,
    runChild,
    entity: "fields",
  });
}

/**
 * Resolve the board for `selector` (`{ projectRef, projectTitle }`, where
 * `projectRef` is `{ kind, value }` or a URI's `{ kind, number, owner, ownerKind }`).
 * A board URI encodes its owner and kind, which skips the owner lookup and overrides the
 * repo-derived owner so cross-scope boards resolve unambiguously.
 */
export async function resolveBoardProject({ owner, selector, env, runChild }) {
  const uri = selector.projectRef?.kind === "uri" ? selector.projectRef : null;
  const projectOwner = uri ? uri.owner : owner;
  const ownerKind = uri ? uri.ownerKind : (await resolveOwner(owner, env, runChild)).kind;
  const projects = await discoverProjects(projectOwner, ownerKind, env, runChild);
  return findProject(projects, selector, projectOwner);
}

/**
 * Resolve the single-select field `fieldName` and, when `optionName` is given,
 * the option with that name. Throws FIELD_NOT_FOUND or COLUMN_NOT_FOUND.
 * Returns `{ field, option }` (option is null without an option name).
 */
export async function resolveFieldOption({ project, fieldName, optionName = null, env, runChild }: {
  project: any; fieldName: string; optionName?: string | ((names: string[]) => string) | null; env?: any; runChild?: any;
}) {
  const fieldNodes = await listProjectFields(project.id, env, runChild);
  const field = fieldNodes.find((f) => f.name === fieldName && f.options);
  if (!field) {
    throw Object.assign(
      new Error(`${fieldName} field not found in project "${project.title}" (number ${project.number})`),
      { code: "FIELD_NOT_FOUND" },
    );
  }
  if (optionName === null) return { field, option: null };
  // A function picks the name from the options that the board has.
  const wanted = typeof optionName === "function" ? optionName(field.options.map((o) => o.name)) : optionName;
  const option = field.options.find((o) => o.name === wanted);
  if (!option) {
    const available = field.options.map((o) => o.name).join(", ");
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
export function readFieldValue(node, fieldName) {
  if (node?.fieldValueByName !== undefined) return node.fieldValueByName?.name ?? null;
  const fvs = node?.fieldValues?.nodes ?? [];
  for (const fv of fvs) {
    if (fv && fv.field && fv.field.name === fieldName) return fv.name;
  }
  return null;
}

// ── Item listings ──────────────────────────────────────────────────────────

const GET_PROJECT_ITEMS = [
  "query($projectId:ID!, $after:String) {",
  "  node(id:$projectId) {",
  "    ... on ProjectV2 {",
  "      items(first:100, after:$after) {",
  "        pageInfo { hasNextPage endCursor }",
  "        nodes {",
  "          id",
  "          fieldValues(first:20) {",
  "            nodes {",
  "              ... on ProjectV2ItemFieldSingleSelectValue {",
  "                field { ... on ProjectV2SingleSelectField { id name } }",
  "                name",
  "              }",
  "            }",
  "          }",
  "          content {",
  "            __typename",
  "            ... on Issue { number title url id state }",
  "            ... on PullRequest { number title url id state }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}"
].join("\n");

const GET_PROJECT_ITEMS_BY_CONTENT = [
  "query($projectId:ID!, $after:String) {",
  "  node(id:$projectId) {",
  "    ... on ProjectV2 {",
  "      items(first:100, after:$after, orderBy:{field:POSITION, direction:ASC}) {",
  "        pageInfo { hasNextPage endCursor }",
  "        nodes {",
  "          id",
  "          fieldValues(first:20) {",
  "            nodes {",
  "              ... on ProjectV2ItemFieldSingleSelectValue {",
  "                field { ... on ProjectV2SingleSelectField { id name } }",
  "                name",
  "              }",
  "            }",
  "          }",
  "          content {",
  "            ... on Issue { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }",
  "            ... on PullRequest { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

function listItems(query, projectId, env, runChild) {
  return paginateNodes({
    query,
    variables: { projectId },
    selectConnection: (payload) => payload?.data?.node?.items,
    env,
    runChild,
    entity: "items",
  });
}

/** Read every board item with its content title, url and state. */
export function listItemsWithState(projectId, env, runChild) {
  return listItems(GET_PROJECT_ITEMS, projectId, env, runChild);
}

/** Read every board item in position order. */
export function listItemsByPosition(projectId, env, runChild) {
  return listItems(GET_PROJECT_ITEMS_BY_CONTENT, projectId, env, runChild);
}

// ── Mutations ──────────────────────────────────────────────────────────────

const UPDATE_ITEM_FIELD = [
  "mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!, $optionId:String!) {",
  "  updateProjectV2ItemFieldValue(input:{projectId:$projectId, itemId:$itemId, fieldId:$fieldId, value:{singleSelectOptionId:$optionId}}) {",
  "    projectV2Item {",
  "      id",
  "    }",
  "  }",
  "}"
].join("\n");

const UPDATE_ITEM_POSITION = [
  "mutation($projectId:ID!, $itemId:ID!, $afterId:ID) {",
  "  updateProjectV2ItemPosition(input:{projectId:$projectId, itemId:$itemId, afterId:$afterId}) {",
  "    clientMutationId",
  "  }",
  "}",
].join("\n");

/** The mutation that sets one single-select field of one item to an option. */
export function fieldOptionMutation(projectId, itemId, fieldId, optionId) {
  return { query: UPDATE_ITEM_FIELD, variables: { projectId, itemId, fieldId, optionId } };
}

/** The position mutation for one item; a null `afterId` moves it to the top. */
export function positionMutation(projectId, itemId, afterId) {
  return { query: UPDATE_ITEM_POSITION, variables: afterId ? { projectId, itemId, afterId } : { projectId, itemId } };
}

// ── Single item resolution ─────────────────────────────────────────────────

// Both single-item lookups need the field value even when many other fields are set.
const itemFields = (fieldName) => [
  "id isArchived project { id }",
  `fieldValueByName(name: ${JSON.stringify(fieldName)}) { ... on ProjectV2ItemFieldSingleSelectValue { name } }`,
  "content {",
  "  ... on Issue { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }",
  "  ... on PullRequest { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }",
  "}",
].join("\n");

const itemsByContentNumberQuery = (fields) => [
  "query($owner:String!, $name:String!, $number:Int!, $after:String) {",
  "  repository(owner:$owner, name:$name) {",
  "    issueOrPullRequest(number:$number) {",
  `      ... on Issue { projectItems(first:100, after:$after, includeArchived:false) { pageInfo { hasNextPage endCursor } nodes { ${fields} } } }`,
  `      ... on PullRequest { projectItems(first:100, after:$after, includeArchived:false) { pageInfo { hasNextPage endCursor } nodes { ${fields} } } }`,
  "    }",
  "  }",
  "}",
].join("\n");

const itemByIdQuery = (fields) => [
  "query($id:ID!) {",
  `  node(id:$id) { ... on ProjectV2Item { ${fields} } }`,
  "}",
].join("\n");

function itemNotFound(message) {
  return Object.assign(new Error(message), { code: "ITEM_NOT_FOUND" });
}

function checkedItem(node, errors, fieldName) {
  const value = node.fieldValueByName;
  // Only an explicit null in a successful response establishes an empty field.
  if (value === null && !errors?.length) return node;
  if (typeof value?.name === "string" && value.name.trim()) return node;
  throw Object.assign(new Error(`${fieldName} lookup failed for project item ${node.id}`), { code: "GH_API_ERROR" });
}

/**
 * Throw GRAPHQL_ERROR for any GraphQL error in `payload` other than NOT_FOUND.
 * Use it on a `ghGraphql(..., { allowErrors: true })` payload where NOT_FOUND
 * means "no such entity" and every other error must keep its message.
 */
export function assertOnlyNotFoundErrors(payload) {
  const other = (payload?.errors ?? []).filter((e) => e?.type !== "NOT_FOUND");
  if (other.length > 0) {
    throw Object.assign(
      new Error(`GraphQL errors: ${other.map((e) => e.message).join("; ")}`),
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
 * @param {object} opts
 * @param {string} opts.projectId
 * @param {string} [opts.projectTitle]  shown in ITEM_NOT_FOUND messages when present
 * @param {string} opts.repo  validated `owner/name`
 * @param {{kind:"number"|"id", value:number|string}} opts.itemRef  content number or item node id
 * @param {string} opts.fieldName  single-select field to read
 * @param {object} opts.env
 * @param {Function} opts.runChild
 */
export async function resolveProjectItem({ projectId, projectTitle, repo, itemRef, fieldName, env, runChild }) {
  const projectLabel = projectTitle ?? projectId;
  const fields = itemFields(fieldName);
  if (itemRef.kind === "number") {
    const [owner, name] = repo.split("/");
    let after = null;
    while (true) {
      const vars = { owner, name, number: itemRef.value };
      if (after) vars.after = after;
      const payload = await ghGraphql(itemsByContentNumberQuery(fields), vars, env, runChild, { allowErrors: true });
      const connection = payload?.data?.repository?.issueOrPullRequest?.projectItems;
      const match = (connection?.nodes ?? []).find((n) => n && n.project?.id === projectId && !n.isArchived);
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
    }
  }

  const payload = await ghGraphql(itemByIdQuery(fields), { id: itemRef.value }, env, runChild, { allowErrors: true });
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
  if (itemRepo !== repo) {
    throw itemNotFound(`Item "${itemRef.value}" is for repo "${itemRepo ?? "(none)"}", not "${repo}"`);
  }
  return checkedItem(node, payload.errors, fieldName);
}
