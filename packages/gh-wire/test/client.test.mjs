// The Octokit client against a local HTTP server. No request leaves this machine and every file is in a temporary folder.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, test } from "bun:test";

import { configureGhThrottle, createGitHubClient, ghAsync, rateLimitedResult, readThreadPages, resetThrottleCache, sendWrite } from "../src/index.ts";

const INDEX = pathToFileURL(path.resolve(import.meta.dirname, "..", "src", "index.ts")).href;
const tmp = mkdtempSync(path.join(tmpdir(), "gh-wire-client-"));
const repo = path.join(tmp, "repo");
const servers = [];
let logs = 0;
let env;

beforeAll(() => {
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "--quiet", repo], { timeout: 30_000 }).status, 0);
});
beforeEach(() => {
  env = { PATH: process.env.PATH, GH_TOKEN: "local-token", DEVLOOPS_GH_CALL_LOG: path.join(tmp, `calls-${++logs}.jsonl`) };
  resetThrottleCache();
  configureGhThrottle({ loadIntervalMs: () => 0 });
});
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
afterAll(() => {
  configureGhThrottle({});
  resetThrottleCache();
  rmSync(tmp, { recursive: true, force: true });
});

/** `handler(request)` returns `{ status, body, headers }`, or null to end the connection without an answer. */
async function serve(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      const request = { method: req.method, url: req.url, authorization: req.headers.authorization, body: text ? JSON.parse(text) : null, at: Date.now() };
      requests.push(request);
      const answer = handler(request, requests.length);
      if (!answer) return req.socket.destroy();
      // `cut`: the headers and half a body, then the connection ends.
      if (answer.cut) {
        res.writeHead(200, { "content-type": "application/json", "content-length": "40", ...answer.headers });
        return res.write('{"data":{"reply":', () => setTimeout(() => req.socket.destroy(), 20));
      }
      res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...answer.headers });
      // `raw`: the body as it stands.
      res.end(answer.raw ?? JSON.stringify(answer.body ?? {}));
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const client = (options) => createGitHubClient({ env, cwd: repo, retryBaseMs: 1, ...options });
const logLines = () => readFileSync(env.DEVLOOPS_GH_CALL_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const SECONDARY = { status: 403, body: { message: "You have exceeded a secondary rate limit." } };
const PULL = "GET /repos/{owner}/{repo}/pulls/{pull_number}";
const pull = { owner: "o", repo: "r", pull_number: 7 };

function runNode(script, childEnv) {
  return new Promise((resolve) => {
    const child = spawn("node", ["--input-type=module", "-e", script], { cwd: repo, env: childEnv, timeout: 30_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const script = (baseUrl, body) => `
  import { createGitHubClient } from ${JSON.stringify(INDEX)};
  const octokit = await createGitHubClient({ baseUrl: ${JSON.stringify(baseUrl)} });
  ${body}`;

test("two processes of one checkout keep the interval, also after a process ended while it held a slot, and log each request", async () => {
  const { requests, baseUrl } = await serve(() => ({ body: {} }));
  const throttle = path.join(repo, "tmp", "gh-throttle");
  mkdirSync(throttle, { recursive: true });
  const lock = path.join(throttle, "lock");
  writeFileSync(lock, "999999999:ended");
  utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
  const twice = script(baseUrl, 'await octokit.request("GET /a"); await octokit.request("GET /b");');
  const started = Date.now();
  const results = await Promise.all([runNode(twice, env), runNode(twice, env)]);
  for (const result of results) assert.equal(result.status, 0, result.stderr);
  assert.ok(!existsSync(lock));
  const times = requests.map((request) => request.at).sort((a, b) => a - b);
  assert.equal(times.length, 4);
  // Four slots 500 ms apart, measured from the reservations: a late first arrival cannot shorten them.
  const next = Number(readFileSync(path.join(throttle, "next-slot"), "utf8"));
  assert.ok(next >= started + 2000, `${next - started}`);
  assert.ok(times[3] >= next - 500, `${times} ${next}`);
  assert.deepEqual(logLines().map((line) => line.subcommand).sort(), ["GET /a", "GET /a", "GET /b", "GET /b"]);
}, 60_000);

test("a log line names method, route template, number, status and kind, and a failed request has one too", async () => {
  const { baseUrl } = await serve((request) => (request.url === "/graphql" ? { body: { data: {} } } : { status: 404, body: { message: "Not Found" } }));
  const octokit = await client({ baseUrl });
  await assert.rejects(octokit.request(PULL, pull), { status: 404 });
  await octokit.graphql("query($number:Int!){ x }", { number: 9 });
  assert.deepEqual(logLines().map(({ subcommand, pr, status, kind, rateLimited }) => ({ subcommand, pr, status, kind, rateLimited })), [
    { subcommand: PULL, pr: 7, status: 404, kind: "rest", rateLimited: false },
    { subcommand: "POST /graphql", pr: 9, status: 200, kind: "graphql", rateLimited: false },
  ]);
});

test("test mode refuses a request to a host that is not local", async () => {
  for (const baseUrl of [undefined, "http://github.invalid"]) {
    const octokit = await client({ baseUrl });
    await assert.rejects(octokit.request(PULL, pull), { code: "GH_REQUEST_UNSTUBBED_IN_TEST" });
  }
});

test("a secondary rate limit waits 30 s once and repeats, for a read and for a write", async () => {
  const { requests, baseUrl } = await serve((_, count) => (count % 2 ? SECONDARY : { body: { ok: count } }));
  const sleeps = [];
  const octokit = await client({ baseUrl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual((await octokit.request(PULL, pull)).data, { ok: 2 });
  const written = await sendWrite((request) => octokit.request("POST /x", { request }));
  assert.equal(written.result, "confirmed");
  assert.equal(requests.length, 4);
  assert.deepEqual(sleeps, [30_000, 30_000]);
  assert.deepEqual(logLines().map((line) => line.rateLimited), [true, false, true, false]);
});

for (const [name, answer] of [
  ["403", SECONDARY],
  ["429 with retry-after", { status: 429, headers: { "retry-after": "60" }, body: { message: "slow down" } }],
  ["403 with only retry-after", { status: 403, headers: { "retry-after": "60" }, body: { message: "slow down" } }],
  ["a GraphQL errors field", { body: { errors: [{ message: "You have exceeded a secondary rate limit." }] } }],
]) {
  test(`a second secondary rate limit ends with RATE_LIMITED (${name})`, async () => {
    const { requests, baseUrl } = await serve(() => answer);
    const octokit = await client({ baseUrl, sleep: async () => {} });
    const error = await octokit.graphql("query{ x }").catch((caught) => caught);
    assert.equal(error.code, "RATE_LIMITED", error.message);
    assert.equal(rateLimitedResult(error).code, "RATE_LIMITED");
    assert.equal(requests.length, 2);
  });
}

for (const [name, status, body] of [
  ["REST", 403, { message: "API rate limit exceeded" }],
  ["GraphQL", 200, { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }],
  ["untyped GraphQL", 200, { errors: [{ message: "API rate limit already exceeded for user ID 1." }] }],
]) {
  test(`a used-up ${name} limit ends at once with RATE_LIMITED and names the reset time as the recovery`, async () => {
    const { requests, baseUrl } = await serve(() => ({ status, body, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" } }));
    const octokit = await client({ baseUrl, sleep: async () => assert.fail("no wait") });
    const error = await sendWrite((request) => octokit.graphql("mutation{ x }", { request })).catch((caught) => caught);
    assert.equal(error.code, "RATE_LIMITED", error.message);
    assert.equal(error.resetAt, "2030-01-01T00:00:00.000Z");
    assert.equal(error.recovery, "Run the command again after 2030-01-01T00:00:00.000Z.");
    assert.equal(requests.length, 1);
  });
}

test("a read waits once also when a server error stands between two secondary limits", async () => {
  const { requests, baseUrl } = await serve((_, count) => (count === 2 ? { status: 502 } : SECONDARY));
  const sleeps = [];
  const octokit = await client({ baseUrl, sleep: async (ms) => { sleeps.push(ms); } });
  await assert.rejects(octokit.request(PULL, pull), { code: "RATE_LIMITED" });
  assert.deepEqual(sleeps, [30_000]);
  assert.equal(requests.length, 3);
});

test("a REST limit that only the message names ends with RATE_LIMITED", async () => {
  const { requests, baseUrl } = await serve(() => ({ status: 403, body: { message: "API rate limit exceeded" } }));
  const octokit = await client({ baseUrl, sleep: async () => assert.fail("no wait") });
  await assert.rejects(sendWrite((request) => octokit.request("POST /x", { request })), { code: "RATE_LIMITED" });
  assert.equal(requests.length, 1);
});

for (const [name, body] of [
  ["a secondary limit below the mutation field", { data: { reply: null }, errors: [{ path: ["reply", "comment"], message: "You have exceeded a secondary rate limit." }] }],
  ["a secondary limit beside a stored result", { data: { reply: { id: 1 } }, errors: [{ message: "You have exceeded a secondary rate limit." }] }],
  ["a used-up limit beside a stored result", { data: { reply: { id: 1 } }, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }],
]) {
  test(`a mutation that ran is not sent again: ${name}`, async () => {
    const { requests, baseUrl } = await serve(() => ({ body }));
    const octokit = await client({ baseUrl, sleep: async () => assert.fail("no wait") });
    const written = await sendWrite((request) => octokit.graphql("mutation{ reply }", { request }));
    assert.equal(written.result, "unknown", written.error?.message);
    assert.equal(requests.length, 1);
  });
}

test("a 200 HTML page for a write is unknown, and the write is sent once", async () => {
  const { requests, baseUrl } = await serve(() => ({ raw: "<html>log in</html>", headers: { "content-type": "text/html; charset=utf-8" } }));
  const octokit = await client({ baseUrl });
  assert.equal((await sendWrite((request) => octokit.graphql("mutation{ x }", { request }))).result, "unknown");
  assert.equal((await sendWrite((request) => octokit.request("POST /x", { request }))).result, "unknown");
  assert.equal(requests.length, 2);
});

test("a diff that is cut off is repeated", async () => {
  const headers = { "content-type": "application/vnd.github.v3.diff; charset=utf-8" };
  const { requests, baseUrl } = await serve((_, count) => (count === 1 ? { cut: true, headers } : { raw: "diff --git", headers }));
  const octokit = await client({ baseUrl });
  assert.equal((await octokit.request("GET /a", { headers: { accept: "application/vnd.github.v3.diff" } })).data, "diff --git");
  assert.equal(requests.length, 2);
});

test("a complete raw+json body is returned as text after one request", async () => {
  const { requests, baseUrl } = await serve(() => ({ raw: '{"a":1}', headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" } }));
  const octokit = await client({ baseUrl });
  assert.equal((await octokit.request("GET /a")).data, '{"a":1}');
  assert.equal(requests.length, 1);
});

test("one thread read with two pages repeats a failed read", async () => {
  const page = (after) => ({ body: { data: { repository: { pullRequest: { reviewThreads: { nodes: [after ?? "first"], pageInfo: { hasNextPage: !after, endCursor: "c1" } } } } } } });
  const { requests, baseUrl } = await serve((request, count) => (count === 2 ? { status: 502 } : page(request.body.variables.after)));
  const octokit = await client({ baseUrl });
  const read = async (after) => (await octokit.graphql("query($after:String){ repository { pullRequest { reviewThreads(after:$after) { nodes pageInfo { hasNextPage endCursor } } } } }", { after })).repository.pullRequest.reviewThreads;
  assert.deepEqual(await readThreadPages(read, 2), ["first", "c1"]);
  assert.equal(requests.length, 3);
  // A later page without `nodes` refuses the whole read.
  await assert.rejects(readThreadPages(async (after) => (after ? { nodes: null } : read(null)), 2), { recovery: "Run the command again." });
});

test("a REST list follows the next page", async () => {
  const { server, baseUrl } = await serve((request) => (request.url.includes("page=2")
    ? { body: [2] }
    : { body: [1], headers: { link: `<http://127.0.0.1:${server.address().port}/items?page=2>; rel="next"` } }));
  const octokit = await client({ baseUrl });
  assert.deepEqual(await octokit.paginate("GET /items"), [1, 2]);
  await octokit.paginate(`http://127.0.0.1:${server.address().port}/repos/o/r/pulls/7/comments?page=2`);
  assert.equal(logLines().at(-1).pr, 7);
});

for (const [name, answer] of [
  ["a connection that ends after the reply is stored", null],
  ["a connection that ends inside the answer body", { cut: true }],
  ["a server error", { status: 502 }],
  ["a request timeout", { status: 408 }],
  ["a 200 object without data and errors", { body: { message: "login required" } }],
  ["a 200 empty object", { body: {} }],
  ["a 200 object with errors that are no list", { body: { errors: "denied" } }],
  ["a 200 object with null data and no errors", { body: { data: null } }],
  ["a 200 object with an empty error list", { body: { errors: [] } }],
  ["a 200 object with a null error entry", { body: { errors: [null, { message: "m" }] } }],
  ["a 200 object with data and errors that are no list",{ body: { data: { reply: { id: 1 } }, errors: "denied" } }],
  ["a GraphQL error without a type", { body: { errors: [{ message: "Something went wrong while executing your query." }] } }],
  ["a GraphQL error below the mutation field", { body: { data: { reply: null }, errors: [{ type: "NOT_FOUND", path: ["reply", "comment"], message: "gone" }] } }],
]) {
  test(`a write is sent once and returns unknown: ${name}`, async () => {
    const stored = [];
    const { requests, baseUrl } = await serve((request) => {
      if (request.method === "GET") return { body: {} };
      stored.push(request.body.variables.body);
      return answer;
    });
    const octokit = await client({ baseUrl });
    // The read leaves a keep-alive connection, which the write reuses.
    await octokit.request("GET /a");
    const written = await sendWrite((request) => octokit.graphql("mutation($body:String!){ reply(body:$body) }", { body: "done", request }));
    assert.equal(written.result, "unknown", written.error?.message);
    assert.deepEqual(stored, ["done"]);
    assert.equal(requests.length, 2);
  });
}

test("a read whose answer body is cut off is repeated, and the lost attempt logs no status", async () => {
  const { requests, baseUrl } = await serve((_, count) => (count === 1 ? { cut: true } : { body: { number: 7 } }));
  const octokit = await client({ baseUrl });
  assert.deepEqual((await octokit.request(PULL, pull)).data, { number: 7 });
  assert.equal(requests.length, 2);
  assert.deepEqual(logLines().map((line) => line.status), [null, 200]);
});

test("a lost connection logs no status and a request without a number logs no pr", async () => {
  const { baseUrl } = await serve(() => null);
  const octokit = await client({ baseUrl });
  await sendWrite((request) => octokit.graphql("mutation($number:Int){ x }", { number: null, request }));
  assert.deepEqual(logLines().map(({ status, pr }) => ({ status, pr })), [{ status: null, pr: null }]);
});

test("a token with a character that a header cannot carry is refused and not quoted", async () => {
  for (const token of ["secret\nsecond", "secr\u00e9t", "two words"]) {
    await assert.rejects(createGitHubClient({ env: { ...env, GH_TOKEN: token } }), (error) => error.code === "GH_API_ERROR" && /GH_TOKEN/u.test(error.message) && !/secr|second|words/u.test(error.message));
  }
});

test("a refused write returns rejected", async () => {
  const { baseUrl } = await serve((request) => (request.url === "/graphql"
    ? { body: { data: { reply: null }, errors: [{ type: "NOT_FOUND", path: ["reply"], message: "gone" }] } }
    : { status: 422, body: { message: "Validation Failed" } }));
  const octokit = await client({ baseUrl });
  assert.equal((await sendWrite((request) => octokit.request("POST /x", { request }))).result, "rejected");
  assert.equal((await sendWrite((request) => octokit.graphql("mutation{ reply }", { request }))).result, "rejected");
});

test("a GraphQL answer with data is confirmed", async () => {
  const { baseUrl } = await serve(() => ({ body: { data: { reply: { id: 1 } } } }));
  const octokit = await client({ baseUrl });
  assert.equal((await sendWrite((request) => octokit.graphql("mutation{ reply }", { request }))).result, "confirmed");
});

test("the log counts a failed answer that says \"was submitted too quickly\", and no successful REST body", async () => {
  const body = { message: "Validation Failed", errors: [{ message: "was submitted too quickly" }] };
  const { requests, baseUrl } = await serve((request) => (request.method === "GET" ? { body } : { status: 422, body }));
  const octokit = await client({ baseUrl, sleep: async () => assert.fail("no wait") });
  assert.equal((await sendWrite((request) => octokit.request("POST /x", { request }))).result, "rejected");
  await octokit.request("GET /a").catch(() => {});
  assert.equal(requests.length, 2);
  assert.deepEqual(logLines().map((line) => line.rateLimited), [true, false]);
});

test("a REST read that only gets an HTML page is repeated and fails", async () => {
  const { requests, baseUrl } = await serve(() => ({ raw: "<html>log in</html>", headers: { "content-type": "text/html; charset=utf-8" } }));
  const octokit = await client({ baseUrl });
  await assert.rejects(octokit.paginate("GET /items"), { status: 500 });
  assert.ok(requests.length > 1, `${requests.length}`);
});

test("a read that fails on every attempt leaves no retry count in the client defaults", async () => {
  const { baseUrl } = await serve(() => ({ status: 502 }));
  const octokit = await client({ baseUrl });
  await assert.rejects(octokit.request("GET /a"), { status: 502 });
  assert.equal(octokit.request.endpoint.DEFAULTS.request.retryCount, undefined);
});

for (const [result, body] of [
  ["rejected", { errors: [{ type: "INSUFFICIENT_SCOPES", message: "m" }] }],
  ["rejected", { data: { reply: null }, errors: [{ type: "NOT_FOUND", path: ["reply"], message: "gone" }] }],
  ["unknown", { data: { reply: null }, errors: [{ type: "INTERNAL", path: ["reply"], message: "m" }] }],
  ["unknown", { data: { reply: null }, errors: [{ type: "NOT_FOUND", path: ["reply", "comment"], message: "gone" }] }],
  ["rejected", { data: null, errors: [{ type: "NOT_FOUND", path: ["reply"], message: "gone" }] }],
]) {
  test(`a GraphQL ${body.errors[0].type} at path ${body.errors[0].path ?? "none"}${body.data === null ? " with null data" : ""} returns ${result}`, async () => {
    const { baseUrl } = await serve(() => ({ body }));
    const octokit = await client({ baseUrl });
    assert.equal((await sendWrite((request) => octokit.graphql("mutation{ reply }", { request }))).result, result);
  });
}

test("a write that was never sent throws",async () => {
  const octokit = await client({});
  await assert.rejects(sendWrite((request) => octokit.request("POST /x", { request })), { code: "GH_REQUEST_UNSTUBBED_IN_TEST" });
});

test("the signal of a client ends a request that does not answer and a rate-limit wait", async () => {
  let sent = 0;
  const hang = (_url, { signal }) => new Promise((_, reject) => {
    sent += 1;
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason));
  });
  const stuck = await client({ fetch: hang, signal: AbortSignal.timeout(100) });
  await assert.rejects(stuck.request("GET /a"), /timed out|aborted/u);
  assert.equal(sent, 1);
  // A deadline with its own reason ends the read too, without a repeat.
  const own = new AbortController();
  const ended = await client({ fetch: hang, signal: own.signal });
  own.abort(new Error("deadline passed"));
  await assert.rejects(ended.request("GET /a"), /deadline passed/u);
  assert.equal(sent, 2);
  // The stub ignores the signal and the abort follows the answer, so the speed of the machine does not matter.
  const abort = new AbortController();
  const answer = async () => {
    setTimeout(() => abort.abort(), 20);
    return new Response(JSON.stringify(SECONDARY.body), { status: 403, headers: { "content-type": "application/json" } });
  };
  const limited = await client({ fetch: answer, signal: abort.signal });
  await assert.rejects(limited.request("GET /a"), { name: "AbortError" });
});

test("the signal of a client ends the wait for a pacing slot", async () => {
  configureGhThrottle({ loadIntervalMs: () => 1000 });
  const { requests, baseUrl } = await serve(() => ({ body: {} }));
  const throttle = path.join(repo, "tmp", "gh-throttle");
  mkdirSync(throttle, { recursive: true });
  writeFileSync(path.join(throttle, "next-slot"), String(Date.now() + 20_000));
  const octokit = await client({ baseUrl, signal: AbortSignal.timeout(100) });
  await assert.rejects(octokit.request("GET /a"), { name: "AbortError" });
  assert.equal(requests.length, 0);
  rmSync(path.join(throttle, "next-slot"));
});

test("a gh call and an Octokit call of one checkout share the interval", async () => {
  configureGhThrottle({ loadIntervalMs: () => 1000 });
  const bin = path.join(tmp, "mixed");
  mkdirSync(bin);
  const seen = path.join(bin, "seen");
  writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, String(Date.now()));\n`);
  chmodSync(path.join(bin, "gh"), 0o755);
  const { requests, baseUrl } = await serve(() => ({ body: {} }));
  const octokit = await client({ baseUrl });
  const started = Date.now();
  await octokit.request("GET /a");
  await ghAsync(["api", "x"], { env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` }, cwd: repo });
  await octokit.request("GET /b");
  const times = [requests[0].at, Number(readFileSync(seen, "utf8")), requests[1].at];
  // Lower bounds from before the first request: a late first arrival or a slow stub start cannot shorten them.
  assert.ok(times[1] - started >= 800 && times[2] - started >= 1800, `${started} ${times}`);
}, 30_000);

test("a session with only the gh login asks gh once for each process", async () => {
  const bin = path.join(tmp, "login");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${bin}/args"\necho from-gh\n`);
  chmodSync(path.join(bin, "gh"), 0o755);
  delete env.GH_TOKEN;
  env.PATH = `${bin}${path.delimiter}${env.PATH}`;
  const { requests, baseUrl } = await serve(() => ({ body: {} }));
  for (let i = 0; i < 2; i++) await (await client({ baseUrl })).request("GET /a");
  assert.deepEqual(requests.map((request) => request.authorization), ["token from-gh", "token from-gh"]);
  assert.equal(readFileSync(path.join(bin, "args"), "utf8"), "auth token --hostname github.com\n");
});

test("a bad token from gh names gh auth login as the recovery", async () => {
  const bin = path.join(tmp, "bad-token");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho 'two words'\n");
  chmodSync(path.join(bin, "gh"), 0o755);
  delete env.GH_TOKEN;
  await assert.rejects(createGitHubClient({ env: { ...env, PATH: bin } }), { code: "GH_API_ERROR", recovery: "Run `gh auth login` again." });
});

test("a session with only a token variable needs no gh program", async () => {
  const { requests, baseUrl } = await serve(() => ({ body: {} }));
  env = { ...env, PATH: path.join(tmp, "nowhere"), GH_TOKEN: "", GITHUB_TOKEN: "from-variable" };
  const octokit = await createGitHubClient({ env, baseUrl, cwd: repo });
  // The slot needs git, so the pacing environment gets the PATH back.
  env.PATH = process.env.PATH;
  await octokit.request("GET /a");
  assert.equal(requests[0].authorization, "token from-variable");
});

test("a session without a login is refused and the message names gh auth login", async () => {
  const bin = path.join(tmp, "logged-out");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(bin, "gh"), 0o755);
  delete env.GH_TOKEN;
  for (const dir of [bin, path.join(tmp, "nowhere")]) {
    await assert.rejects(createGitHubClient({ env: { ...env, PATH: dir } }), (error) => error.code === "GH_API_ERROR" && /`gh auth login`, or set GH_TOKEN/u.test(error.message));
  }
  await assert.rejects(createGitHubClient({ env: { ...env, PATH: bin } }), (error) => /set GH_HOST/u.test(error.recovery));
});

test("a gh that is missing or does not answer has its own message", async () => {
  const bin = path.join(tmp, "hanging");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexec sleep 30\n");
  chmodSync(path.join(bin, "gh"), 0o755);
  delete env.GH_TOKEN;
  await assert.rejects(createGitHubClient({ env: { ...env, PATH: path.join(tmp, "nowhere") } }), /gh program was not found/u);
  await assert.rejects(createGitHubClient({ env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` } }), /did not answer within 10 s/u);
}, 30_000);

test("a redirect on the same origin is followed, and a write is not turned into a read", async () => {
  const { requests, baseUrl } = await serve((request) => (request.url === "/new" ? { body: { ok: 1 } } : { status: 301, headers: { location: "/new" } }));
  const octokit = await client({ baseUrl });
  assert.deepEqual((await octokit.request("GET /old")).data, { ok: 1 });
  await assert.rejects(sendWrite((request) => octokit.request("POST /old", { request })), { code: "GH_API_ERROR" });
  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), ["GET /old", "GET /new", "POST /old"]);
});

test("a 302 text/html answer to another origin with a manual redirect comes back, and the other server gets no request", async () => {
  const other = await serve(() => ({ body: {} }));
  const location = `${other.baseUrl}/signed`;
  const { requests, baseUrl } = await serve(() => ({ status: 302, raw: "", headers: { location, "content-type": "text/html;charset=utf-8" } }));
  const answer = await (await client({ baseUrl })).request("GET /zip", { request: { redirect: "manual" } });
  assert.deepEqual([answer.status, answer.headers.location, requests.length, other.requests.length], [302, location, 1, 0]);
});

test("a read that timed out or failed slowly is not repeated", async () => {
  const now = Date.now;
  let sent = 0;
  let skew = 0;
  const late = async () => { sent += 1; throw new DOMException("The operation timed out.", "TimeoutError"); };
  const slow = async () => { sent += 1; skew += 11_000; throw new TypeError("fetch failed"); };
  const page = async () => { sent += 1; skew += 11_000; return new Response("<html>log in</html>", { headers: { "content-type": "text/html" } }); };
  // The repeat after a slow secondary limit is a read again, so a text diff is a valid answer.
  const limited = async () => {
    sent += 1;
    if (sent > 1) return new Response("diff --git", { headers: { "content-type": "text/plain" } });
    skew += 11_000;
    return new Response(JSON.stringify(SECONDARY.body), { status: 403, headers: { "content-type": "application/json" } });
  };
  Date.now = () => now() + skew;
  try {
    for (const [fetch, message] of [[late, /timed out/u], [slow, /fetch failed/u], [page, /not an answer of GitHub/u]]) {
      sent = 0;
      await assert.rejects((await client({ fetch })).request(PULL, pull), message);
      assert.equal(sent, 1);
    }
    sent = 0;
    assert.equal((await (await client({ fetch: limited, sleep: async () => {} })).request(PULL, pull)).data, "diff --git");
    assert.equal(sent, 2);
    // Over real HTTP: the server counts the requests of one slow failed read.
    const { requests, baseUrl } = await serve(() => { skew += 11_000; return { status: 502 }; });
    await assert.rejects((await client({ baseUrl })).request(PULL, pull), { status: 502 });
    assert.equal(requests.length, 1);
  } finally {
    Date.now = now;
  }
});

test("www.github.com and api.github.com in GH_HOST mean github.com", async () => {
  for (const host of ["www.github.com", "api.github.com"]) {
    const urls = [];
    const local = async (url) => { urls.push(url); return new Response("{}", { headers: { "content-type": "application/json" } }); };
    await (await createGitHubClient({ env: { ...env, GH_HOST: host }, cwd: repo, fetch: local })).request("GET /a");
    assert.deepEqual(urls, ["https://api.github.com/a"]);
  }
});

test("GH_HOST sends REST and GraphQL to that host with its enterprise token", async () => {
  let away;
  const { requests, baseUrl } = await serve((request) => (request.url === "/api/v3/moved" ? { status: 302, headers: { location: away } } : { body: { data: {} } }));
  const urls = [];
  const other = await serve(() => ({ body: {} }));
  away = `${other.baseUrl}/a`;
  // Only the GHES host is rewritten, so a request to another origin would reach its server.
  const local = (url, options) => {
    if (new URL(url).host !== "github.example.com") return fetch(url, options);
    urls.push(url);
    return fetch(`${baseUrl}${new URL(url).pathname}`, options);
  };
  env = { ...env, GH_HOST: "github.example.com", GH_ENTERPRISE_TOKEN: "enterprise-token" };
  const octokit = await client({ fetch: local });
  await assert.rejects(octokit.request(`GET ${other.baseUrl}/a`), (error) => error.message.includes(new URL(other.baseUrl).host) && /GH_HOST/u.test(error.recovery));
  await assert.rejects(octokit.request("GET /moved"), (error) => error.message.includes(new URL(other.baseUrl).host) && /GH_HOST/u.test(error.recovery));
  assert.equal(other.requests.length, 0);
  urls.length = 0;
  requests.length = 0;
  await octokit.request(PULL, pull);
  await octokit.graphql("query{ x }");
  assert.deepEqual(urls, ["https://github.example.com/api/v3/repos/o/r/pulls/7", "https://github.example.com/api/graphql"]);
  assert.deepEqual(requests.map((request) => request.authorization), ["token enterprise-token", "token enterprise-token"]);
});

test("a GH_HOST under ghe.com uses its api host", async () => {
  const urls = [];
  const local = async (url) => { urls.push(url); return new Response("{}", { headers: { "content-type": "application/json" } }); };
  for (const host of ["tenant.ghe.com", "api.tenant.ghe.com"]) {
    env = { ...env, GH_HOST: host };
    await (await client({ fetch: local })).request("GET /a");
  }
  assert.deepEqual(urls, ["https://api.tenant.ghe.com/a", "https://api.tenant.ghe.com/a"]);
});

test("a GH_HOST that is not a host name is refused before a token is read", async () => {
  for (const host of ["https://github.example.com", "a.example.com/path", "user@a.example.com", "a.example.com:99999"]) {
    await assert.rejects(createGitHubClient({ env: { ...env, GH_HOST: host } }), (error) => error.code === "GH_API_ERROR" && /GH_HOST/u.test(error.recovery));
  }
});

for (const [entry, accepted] of [["API.GitHub.com", true], ["api.github.com:443", true], ["api.github.com:8443", false]]) {
  test(`NO_PROXY=${entry} ${accepted ? "excludes" : "does not exclude"} https://api.github.com`, async () => {
    const result = await runNode(script(undefined, ""), { ...env, HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: entry });
    assert.equal(result.status === 0, accepted, result.stderr);
    if (!accepted) assert.match(result.stderr, /HTTPS_PROXY is set/u);
  }, 60_000);
}

test("a session behind a proxy works with NODE_USE_ENV_PROXY and is refused without it", async () => {
  const target = await serve(() => ({ body: { via: "proxy" } }));
  const hosts = [];
  const proxy = await serve(() => ({ body: { via: "proxy" } }));
  proxy.server.on("connect", (req, socket, head) => {
    hosts.push(req.url);
    const upstream = connect(target.server.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    socket.on("error", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
  });
  const read = script("http://github.invalid", 'console.log((await octokit.request("GET /a")).data.via);');
  const proxied = { ...env, HTTP_PROXY: proxy.baseUrl, NODE_ENV: "production" };
  const refused = await runNode(read, proxied);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /HTTP_PROXY is set.*NODE_USE_ENV_PROXY=1/u);
  assert.equal(hosts.length + proxy.requests.length, 0);
  // A gh stub attests no HTTP traffic, so the proxied read still takes the shared slot.
  const nextSlot = path.join(repo, "tmp", "gh-throttle", "next-slot");
  const slot = () => (existsSync(nextSlot) ? Number(readFileSync(nextSlot, "utf8")) : 0);
  const before = slot();
  const worked = await runNode(read, { ...proxied, NODE_USE_ENV_PROXY: "1", DEV_LOOPS_GH_STUB: "1" });
  assert.equal(worked.status, 0, worked.stderr);
  assert.ok(slot() > before, `${before} ${slot()}`);
  assert.equal(worked.stdout.trim(), "proxy");
  assert.equal(hosts.length + proxy.requests.length, 1, "the request went to the proxy");
  const excluded = await runNode(script("http://github.invalid", ""), { ...proxied, NO_PROXY: ".invalid" });
  assert.equal(excluded.status, 0, excluded.stderr);
}, 60_000);
