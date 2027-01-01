/**
 * Projects V2 board reads and writes. Project, field, item and value are parameters: the package holds
 * no board rule. A failed, cut or refused read is an error, and so is a missing field.
 */

import type { GitHubClient } from "./client.ts";
import { sendWrite, type WriteOutcome } from "./write-result.ts";

export type BoardOwnerKind = "user" | "org";
export interface BoardMutation { query: string; variables: Record<string, string | null | object[]> }
export interface BoardColumnInput { name: string; color: string; description?: string; id?: string }
/** The data of a read and the errors that GitHub answered with it. */
export interface PartialRead { data: any; errors?: { type?: string; message: string }[] }

const graphqlError = (errors: { message: string }[]) =>
  Object.assign(new Error(`GraphQL errors: ${errors.map((entry) => entry.message).join("; ")}`), { code: "GRAPHQL_ERROR" });

function typed(error: any): Error {
  if (error?.name === "GraphqlResponseError") return graphqlError(error.errors);
  if (error && !error.code) error.code = "GH_API_ERROR";
  return error;
}

async function read(client: GitHubClient, query: string, variables: object): Promise<any> {
  try {
    return await client.graphql(query, { ...variables });
  } catch (error) {
    throw typed(error);
  }
}

// GitHub answers data and errors together when one of several boards is not readable.
async function readPartial(client: GitHubClient, query: string, variables: object): Promise<PartialRead> {
  try {
    return { data: await client.graphql(query, { ...variables }) };
  } catch (error: any) {
    if (error.name !== "GraphqlResponseError") throw typed(error);
    return { data: error.data, errors: error.errors };
  }
}

/** Send one board mutation, once. See `sendWrite` for the results. */
export async function sendBoardMutation(client: GitHubClient, { query, variables }: BoardMutation): Promise<WriteOutcome<any>> {
  const outcome = await sendWrite((request) => client.graphql(query, { ...variables, request }));
  return outcome.result === "confirmed" ? outcome : { ...outcome, error: typed(outcome.error) };
}

// The nodes of all pages of one connection, in order. A cut list is an error.
async function pages(
  client: GitHubClient,
  query: string,
  variables: object,
  select: (data: any) => any,
  entity: string,
  required: string[] = [],
): Promise<any[]> {
  const nodes: any[] = [];
  const seen = new Set<string>();
  const invalid = (detail: string) => Object.assign(new Error(`Invalid ${entity} payload: ${detail}`), { code: "GH_API_ERROR" });
  for (let after: string | null = null; ;) {
    const connection: any = select(await read(client, query, after ? { ...variables, after } : variables));
    if (!Array.isArray(connection?.nodes)) throw invalid("nodes is missing");
    for (const node of connection.nodes) for (const key of required) {
      if (node === null || typeof node !== "object" || !(key in node)) throw invalid(`${key} is missing`);
    }
    nodes.push(...connection.nodes);
    if (typeof connection.pageInfo?.hasNextPage !== "boolean") throw invalid("pageInfo.hasNextPage is missing");
    if (!connection.pageInfo.hasNextPage) return nodes;
    after = connection.pageInfo.endCursor;
    if (!after) throw invalid("hasNextPage is true but endCursor is missing");
    if (seen.has(after)) throw invalid("endCursor repeated");
    seen.add(after);
  }
}

// ── Owner, repository and project ──────────────────────────────────────────

/** The node id of a user or organization login, or null. */
export async function getOwnerId(client: GitHubClient, login: string, kind: BoardOwnerKind): Promise<string | null> {
  const root = kind === "org" ? "organization" : "user";
  const data = await read(client, `query($login:String!) {\n  ${root}(login:$login) { id }\n}`, { login });
  return data?.[root]?.id ?? null;
}

export async function getRepositoryId(client: GitHubClient, { owner, name }: { owner: string; name: string }): Promise<string | null> {
  const data = await read(client, "query($owner:String!, $name:String!) {\n  repository(owner:$owner, name:$name) {\n    id\n  }\n}", { owner, name });
  return data?.repository?.id ?? null;
}

const listProjectsQuery = (root: string) => `query($login:String!, $after:String) {
  ${root}(login:$login) {
    projectsV2(first:50, after:$after) {
      pageInfo { hasNextPage endCursor }
      nodes { id number title url closed }
    }
  }
}`;

/** Every ProjectV2 of `login`. A node can be null. */
export function listProjects(client: GitHubClient, { login, kind }: { login: string; kind: BoardOwnerKind }): Promise<any[]> {
  const root = kind === "org" ? "organization" : "user";
  return pages(client, listProjectsQuery(root), { login }, (data) => data?.[root]?.projectsV2, "projects list");
}

