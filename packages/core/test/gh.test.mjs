import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, test } from "bun:test";

import { runChild } from "../src/cli/primitives.mts";
import { ghCommandFailed, ghJson, ghGraphql, isGhTransportError, isRateLimitError, isSecondaryRateLimitError, rateLimitedResult, resolveOwner, SECONDARY_RATE_LIMIT_BACKOFF_MS, withGraphqlRateLimitWait, withSecondaryLimitBackoff } from "../src/github/gh.mts";
import { GRAPHQL_RATE_LIMIT_MAX_WAIT_MS } from "../src/loop/policy-constants.mts";
import { useGhBridge } from "../../../test/_helpers.mjs";

function stubRunChild(result) {
  return async () => result;
}

describe("gh.mjs (#1695 shared gh CLI helper extraction)", () => {
  describe("ghJson", () => {
    test("parses JSON from a successful run", async () => {
      const runChild = stubRunChild({ code: 0, stdout: '{"ok":true}', stderr: "" });
      const payload = await ghJson(["api", "user"], { env: {}, ghCommand: "gh", runChild });
      assert.deepEqual(payload, { ok: true });
    });

    test("non-zero exit without a label throws 'gh command failed:' + GH_API_ERROR", async () => {
      const runChild = stubRunChild({ code: 1, stdout: "", stderr: "not found\n" });
      await assert.rejects(
        () => ghJson(["api", "user"], { env: {}, ghCommand: "gh", runChild }),
        (error) => {
          assert.equal(error.message, "gh command failed: not found");
          assert.equal(error.code, "GH_API_ERROR");
          return true;
        },
      );
    });

    test("non-zero exit with a label throws '<label> failed:' + GH_API_ERROR", async () => {
      const runChild = stubRunChild({ code: 1, stdout: "", stderr: "not found\n" });
      await assert.rejects(
        () => ghJson(["api", "user"], { env: {}, ghCommand: "gh", runChild, label: "fetch CI logs" }),
        (error) => {
          assert.equal(error.message, "fetch CI logs failed: not found");
          assert.equal(error.code, "GH_API_ERROR");
          return true;
        },
      );
    });

    test("falls back to 'exit code N' when stderr is empty", async () => {
      const runChild = stubRunChild({ code: 7, stdout: "", stderr: "" });
      await assert.rejects(
        () => ghJson(["api", "user"], { env: {}, ghCommand: "gh", runChild }),
        (error) => {
          assert.equal(error.message, "gh command failed: exit code 7");
          assert.equal(error.code, "GH_API_ERROR");
          return true;
        },
      );
    });

    test("throws the pinned 'Invalid JSON from gh:' shape for malformed non-empty stdout", async () => {
      const runChild = stubRunChild({ code: 0, stdout: "not json", stderr: "" });
      await assert.rejects(
        () => ghJson(["api", "user"], { env: {}, ghCommand: "gh", runChild }),
        /Invalid JSON from gh: not json/,
      );
    });

    test("throws the pinned 'Invalid JSON from gh:' shape with '<empty>' for empty stdout", async () => {
      const runChild = stubRunChild({ code: 0, stdout: "   ", stderr: "" });
      await assert.rejects(
        () => ghJson(["api", "user"], { env: {}, ghCommand: "gh", runChild }),
        /Invalid JSON from gh: <empty>/,
      );
    });

  });

  describe("ghGraphql", () => {
    test("parses a successful GraphQL response", async () => {
      const runChild = stubRunChild({ code: 0, stdout: '{"data":{"user":{"id":"U_1"}}}', stderr: "" });
      const payload = await ghGraphql("query($login:String!){user(login:$login){id}}", { login: "octocat" }, {}, runChild);
      assert.deepEqual(payload, { data: { user: { id: "U_1" } } });
    });

    test("keeps typed GraphQL variables on --field alongside raw strings", async () => {
      const calls = [];
      const captureRunChild = async (cmd, args, env) => {
        calls.push({ cmd, args, env });
        return { code: 0, stdout: '{"data":{}}', stderr: "" };
      };
      const query = "query($a:String!,$b:Int!,$flag:Boolean!,$optionId:String!){x}";
      await ghGraphql(query, { a: "one", b: "2", flag: false, optionId: "12345678" },
        { GH_TOKEN: "t" }, captureRunChild, { rawFields: ["optionId"] });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "gh");
      assert.deepEqual(calls[0].args, [
        "api", "graphql",
        "--field", `query=${query}`,
        "--field", "a=one",
        "--field", "b=2",
        "--field", "flag=false",
        "--raw-field", "optionId=12345678",
      ]);
      assert.deepEqual(calls[0].env, { GH_TOKEN: "t" });
    });

    test("sends an array of flat objects as nested --raw-field arguments in list and key order", async () => {
      const calls = [];
      const captureRunChild = async (_cmd, args) => {
        calls.push(args);
        return { code: 0, stdout: '{"data":{}}', stderr: "" };
      };
      await ghGraphql("query{x}", {
        options: [{ name: "A", description: "" }, { name: "@b", description: "true" }],
        id: "F_1",
      }, {}, captureRunChild);
      assert.deepEqual(calls[0], [
        "api", "graphql",
        "--field", "query=query{x}",
        "--raw-field", "options[][name]=A",
        "--raw-field", "options[][description]=",
        "--raw-field", "options[][name]=@b",
        "--raw-field", "options[][description]=true",
        "--field", "id=F_1",
      ]);
    });

    test("throws 'gh api graphql failed' with GH_API_ERROR on non-zero exit", async () => {
      const runChild = stubRunChild({ code: 1, stdout: "", stderr: "auth error" });
      await assert.rejects(
        () => ghGraphql("query{viewer{id}}", {}, {}, runChild),
        (error) => {
          assert.equal(error.message, "gh api graphql failed: auth error");
          assert.equal(error.code, "GH_API_ERROR");
          return true;
        },
      );
    });

    test("throws 'Invalid JSON input' on malformed stdout (via parseJsonText)", async () => {
      const runChild = stubRunChild({ code: 0, stdout: "not json", stderr: "" });
      await assert.rejects(
        () => ghGraphql("query{viewer{id}}", {}, {}, runChild),
        /Invalid JSON input/,
      );
    });

    test("allowErrors:false throws 'GraphQL errors:' with GRAPHQL_ERROR when payload.errors is present", async () => {
      const runChild = stubRunChild({
        code: 0,
        stdout: JSON.stringify({ errors: [{ message: "field not found" }, { message: "boom" }] }),
        stderr: "",
      });
      await assert.rejects(
        () => ghGraphql("query{viewer{id}}", {}, {}, runChild, { allowErrors: false }),
        (error) => {
          assert.equal(error.message, "GraphQL errors: field not found; boom");
          assert.equal(error.code, "GRAPHQL_ERROR");
          return true;
        },
      );
    });

    test("allowErrors:true returns the payload including errors instead of throwing", async () => {
      const errorsPayload = { errors: [{ message: "field not found" }] };
      const runChild = stubRunChild({ code: 0, stdout: JSON.stringify(errorsPayload), stderr: "" });
      const payload = await ghGraphql("query{viewer{id}}", {}, {}, runChild, { allowErrors: true });
      assert.deepEqual(payload, errorsPayload);
    });

    test("allowErrors:true returns the errors payload when gh exits 1 with errors JSON on stdout", async () => {
      const errorsPayload = { data: { node: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve" }] };
      const runChild = stubRunChild({ code: 1, stdout: JSON.stringify(errorsPayload), stderr: "gh: Could not resolve" });
      const payload = await ghGraphql("query{viewer{id}}", {}, {}, runChild, { allowErrors: true });
      assert.deepEqual(payload, errorsPayload);
    });

    test("allowErrors:true still throws GH_API_ERROR when gh exits 1 with non-JSON stdout", async () => {
      const runChild = stubRunChild({ code: 1, stdout: "", stderr: "auth error" });
      await assert.rejects(
        () => ghGraphql("query{viewer{id}}", {}, {}, runChild, { allowErrors: true }),
        (error) => {
          assert.equal(error.message, "gh api graphql failed: auth error");
          assert.equal(error.code, "GH_API_ERROR");
          return true;
        },
      );
    });

    test("allowErrors:false throws GH_API_ERROR when gh exits 1 even with errors JSON on stdout", async () => {
      const runChild = stubRunChild({
        code: 1,
        stdout: JSON.stringify({ errors: [{ type: "NOT_FOUND", message: "Could not resolve" }] }),
        stderr: "gh: Could not resolve",
      });
      await assert.rejects(
        () => ghGraphql("query{viewer{id}}", {}, {}, runChild),
        (error) => {
          assert.equal(error.code, "GH_API_ERROR");
          return true;
        },
      );
    });

    test("defaults allowErrors to false when the options object is omitted", async () => {
      const runChild = stubRunChild({
        code: 0,
        stdout: JSON.stringify({ errors: [{ message: "boom" }] }),
        stderr: "",
      });
      await assert.rejects(
        () => ghGraphql("query{viewer{id}}", {}, {}, runChild),
        /GraphQL errors: boom/,
      );
    });
  });

  describe("resolveOwner (#1949 org-owned board fallback)", () => {
    function isUserQuery(args) {
      return args.some((arg) => typeof arg === "string" && arg.includes("user(login"));
    }
    function isOrgQuery(args) {
      return args.some((arg) => typeof arg === "string" && arg.includes("organization(login"));
    }

    test("a user login resolves to { id, kind: 'user' } without an org round-trip", async () => {
      const calls = [];
      const runChild = async (cmd, args, env) => {
        calls.push(args);
        if (isUserQuery(args)) {
          return { code: 0, stdout: '{"data":{"user":{"id":"U_1"}}}', stderr: "" };
        }
        if (isOrgQuery(args)) {
          return { code: 0, stdout: '{"data":{"organization":{"id":"O_1"}}}', stderr: "" };
        }
        throw new Error("unexpected query");
      };
      const owner = await resolveOwner("octocat", {}, runChild);
      assert.deepEqual(owner, { id: "U_1", kind: "user" });
      assert.equal(calls.filter(isOrgQuery).length, 0);
    });

    test("an org login whose user probe throws GH_API_ERROR falls back to the org probe", async () => {
      const runChild = async (cmd, args, env) => {
        if (isUserQuery(args)) {
          return {
            code: 1,
            stdout: "",
            stderr: "Could not resolve to a User with the login of 'sofatutor'.",
          };
        }
        if (isOrgQuery(args)) {
          return { code: 0, stdout: '{"data":{"organization":{"id":"O_1"}}}', stderr: "" };
        }
        throw new Error("unexpected query");
      };
      const owner = await resolveOwner("sofatutor", {}, runChild);
      assert.deepEqual(owner, { id: "O_1", kind: "org" });
    });

    test("an unknown owner (both probes fail) throws NO_USER_ID with the pinned message", async () => {
      const runChild = async (cmd, args, env) => {
        if (isUserQuery(args)) {
          return { code: 1, stdout: "", stderr: "Could not resolve to a User with the login of 'nope'." };
        }
        if (isOrgQuery(args)) {
          return { code: 1, stdout: "", stderr: "Could not resolve to an Organization with the login of 'nope'." };
        }
        throw new Error("unexpected query");
      };
      await assert.rejects(
        () => resolveOwner("nope", {}, runChild),
        (error) => {
          assert.equal(error.message, 'Could not resolve owner ID for "nope"');
          assert.equal(error.code, "NO_USER_ID");
          return true;
        },
      );
    });
  });

  test("resolves from the @dev-loops/core/github/gh export map entry", async () => {
    const mod = await import("@dev-loops/core/github/gh");
    assert.equal(typeof mod.ghJson, "function");
    assert.equal(typeof mod.ghGraphql, "function");
    assert.equal(typeof mod.resolveOwner, "function");
  });
});

describe("withGraphqlRateLimitWait", () => {
  const NOW = 1_000_000_000_000;
  const RATE_LIMIT_ERROR = () => Object.assign(new Error("gh command failed: GraphQL: API rate limit exceeded for user ID 1."), { code: "GH_API_ERROR" });

  function harness({ reset, remaining = 0, readResult, outcomes, maxWaitMs = GRAPHQL_RATE_LIMIT_MAX_WAIT_MS }) {
    const calls = { reads: [], sleeps: [], ops: 0 };
    const runChild = async (command, args) => {
      calls.reads.push([command, ...args]);
      return readResult ?? { code: 0, stdout: JSON.stringify({ resources: { graphql: { remaining, reset } } }), stderr: "" };
    };
    const operation = async () => {
      const outcome = outcomes[calls.ops];
      calls.ops += 1;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    };
    // The reset read is a request of the client; the bridge answers it from `runChild`.
    useGhBridge(runChild);
    const run = () => withGraphqlRateLimitWait(operation, {
      maxWaitMs,
      sleep: async (ms) => { calls.sleeps.push(ms); },
      now: () => NOW,
      env: {},
    });
    return { calls, run };
  }

  async function assertRateLimited(run, resetAt) {
    await assert.rejects(run, (error) => {
      assert.equal(error.code, "RATE_LIMITED");
      assert.equal(error.resetAt, resetAt);
      return true;
    });
  }

  test("isRateLimitError matches gh rate-limit phrasings only", () => {
    assert.equal(isRateLimitError(RATE_LIMIT_ERROR()), true);
    assert.equal(isRateLimitError(new Error("gh command failed: not found")), false);
  });

  test("rate limit then success: one rate_limit read, one sleep of reset - now, one retry", async () => {
    const reset = NOW / 1000 + 120;
    const { calls, run } = harness({ reset, outcomes: [RATE_LIMIT_ERROR(), "ok-result"] });
    assert.equal(await run(), "ok-result");
    assert.deepEqual(calls.reads, [["gh", "api", "rate_limit"]]);
    assert.deepEqual(calls.sleeps, [120_000]);
    assert.equal(calls.ops, 2);
  });

  test("a second rate-limit error after the retry fails closed with one sleep and resetAt null", async () => {
    const reset = NOW / 1000 + 60;
    const { calls, run } = harness({ reset, outcomes: [RATE_LIMIT_ERROR(), RATE_LIMIT_ERROR(), "never"] });
    await assertRateLimited(run, null);
    assert.equal(calls.reads.length, 1);
    assert.equal(calls.sleeps.length, 1);
    assert.equal(calls.ops, 2);
  });

  test("a non-rate-limit error on the retry rethrows unchanged after one sleep", async () => {
    const notFound = Object.assign(new Error("gh command failed: HTTP 404: Not Found"), { code: "GH_API_ERROR" });
    const { calls, run } = harness({ reset: NOW / 1000 + 60, outcomes: [RATE_LIMIT_ERROR(), notFound] });
    await assert.rejects(run, (thrown) => {
      assert.equal(thrown, notFound);
      assert.equal(thrown.message, "gh command failed: HTTP 404: Not Found");
      assert.equal(thrown.code, "GH_API_ERROR");
      return true;
    });
    assert.equal(calls.reads.length, 1);
    assert.equal(calls.sleeps.length, 1);
    assert.equal(calls.ops, 2);
  });

  test("a failed rate_limit read fails closed with resetAt null and no sleep", async () => {
    const { calls, run } = harness({ readResult: { code: 1, stdout: "", stderr: "boom" }, outcomes: [RATE_LIMIT_ERROR()] });
    await assertRateLimited(run, null);
    assert.equal(calls.sleeps.length, 0);
    assert.equal(calls.ops, 1);
  });

  test("a reset in the past fails closed without sleeping", async () => {
    const reset = NOW / 1000 - 5;
    const { calls, run } = harness({ reset, outcomes: [RATE_LIMIT_ERROR()] });
    await assertRateLimited(run, new Date(reset * 1000).toISOString());
    assert.equal(calls.sleeps.length, 0);
    assert.equal(calls.ops, 1);
  });

  test("a reset more than 24 hours ahead fails closed without sleeping", async () => {
    const reset = NOW / 1000 + 25 * 3600;
    const { calls, run } = harness({ reset, outcomes: [RATE_LIMIT_ERROR()], maxWaitMs: Number.POSITIVE_INFINITY });
    await assertRateLimited(run, new Date(reset * 1000).toISOString());
    assert.equal(calls.sleeps.length, 0);
    assert.equal(calls.ops, 1);
  });

  test("a reset beyond maxWaitMs fails closed without sleeping", async () => {
    const reset = NOW / 1000 + 600;
    const { calls, run } = harness({ reset, outcomes: [RATE_LIMIT_ERROR()], maxWaitMs: () => 60_000 });
    await assertRateLimited(run, new Date(reset * 1000).toISOString());
    assert.equal(calls.sleeps.length, 0);
    assert.equal(calls.ops, 1);
  });

  test("a rate-limit error while GraphQL budget remains fails closed with resetAt null and no sleep", async () => {
    const { calls, run } = harness({ reset: NOW / 1000 + 60, remaining: 4321, outcomes: [RATE_LIMIT_ERROR(), "never"] });
    await assert.rejects(run, (error) => {
      assert.equal(error.code, "RATE_LIMITED");
      assert.equal(error.resetAt, null);
      assert.doesNotMatch(error.message, /GraphQL rate limit exhausted/);
      assert.match(error.message, /non-GraphQL budget/);
      return true;
    });
    assert.equal(calls.reads.length, 1);
    assert.equal(calls.sleeps.length, 0);
    assert.equal(calls.ops, 1);
  });

  test("an absurd finite reset fails closed with RATE_LIMITED instead of a RangeError", async () => {
    const { calls, run } = harness({ reset: 1e13, outcomes: [RATE_LIMIT_ERROR()], maxWaitMs: Number.POSITIVE_INFINITY });
    await assertRateLimited(run, null);
    assert.equal(calls.sleeps.length, 0);
    assert.equal(calls.ops, 1);
  });

  for (const [label, error] of [
    ["auth error", Object.assign(new Error("gh command failed: HTTP 401: Bad credentials"), { code: "GH_API_ERROR" })],
    ["404", Object.assign(new Error("gh command failed: HTTP 404: Not Found"), { code: "GH_API_ERROR" })],
    ["malformed JSON", new Error("Invalid JSON from gh: <html>")],
  ]) {
    test(`a non-rate-limit ${label} rethrows unchanged with no read and no sleep`, async () => {
      const { calls, run } = harness({ reset: NOW / 1000 + 60, outcomes: [error] });
      await assert.rejects(run, (thrown) => {
        assert.equal(thrown, error);
        assert.equal(thrown.message, error.message);
        assert.equal(thrown.code, error.code);
        return true;
      });
      assert.equal(calls.reads.length, 0);
      assert.equal(calls.sleeps.length, 0);
      assert.equal(calls.ops, 1);
    });
  }
});

describe("secondary rate limit backoff", () => {
  const limited = { code: 1, stdout: "", stderr: "You have exceeded a secondary rate limit\n" };
  const ok = { code: 0, stdout: '{"ok":true}', stderr: "" };
  // A gh stub on PATH that plays `results` in order (the last repeats) and counts its runs; the default runner owns the retry.
  const dirs = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  function harness(results) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "issue-3340-harness-"));
    dirs.push(dir);
    results.forEach((r, i) => {
      writeFileSync(path.join(dir, `out.${i}`), r.stdout);
      writeFileSync(path.join(dir, `err.${i}`), r.stderr);
      writeFileSync(path.join(dir, `code.${i}`), String(r.code));
    });
    writeFileSync(path.join(dir, "gh"), [
      "#!/bin/sh",
      `d="${dir}"`,
      'echo run >> "$d/count"',
      'n=$(wc -l < "$d/count" | tr -d " "); i=$((n-1)); [ -f "$d/out.$i" ] || i=' + (results.length - 1),
      'cat "$d/out.$i"; cat "$d/err.$i" >&2; exit "$(cat "$d/code.$i")"',
    ].join("\n"), { mode: 0o755 });
    const log = { sleeps: [], runs: () => readFileSync(path.join(dir, "count"), "utf8").trim().split("\n").length };
    return {
      log,
      env: { PATH: `${dir}:/bin:/usr/bin`, DEV_LOOPS_GH_STUB: "1" },
      opts: { sleep: async (ms) => { log.sleeps.push(ms); } },
    };
  }

  test("isSecondaryRateLimitError matches the gh phrasing on a string or an Error only", () => {
    assert.ok(isSecondaryRateLimitError("You have exceeded a secondary rate limit"));
    assert.ok(isSecondaryRateLimitError(new Error("Secondary Rate Limit hit")));
    assert.ok(!isSecondaryRateLimitError("API rate limit exceeded"));
    assert.ok(!isSecondaryRateLimitError(undefined));
  });

  test("a secondary rate limit backs off then retries and succeeds", async () => {
    const { log, env, opts } = harness([limited, ok]);
    assert.deepEqual(await ghJson(["api", "x"], { ...opts, env }), { ok: true });
    assert.deepEqual(log.sleeps, [SECONDARY_RATE_LIMIT_BACKOFF_MS]);
    assert.equal(log.runs(), 2);
  });

  test("a bounded read skips a retry that would outlast the remaining budget", async () => {
    const { log, env, opts } = harness([limited, ok]);
    await assert.rejects(() => ghJson(["api", "x"], {
      ...opts, env, remainingMs: () => SECONDARY_RATE_LIMIT_BACKOFF_MS - 1,
    }), { code: "GH_TIMEOUT" });
    assert.deepEqual(log.sleeps, []);
    assert.equal(log.runs(), 1);
  });

  test("a bounded read checks the shared budget again after retry backoff", async () => {
    const { log, env } = harness([limited, ok]);
    let remaining = SECONDARY_RATE_LIMIT_BACKOFF_MS + 1_000;
    await assert.rejects(() => ghJson(["api", "x"], {
      env, remainingMs: () => remaining, sleep: async () => { remaining = 0; },
    }), { code: "GH_TIMEOUT" });
    assert.equal(log.runs(), 1);
  });

  test("a second secondary rate limit throws RATE_LIMITED with a null resetAt that isRateLimitError matches", async () => {
    const { log, env, opts } = harness([limited, limited]);
    await assert.rejects(() => ghJson(["api", "x"], { ...opts, env }), (error) => {
      assert.equal(error.code, "RATE_LIMITED");
      assert.equal(error.resetAt, null);
      assert.ok(isRateLimitError(error));
      assert.deepEqual(rateLimitedResult(error), { ok: false, code: "RATE_LIMITED", error: error.message, resetAt: null });
      return true;
    });
    assert.equal(log.runs(), 2);
  });

  test("RATE_LIMITED keeps the ghJson label prefix and the ghGraphql prefix", async () => {
    const g = harness([limited, limited]);
    await assert.rejects(() => ghJson(["api", "x"], { ...g.opts, env: g.env, label: "fetch ci logs" }), (error) => {
      assert.equal(error.code, "RATE_LIMITED");
      assert.match(error.message, /^fetch ci logs failed: /);
      return true;
    });
    const g2 = harness([limited, limited]);
    await assert.rejects(() => ghGraphql("query{}", {}, g2.env, undefined, g2.opts), (error) => {
      assert.equal(error.code, "RATE_LIMITED");
      assert.match(error.message, /^gh api graphql failed: /);
      return true;
    });
  });

  test("an injected runChild with no backoff seam gets no retry on a secondary limit", async () => {
    let runs = 0;
    const runChild = async () => { runs += 1; return limited; };
    await assert.rejects(() => ghJson(["api", "x"], { runChild }), { code: "GH_API_ERROR" });
    assert.equal(runs, 1);
  });

  test("withSecondaryLimitBackoff retries a thrown or resolved secondary limit once, then throws RATE_LIMITED", async () => {
    const sleeps = [];
    const opts = { sleep: async (ms) => { sleeps.push(ms); } };
    const thrown = () => Object.assign(new Error("Command failed"), { stderr: "You have exceeded a secondary rate limit" });
    let runs = 0;
    assert.equal(await withSecondaryLimitBackoff(async () => { runs += 1; if (runs === 1) throw thrown(); return "ok"; }, opts), "ok");
    assert.deepEqual(sleeps, [30000]);
    runs = 0;
    await assert.rejects(() => withSecondaryLimitBackoff(async () => { runs += 1; throw thrown(); }, opts), { code: "RATE_LIMITED" });
    assert.equal(runs, 2);
    runs = 0;
    await assert.rejects(() => withSecondaryLimitBackoff(async () => { runs += 1; return limited; }, opts), { code: "RATE_LIMITED" });
    assert.equal(runs, 2);
    await assert.rejects(() => withSecondaryLimitBackoff(async () => { throw new Error("not found"); }, opts), { message: "not found" });
  });

  test("isGhTransportError matches pre-send dial and TLS timeouts only", () => {
    assert.ok(isGhTransportError('Post "https://api.github.com/graphql": dial tcp 140.82.112.6:443: i/o timeout'));
    assert.ok(isGhTransportError("net/http: TLS handshake timeout"));
    for (const stderr of ["read: connection reset by peer", "HTTP 502: Bad Gateway", "HTTP 404: Not Found", ""]) assert.ok(!isGhTransportError(stderr));
  });

  test("withSecondaryLimitBackoff retries a transport failure once and rethrows the original after a second", async () => {
    const sleeps = [];
    const opts = { sleep: async (ms) => { sleeps.push(ms); } };
    const transport = () => Object.assign(new Error("Command failed"), { stderr: "dial tcp 140.82.112.6:443: i/o timeout" });
    let runs = 0;
    assert.equal(await withSecondaryLimitBackoff(async () => { runs += 1; if (runs === 1) throw transport(); return "ok"; }, opts), "ok");
    assert.equal(runs, 2);
    assert.deepEqual(sleeps, [30000]);
    runs = 0;
    const errors = [transport(), transport()];
    await assert.rejects(() => withSecondaryLimitBackoff(async () => { throw errors[runs++]; }, opts), (error) => error === errors[1] && error.code !== "RATE_LIMITED");
    assert.equal(runs, 2);
    runs = 0;
    sleeps.length = 0;
    const results = [{ code: 1, stderr: "dial tcp 1.2.3.4:443: i/o timeout" }, { code: 0 }];
    assert.deepEqual(await withSecondaryLimitBackoff(async () => results[runs++], opts), { code: 0 });
    assert.equal(runs, 2);
    assert.deepEqual(sleeps, [30000]);
  });

  test("withSecondaryLimitBackoff reads a thrown error's stderr only when it has one: accepted and rejected forms", async () => {
    const run = async (error) => {
      let runs = 0;
      const sleeps = [];
      let thrown;
      try { await withSecondaryLimitBackoff(async () => { runs += 1; throw error; }, { sleep: async (ms) => { sleeps.push(ms); } }); } catch (e) { thrown = e; }
      return { runs, sleeps, thrown };
    };
    const stderrForm = await run(Object.assign(new Error("Command failed: gh x"), { stderr: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }));
    assert.equal(stderrForm.runs, 2);
    assert.equal(stderrForm.thrown.code, "RATE_LIMITED");
    const messageForm = await run(new Error("gh run watch failed: HTTP 403: secondary rate limit"));
    assert.equal(messageForm.runs, 2);
    assert.equal(messageForm.thrown.code, "RATE_LIMITED");
    for (const error of [
      Object.assign(new Error("Command failed: gh api graphql -f threadId=secondary rate limit"), { stderr: "Could not resolve to a node" }),
      Object.assign(new Error("Command failed: gh issue create --title secondary rate limit"), { stderr: "" }),
    ]) {
      const out = await run(error);
      assert.equal(out.runs, 1);
      assert.deepEqual(out.sleeps, []);
      assert.equal(out.thrown, error);
    }
  });

  describe("default runChild (a gh stub that always hits the secondary limit)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "issue-3340-limit-"));
    const countFile = path.join(dir, "count");
    writeFileSync(path.join(dir, "gh"), `#!/bin/sh\necho run >> "${countFile}"\necho "You have exceeded a secondary rate limit" >&2\nexit 1\n`, { mode: 0o755 });
    const env = { PATH: `${dir}:/bin:/usr/bin`, DEV_LOOPS_GH_STUB: "1" };
    const runs = () => readFileSync(countFile, "utf8").trim().split("\n").length;
    const seams = () => { const sleeps = []; return { sleeps, sleep: async (ms) => { sleeps.push(ms); } }; };
    beforeEach(() => writeFileSync(countFile, ""));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    test("runChild retries once, then throws RATE_LIMITED", async () => {
      const { sleeps, sleep } = seams();
      await assert.rejects(() => runChild("gh", ["x"], env, undefined, { sleep }), { code: "RATE_LIMITED" });
      assert.equal(runs(), 2);
      assert.equal(sleeps.length, 1);
    });

    test("ghJson on the default runner runs exactly twice on two limits and keeps its own prefix", async () => {
      const { sleep } = seams();
      await assert.rejects(() => ghJson(["x"], { env, sleep, label: "probe" }), { code: "RATE_LIMITED", message: /^probe failed: You have exceeded/ });
      assert.equal(runs(), 2);
    });
  });

  describe("default runChild (a gh stub that fails once with a dial timeout, then succeeds)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "issue-3619-transport-"));
    const countFile = path.join(dir, "count");
    writeFileSync(path.join(dir, "gh"), `#!/bin/sh\necho run >> "${countFile}"\nif [ "$(wc -l < "${countFile}")" -le 1 ]; then echo "dial tcp 1.2.3.4:443: i/o timeout" >&2; exit 1; fi\necho ok\n`, { mode: 0o755 });
    const env = { PATH: `${dir}:/bin:/usr/bin`, DEV_LOOPS_GH_STUB: "1" };
    const runs = () => readFileSync(countFile, "utf8").trim().split("\n").length;
    beforeEach(() => writeFileSync(countFile, ""));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    test("runChild retries the transport failure once and succeeds", async () => {
      const sleeps = [];
      const result = await runChild("gh", ["x"], env, undefined, { sleep: async (ms) => { sleeps.push(ms); } });
      assert.equal(result.code, 0);
      assert.equal(runs(), 2);
      assert.equal(sleeps.length, 1);
    });

  });

  test("isTransportFailed accepts message-only timeouts and rejects other failures", async () => {
    const run = async (error) => { let runs = 0; try { await withSecondaryLimitBackoff(async () => { runs += 1; throw error; }, { sleep: async () => {} }); } catch { /* the outcome is the run count */ } return runs; };
    assert.equal(await run(new Error("dial tcp 1.2.3.4:443: i/o timeout")), 2);
    assert.equal(await run(new Error("net/http: TLS handshake timeout")), 2);
    assert.equal(await run(new Error("read: connection reset by peer")), 1);
    assert.equal(await run(new Error("HTTP 502: Bad Gateway")), 1);
    assert.equal(await run(new Error("")), 1);
  });

  test("ghCommandFailed keeps code, resetAt and cause", () => {
    const original = Object.assign(new Error("slow down"), { code: "RATE_LIMITED", resetAt: null });
    const wrapped = ghCommandFailed(original);
    assert.equal(wrapped.code, "RATE_LIMITED");
    assert.equal(wrapped.cause, original);
    assert.match(wrapped.message, /^gh command failed: slow down/);
  });

  test("a non-rate-limit failure is untouched and not retried", async () => {
    const { log, env, opts } = harness([{ code: 1, stdout: "", stderr: "not found" }]);
    await assert.rejects(() => ghJson(["api", "x"], { ...opts, env }), { code: "GH_API_ERROR", message: "gh command failed: not found" });
    assert.equal(log.runs(), 1);
    assert.deepEqual(log.sleeps, []);
  });

  test("ghGraphql backs off on a secondary rate limit then succeeds", async () => {
    const { log, env, opts } = harness([limited, { code: 0, stdout: '{"data":{}}', stderr: "" }]);
    assert.deepEqual(await ghGraphql("query{}", {}, env, undefined, opts), { data: {} });
    assert.equal(log.runs(), 2);
  });
});
