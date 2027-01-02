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

export interface Field {
  select?: string;
  map?: (value: any) => unknown;
}

export const PR_FIELDS: Record<string, Field> = {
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
    select: "closingIssuesReferences(first:100){pageInfo{hasNextPage} nodes{id number url repository{id name owner{id login}}}}",
    map: connection,
  },
  headRepository: { select: "headRepository{id name nameWithOwner}" },
  headRepositoryOwner: { select: "headRepositoryOwner{id login ... on User{name}}", map: owner },
  mergeCommit: { select: "mergeCommit{oid}" },
  potentialMergeCommit: { select: "potentialMergeCommit{oid}" },
  milestone: { select: "milestone{number title description dueOn}", map: (value) => value && withText("description")(value) },
  reviewRequests: {
    select: "reviewRequests(first:100){nodes{requestedReviewer{__typename ... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Team{name slug organization{login}}}}}",
    // As `gh` does: a team has its organization in the slug.
    map: (value) => connection(value).map((row) => {
      const reviewer = need(row, "requestedReviewer");
      return reviewer?.__typename === "Team"
        ? { __typename: "Team", name: reviewer.name, slug: `${need(reviewer, "organization").login}/${reviewer.slug}` }
        : { __typename: reviewer?.__typename ?? "User", login: reviewer?.login ?? "" };
    }),
  },
};

// A connection that is read page by page, so a query selects it with `$after`.
const paged = (name: string, nodes: string, map: (row: any) => object) => ({
  select: `${name}(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{${nodes}}}`,
  // `gh` prints a deleted author as an empty login and only the reactions that were given.
  map: (value: any) => needList(value, "nodes").map((row) => {
    const author = need(row, "author");
    need(row, "authorAssociation");
    need(row, "body");
    return {
      ...row,
      ...map(row),
      author: { login: author === null ? "" : need(author, "login") },
      // `gh` prints a null list of reaction groups as empty.
      reactionGroups: (need(row, "reactionGroups") === null ? [] : needList(row, "reactionGroups")).filter((group) => group.users.totalCount > 0),
    };
  }),
});

const REACTIONS = "reactionGroups{content users{totalCount}}";

/** The comments, files and reviews of `gh pr view --json`. A list read of pull requests does not offer them. */
export const PAGED_FIELDS = {
  comments: paged(
    "comments",
    `id author{login} authorAssociation body createdAt includesCreatedEdit isMinimized minimizedReason ${REACTIONS} url viewerDidAuthor`,
    // A missing minimized state is an error; no reason is an empty text.
    (row) => (need(row, "isMinimized"), { minimizedReason: row.minimizedReason ?? "" }),
  ),
  reviews: paged("reviews", `id author{login} authorAssociation body submittedAt includesCreatedEdit ${REACTIONS} state commit{oid}`,
    // `gh` prints a review without a commit with an empty oid.
    (row) => (need(row, "state"), { commit: { oid: need(row, "commit")?.oid ?? "" } })),
  files: {
    select: "files(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{path additions deletions changeType}}",
    map: (value: any) => needList(value, "nodes"),
  },
};

/** The selection and the mapping of the named fields of one object. */
export function fieldTable(noun: string, table: Record<string, Field>) {
  return {
    select(fields: readonly string[]): string {
      const unknown = fields.filter((name) => !Object.hasOwn(table, name));
      if (unknown.length > 0) {
        throw new Error(`Unknown ${noun} field: ${unknown.join(", ")}. Available fields: ${Object.keys(table).sort().join(", ")}`);
      }
      return fields.map((name) => table[name].select ?? name).join(" ");
    },
    // `gh` prints the fields in alphabetical order.
    map(node: any, fields: readonly string[]): Record<string, unknown> {
      return Object.fromEntries([...fields].sort().map((name) => {
        const value = need(node, name);
        return [name, table[name].map?.(value) ?? value];
      }));
    },
  };
}

export const { select: prSelection, map: mapPr } = fieldTable("pull request", PR_FIELDS);