const PROJECT_FIELDS = `query($projectId:ID!, $after:String) {
  node(id:$projectId) {
    ... on ProjectV2 {
      fields(first:50, after:$after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on ProjectV2SingleSelectField {
            id name
            options { id name color description }
          }
        }
      }
    }
  }
}`;

/** Every field of a project. Only a single-select field holds an id, a name and options. */
export const listProjectFields = (client: GitHubClient, projectId: string): Promise<any[]> =>
  pages(client, PROJECT_FIELDS, { projectId }, (data) => data?.node?.fields, "fields");

// ── Items ──────────────────────────────────────────────────────────────────

const FIELD_VALUES = `fieldValues(first:20) {
            nodes {
              ... on ProjectV2ItemFieldSingleSelectValue {
                field { ... on ProjectV2SingleSelectField { id name } }
                name
              }
            }
          }`;

const itemsQuery = (args: string, item: string, first = 100) => `query($projectId:ID!, $after:String) {
  node(id:$projectId) {
    ... on ProjectV2 {
      items(first:${first}, after:$after${args}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ${item}
        }
      }
    }
  }
}`;

const listItems = (client: GitHubClient, query: string, projectId: string) =>
  pages(client, query, { projectId }, (data) => data?.node?.items, "items", ["id", "fieldValues", "content"]);

const ITEMS_WITH_STATE = itemsQuery("", `id
          ${FIELD_VALUES}
          content {
            __typename
            ... on Issue { number title url id state }
            ... on PullRequest { number title url id state }
          }`);

const ITEMS_BY_POSITION = itemsQuery(", orderBy:{field:POSITION, direction:ASC}", `id
          ${FIELD_VALUES}
          content {
            ... on Issue { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }
            ... on PullRequest { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }
          }`);

const ITEMS_FOR_ARCHIVE = itemsQuery(", orderBy:{field:POSITION, direction:ASC}", `id
          isArchived
          ${FIELD_VALUES}
          content {
            ... on Issue { __typename number closed closedAt repository { nameWithOwner } }
            ... on PullRequest { __typename number closed closedAt repository { nameWithOwner } }
          }`, 50);

/** Every item of a project with its content title, url and state. */
export const listProjectItems = (client: GitHubClient, projectId: string) => listItems(client, ITEMS_WITH_STATE, projectId);
/** Every item of a project in position order, with its repository and labels. */
export const listProjectItemsByPosition = (client: GitHubClient, projectId: string) => listItems(client, ITEMS_BY_POSITION, projectId);
/** Every item of a project with its archive state and the close time of its content. */
export const listArchiveItems = (client: GitHubClient, projectId: string) => listItems(client, ITEMS_FOR_ARCHIVE, projectId);

const itemFields = (fieldName: string) => `id isArchived project { id }
fieldValueByName(name: ${JSON.stringify(fieldName)}) { ... on ProjectV2ItemFieldSingleSelectValue { name } }
content {
  ... on Issue { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }
  ... on PullRequest { __typename number repository { nameWithOwner } labels(first:50) { nodes { name } } }
}`;

