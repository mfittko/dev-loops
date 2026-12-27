/**
 * Pull request fields under the names of `gh pr view --json`: the GraphQL selection of each field and
 * the mapping of its answer. A field of the answer that was selected and is not there is an error.
 */

/** `answer[key]`, which may be null. A missing key is an error. */
export function need(answer: any, key: string): any {
  if (answer === null || typeof answer !== "object" || !(key in answer)) {
    throw new Error(`The answer of GitHub has no field ${key}.`);
  }
  return answer[key];
}

/** `answer[key]`, which must be a list. */
export function needList(answer: any, key: string): any[] {
  const value = need(answer, key);
  if (!Array.isArray(value)) throw new Error(`The field ${key} of the answer of GitHub is not a list.`);
  return value;
}

const ACTOR = "{login ... on User{id name}}";

// As `gh` does: an actor that is no user, also a deleted one (null), prints as a bot.
const actor = (value: any) => {
  const login = value === null ? "" : need(value, "login");
  return value?.id
    ? { id: value.id, is_bot: false, login, name: value.name ?? "" }
    : { is_bot: true, login: `app/${login}` };
};

// As `gh` does: an organization has no name here, an empty name is left out, and a deleted owner is an empty login.
const owner = (value: any) =>
  value === null ? { login: "" } : { id: value.id, ...(value.name && { name: value.name }), login: need(value, "login") };

const connection = (value: any): any[] => needList(value, "nodes");

// `gh` prints an empty text where GraphQL answers null.
const withText = (key: string) => (row: any) => ({ ...row, [key]: row[key] ?? "" });

interface PrField {
  select?: string;
  map?: (value: any) => unknown;
}

const PR_FIELD_TABLE: Record<string, PrField> = {
  ...Object.fromEntries(
    [
      "additions", "baseRefName", "baseRefOid", "body", "changedFiles", "closed", "closedAt", "createdAt", "deletions",
      "headRefName", "headRefOid", "id", "isCrossRepository", "isDraft", "maintainerCanModify", "mergeStateStatus",
      "mergeable", "mergedAt", "number", "state", "title", "updatedAt", "url",
    ].map((name) => [name, {}]),
  ),
  reviewDecision: { map: (value) => value ?? "" },
  author: { select: `author${ACTOR}`, map: actor },
  mergedBy: { select: `mergedBy${ACTOR}`, map: (value) => value && actor(value) },
  assignees: { select: "assignees(first:100){nodes{id login name databaseId}}", map: (value) => connection(value).map(withText("name")) },
  labels: { select: "labels(first:100){nodes{id name description color}}", map: (value) => connection(value).map(withText("description")) },
  closingIssuesReferences: {
    select: "closingIssuesReferences(first:100){nodes{id number url repository{id name owner{id login}}}}",
    map: connection,
  },
  headRepository: { select: "headRepository{id name nameWithOwner}" },
  headRepositoryOwner: { select: "headRepositoryOwner{id login ... on User{name}}", map: owner },
  mergeCommit: { select: "mergeCommit{oid}" },
  potentialMergeCommit: { select: "potentialMergeCommit{oid}" },
  milestone: { select: "milestone{number title description dueOn}", map: (value) => value && withText("description")(value) },
};

export const PR_FIELD_NAMES: readonly string[] = Object.keys(PR_FIELD_TABLE).sort();

export function prSelection(fields: readonly string[]): string {
  const unknown = fields.filter((name) => !Object.hasOwn(PR_FIELD_TABLE, name));
  if (unknown.length > 0) {
    throw new Error(`Unknown pull request field: ${unknown.join(", ")}. Available fields: ${PR_FIELD_NAMES.join(", ")}`);
  }
  return fields.map((name) => PR_FIELD_TABLE[name].select ?? name).join(" ");
}

export function mapPr(node: any, fields: readonly string[]): Record<string, unknown> {
  // `gh` prints the fields in alphabetical order.
  return Object.fromEntries([...fields].sort().map((name) => {
    const value = need(node, name);
    return [name, PR_FIELD_TABLE[name].map?.(value) ?? value];
  }));
}
