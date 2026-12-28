// Shared plain-data Projects GraphQL fixtures for the test/projects suites.
//
// Only response literals that are byte-identical across two or more suites live
// here. Callers whose GraphQL shape genuinely differs — a realistic node id, a
// projection that omits pageInfo, a distinct project number/url, an org branch —
// keep their own explicit literal so the per-command projection differences
// (owned by the shared Projects discovery/cursor code) stay visible at the call
// site. This is plain data plus two tiny id-parameterized builders, not a
// fixture DSL: option/name/id variations are passed explicitly by the caller.

export function userPayload() {
  return { data: { user: { id: "U_kgDOABC123" } } };
}

export function noUserPayload() {
  return { data: { user: null } };
}

export function orgPayload() {
  return { data: { organization: { id: "O_kgDOXYZ789" } } };
}

// The queue Status single-select field. The option set is fixed across suites;
// only the field node id varies (opaque placeholder vs a realistic GraphQL id),
// so it is the one explicit parameter.
export function statusField(id = "PVTSSF_status", done = "Done") {
  return {
    id,
    name: "Status",
    options: [
      { id: "opt1", name: "Backlog" },
      { id: "opt2", name: "Next Up" },
      { id: "opt3", name: "In Progress" },
      { id: "opt4", name: done },
    ],
  };
}

// The discovered queue project. number/title/url are fixed across the suites
// that share this shape; only the node id varies, so it is the one parameter.
export function existingProject(id = "PVT_proj1") {
  return {
    id,
    number: 1,
    title: "Dev Loop Queue",
    url: "https://github.com/users/mfittko/projects/1",
  };
}

// The single-page fields query envelope. Suites whose projection differs (for
// example one that omits pageInfo) keep their own local shape instead.
export function fieldsResponse(fields) {
  return { data: { node: { fields: { nodes: fields, pageInfo: { hasNextPage: false } } } } };
}

// The single-page items-by-content query envelope.
export function itemsByContentResponse(items) {
  return { data: { node: { items: { nodes: items, pageInfo: { hasNextPage: false, endCursor: null } } } } };
}

// Project the named Status from a listing fixture, regardless of field order.
function onProject({ fieldValues, ...node }, projectId) {
  const status = fieldValues?.nodes.find((value) => value.field.name === "Status");
  return { isArchived: false, project: { id: projectId }, fieldValueByName: status ? { name: status.name } : null, ...node };
}

// The issue-side lookup envelope: `issueOrPullRequest(n).projectItems`.
export function issueSideItemsResponse(nodes, projectId = "PVT_proj1", pageInfo = { hasNextPage: false, endCursor: null }) {
  return {
    data: {
      repository: {
        issueOrPullRequest: { projectItems: { pageInfo, nodes: nodes.map((n) => onProject(n, projectId)) } },
      },
    },
  };
}

// A stateful gh runChild for the board calls of add-queue-item, move-queue-item and the whole-board
// listing, keyed on the query text. `board` maps an item number to its Status name (null: a card with
// no Status); a number missing from it has no card. `log` receives one { kind, number } per call.
// `failOn` names a kind ("addProjectV2ItemById" or "updateProjectV2ItemFieldValue") that exits 1.
export function boardRunChild({ board, log = [], failOn = null, repo = "owner/repo", done = "Done", labels = [], columns = [], inProgress = "In Progress" }) {
  const labelNodes = { nodes: labels.map((name) => ({ name })) };
  const field = statusField(undefined, done);
  field.options[2].name = inProgress;
  field.options.push(...columns.map((name, i) => ({ id: `extra${i}`, name })));
  const optionNames = new Map(field.options.map((o) => [o.id, o.name]));
  const project = { ...existingProject(), number: 7 };
  const ok = (data) => ({ code: 0, stdout: JSON.stringify({ data }), stderr: "" });
  return async (_command, args) => {
    const vars = Object.fromEntries(args.flatMap((arg, i) => {
      if (!["--field", "--raw-field"].includes(args[i - 1]) || arg.startsWith("query=")) return [];
      return [arg.split(/=(.*)/s).slice(0, 2)];
    }));
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    const kind = ["addProjectV2ItemById", "updateProjectV2ItemFieldValue", "projectItems(", "items(first:100", "projectsV2(", "fields(first", "{ id }", "issueOrPullRequest"].find((k) => query.includes(k));
    const number = Number(vars.number ?? String(vars.contentId ?? vars.itemId ?? "").replace(/^\D+_/, ""));
    log.push({ kind, number });
    if (kind === failOn) return { code: 1, stdout: "", stderr: "gh: simulated board failure" };
    if (kind === "{ id }") return ok({ user: { id: "U_1" } });
    if (kind === "projectsV2(") return ok({ user: { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [project] } } });
    if (kind === "fields(first") return ok(fieldsResponse([field]).data);
    if (kind === "items(first:100") return ok(itemsByContentResponse([]).data);
    if (kind === "issueOrPullRequest") return ok({ repository: { issueOrPullRequest: { id: `I_${number}`, __typename: "Issue", labels: labelNodes } } });
    if (kind === "addProjectV2ItemById") {
      board.set(number, null);
      return ok({ addProjectV2ItemById: { item: { id: `PVTI_${number}` } } });
    }
    if (kind === "updateProjectV2ItemFieldValue") {
      board.set(number, optionNames.get(vars.optionId));
      return ok({ updateProjectV2ItemFieldValue: { projectV2Item: { id: `PVTI_${number}` } } });
    }
    const nodes = board.has(number) ? [{
      id: `PVTI_${number}`,
      fieldValues: { nodes: board.get(number) === null ? [] : [{ field: { id: "PVTSSF_status", name: "Status" }, name: board.get(number) }] },
      content: { __typename: "Issue", number, repository: { nameWithOwner: repo }, labels: labelNodes },
    }] : [];
    return ok(issueSideItemsResponse(nodes, project.id).data);
  };
}

// The direct item node lookup envelope: `node(id)` as a ProjectV2Item. A null
// node models an unknown id.
export function itemNodeResponse(node, projectId = "PVT_proj1") {
  return { data: { node: node ? onProject(node, projectId) : null } };
}
