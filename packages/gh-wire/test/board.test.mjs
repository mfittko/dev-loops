// The board reads and writes against a stubbed `fetch`: no request leaves this machine.
import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  createGitHubClient, getContentRef, getOwnerId, listProjectFields, listProjectItems, positionMutation, sendBoardMutation,
} from "../src/index.ts";

/** A client that answers each request with the next entry of `answers`, `{ status, body }`. */
async function clientOf(answers) {
  const bodies = [];
  const client = await createGitHubClient({
    env: { GH_TOKEN: "local-token", DEV_LOOPS_GH_STUB: "1" },
    retryBaseMs: 1,
    fetch: async (url, options) => {
      bodies.push(JSON.parse(options.body));
      const { status = 200, body } = answers[Math.min(bodies.length, answers.length) - 1];
      return Object.defineProperty(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }), "url", { value: url });
    },
  });
  return { client, bodies };
}

const item = (id) => ({ id, fieldValues: { nodes: [] }, content: null });
const itemsPage = (nodes, pageInfo) => ({ body: { data: { node: { items: { nodes, pageInfo } } } } });

test("a board listing reads all pages and forwards the cursor", async () => {
  const { client, bodies } = await clientOf([
    itemsPage([item("a")], { hasNextPage: true, endCursor: "C1" }),
    itemsPage([item("b")], { hasNextPage: false, endCursor: null }),
  ]);
  assert.deepEqual((await listProjectItems(client, "P")).map((node) => node.id), ["a", "b"]);
  assert.deepEqual(bodies.map((body) => body.variables.after), [undefined, "C1"]);
});

test("a board listing refuses a cut list and a missing field", async () => {
  for (const [answer, message] of [
    [{ body: { data: { node: {} } } }, /Invalid items payload: nodes is missing/u],
    [itemsPage([item("a")], {}), /pageInfo\.hasNextPage is missing/u],
    [itemsPage([item("a")], { hasNextPage: true, endCursor: null }), /endCursor is missing/u],
    [itemsPage([{ id: "a", content: null }], { hasNextPage: false }), /fieldValues is missing/u],
    [itemsPage([null], { hasNextPage: false }), /id is missing/u],
  ]) {
    const { client } = await clientOf([answer]);
    await assert.rejects(listProjectItems(client, "P"), { code: "GH_API_ERROR", message });
  }
});

test("a refused permission is an error, and a partial read keeps its data and errors", async () => {
  const errors = [{ type: "FORBIDDEN", message: "Resource not accessible" }];
  const refused = await clientOf([{ body: { data: { node: null }, errors } }]);
  await assert.rejects(listProjectFields(refused.client, "P"), { code: "GRAPHQL_ERROR", message: "GraphQL errors: Resource not accessible" });
  await assert.rejects(getOwnerId((await clientOf([{ status: 403, body: { message: "Forbidden" } }])).client, "acme", "org"), { code: "GH_API_ERROR" });
  const partial = await getContentRef((await clientOf([{ body: { data: { repository: null }, errors } }])).client, { owner: "o", repo: "r", number: 1 });
  assert.deepEqual(partial, { data: { repository: null }, errors });
});

test("a board write is sent once and names its result", async () => {
  for (const [answer, result] of [
    [{ body: { data: { updateProjectV2ItemPosition: { clientMutationId: null } } } }, "confirmed"],
    [{ body: { data: { updateProjectV2ItemPosition: null }, errors: [{ type: "NOT_FOUND", message: "No item" }] } }, "rejected"],
    [{ status: 502, body: { message: "Bad gateway" } }, "unknown"],
  ]) {
    const { client, bodies } = await clientOf([answer]);
    assert.equal((await sendBoardMutation(client, positionMutation("P", "I", null))).result, result);
    assert.equal(bodies.length, 1, result);
  }
});