/** One page of the board items of an issue or pull request, with the value of `fieldName`. */
export function getItemsOfContent(
  client: GitHubClient,
  { owner, name, number, fieldName, after }: { owner: string; name: string; number: number; fieldName: string; after?: string | null },
): Promise<PartialRead> {
  const fields = itemFields(fieldName);
  const connection = `projectItems(first:100, after:$after, includeArchived:false) { pageInfo { hasNextPage endCursor } nodes { ${fields} } }`;
  const query = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$name) {
    issueOrPullRequest(number:$number) {
      ... on Issue { ${connection} }
      ... on PullRequest { ${connection} }
    }
  }
}`;
  return readPartial(client, query, { owner, name, number, ...(after && { after }) });
}

/** One board item by its node id, with the value of `fieldName`. */
export const getProjectItem = (client: GitHubClient, { id, fieldName }: { id: string; fieldName: string }): Promise<PartialRead> =>
  readPartial(client, `query($id:ID!) {\n  node(id:$id) { ... on ProjectV2Item { ${itemFields(fieldName)} } }\n}`, { id });

const CONTENT_REF = `query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    issueOrPullRequest(number:$number) {
      ... on Issue { id __typename labels(first:50) { nodes { name } } }
      ... on PullRequest { id __typename labels(first:50) { nodes { name } } }
    }
  }
}`;

/** The node id and labels of an issue or pull request. */
export const getContentRef = (client: GitHubClient, variables: { owner: string; repo: string; number: number }): Promise<PartialRead> =>
  readPartial(client, CONTENT_REF, variables);

// ── Writes ─────────────────────────────────────────────────────────────────

/** Set one single-select field of one item to an option. */
export const fieldOptionMutation = (projectId: string, itemId: string, fieldId: string, optionId: string): BoardMutation => ({
  query: `mutation($projectId:ID!, $itemId:ID!, $fieldId:ID!, $optionId:String!) {
  updateProjectV2ItemFieldValue(input:{projectId:$projectId, itemId:$itemId, fieldId:$fieldId, value:{singleSelectOptionId:$optionId}}) {
    projectV2Item {
      id
    }
  }
}`,
  variables: { projectId, itemId, fieldId, optionId },
});

/** Move one item after another; a null `afterId` moves it to the top. */
export const positionMutation = (projectId: string, itemId: string, afterId: string | null): BoardMutation => ({
  query: `mutation($projectId:ID!, $itemId:ID!, $afterId:ID) {
  updateProjectV2ItemPosition(input:{projectId:$projectId, itemId:$itemId, afterId:$afterId}) {
    clientMutationId
  }
}`,
  variables: afterId ? { projectId, itemId, afterId } : { projectId, itemId },
});

export const archiveItemMutation = (projectId: string, itemId: string): BoardMutation => ({
  query: `mutation($projectId:ID!, $itemId:ID!) {
  archiveProjectV2Item(input:{projectId:$projectId, itemId:$itemId}) {
    item { id }
  }
}`,
  variables: { projectId, itemId },
});

export const deleteItemMutation = (projectId: string, itemId: string): BoardMutation => ({
  query: `mutation($projectId:ID!, $itemId:ID!) {
  deleteProjectV2Item(input:{projectId:$projectId, itemId:$itemId}) {
    deletedItemId
  }
}`,
  variables: { projectId, itemId },
});

export const addItemMutation = (projectId: string, contentId: string): BoardMutation => ({
  query: `mutation($projectId:ID!, $contentId:ID!) {
  addProjectV2ItemById(input:{projectId:$projectId, contentId:$contentId}) {
    item {
      id
    }
  }
}`,
  variables: { projectId, contentId },
});

export const createProjectMutation = (ownerId: string, title: string): BoardMutation => ({
  query: `mutation($ownerId:ID!, $title:String!) {
  createProjectV2(input:{ownerId:$ownerId, title:$title}) {
    projectV2 {
      id
      number
      title
      url
    }
  }
}`,
  variables: { ownerId, title },
});

/** Create the single-select field `name`. GitHub takes a color as a word of the query, not as a text. */
export function createFieldMutation(projectId: string, name: string, columns: { name: string; color: string }[]): BoardMutation {
  const options = columns.map((column) => {
    if (!/^[A-Z]+$/u.test(column.color)) throw new Error(`Not a column color: ${column.color}`);
    return `    {name:${JSON.stringify(column.name)},color:${column.color},description:""}`;
  });
  return {
    query: `mutation($projectId:ID!) {
  createProjectV2Field(input:{projectId:$projectId, dataType:SINGLE_SELECT, name:${JSON.stringify(name)}, singleSelectOptions:[
${options.join(",\n")}
  ]}) {
    projectV2Field {
      ... on ProjectV2SingleSelectField {
        id
        name
      }
    }
  }
}`,
    variables: { projectId },
  };
}

/** Replace the options of a single-select field. An option with its `id` keeps the values of the items. */
export const updateFieldMutation = (fieldId: string, options: BoardColumnInput[]): BoardMutation => ({
  query: `mutation($fieldId:ID!, $options: [ProjectV2SingleSelectFieldOptionInput!]!) {
  updateProjectV2Field(input:{fieldId:$fieldId, singleSelectOptions:$options}) {
    projectV2Field {
      ... on ProjectV2SingleSelectField {
        id
        name
        options {
          id
          name
        }
      }
    }
  }
}`,
  variables: { fieldId, options },
});

export const linkProjectMutation = (projectId: string, repositoryId: string): BoardMutation => ({
  query: `mutation($projectId:ID!, $repositoryId:ID!) {
  linkProjectV2ToRepository(input:{projectId:$projectId, repositoryId:$repositoryId}) {
    clientMutationId
  }
}`,
  variables: { projectId, repositoryId },
});
