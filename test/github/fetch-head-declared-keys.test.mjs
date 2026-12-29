// ADR 0234: the issue_comment path reads head-declared keys from an
// untrusted artifact; every anomaly must yield the empty set.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { stripConfigKeyPaths } from "@dev-loops/core/config";
import { fetchHeadDeclaredKeys, selectHeadKeysArtifact } from "../../scripts/github/fetch-head-declared-keys.mts";
import { parseHeadDeclaredKeys } from "../../scripts/github/head-declared-keys-schema.mts";
import { parseDetectCheckpointEvidenceCliArgs } from "../../scripts/github/detect-checkpoint-evidence.mts";
import { fakeGitHubFetch } from "../_github-fake.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const art = (over = {}) => ({ id: 7, name: `head-declared-keys-${SHA}`, expired: false, created_at: "2026-11-02T00:00:00Z", workflow_run: { head_sha: SHA }, ...over });

// Fake unzip. `zipText` is what the artifact contains.
const fakeExec = (zipText = '{"declaredKeys":["a.b"]}') => async (file) => {
  assert.equal(file, "unzip");
  return Buffer.from(zipText);
};

const SIGNED = "https://blob.example/signed";

// Runs the fetch against the fake GitHub. The artifact zip answers with a redirect to a signed address.
async function fetchKeys({ repo = "o/r", prHead = SHA, artifacts = [art()], zipText, exec = fakeExec(zipText), routes = {} } = {}) {
  const fake = fakeGitHubFetch({
    "POST /graphql": { data: { repository: { pullRequest: { headRefOid: prHead } } } },
    [`GET /repos/${repo}/actions/artifacts`]: { artifacts, total_count: artifacts.length },
    [`GET /repos/${repo}/actions/artifacts/7/zip`]: new Response(null, { status: 302, headers: { location: SIGNED, "content-type": "text/html;charset=utf-8" } }),
    "GET /signed": new Response("zip-bytes"),
    ...routes,
  });
  const sent = [];
  const fetch = (url, options) => {
    sent.push({ url: String(url), options });
    return fake.fetch(url, options);
  };
  fetch[Symbol.for("dev-loops.fake-github")] = true;
  const previous = globalThis.fetch;
  globalThis.fetch = fetch;
  try {
    return { keys: await fetchHeadDeclaredKeys({ repo, pr: 1, headSha: SHA, exec }), requests: fake.requests, sent };
  } finally {
    globalThis.fetch = previous;
  }
}
const run = async (opts) => (await fetchKeys(opts)).keys;

test("a valid artifact yields its keys", async () => {
  assert.deepEqual(await run(), ["a.b"]);
});

test("missing, expired, misnamed or foreign-run artifacts yield the empty set", async () => {
  assert.deepEqual(await run({ artifacts: [] }), []);
  assert.deepEqual(await run({ artifacts: [art({ expired: true })] }), []);
  assert.deepEqual(await run({ artifacts: [art({ name: `head-declared-keys-${OTHER}` })] }), []);
  assert.deepEqual(await run({ artifacts: [art({ workflow_run: { head_sha: OTHER } })] }), []);
});

test("the PR's current head differing from the requested head yields the empty set", async () => {
  assert.deepEqual(await run({ prHead: OTHER }), []);
});

test("selectHeadKeysArtifact picks the newest matching artifact", () => {
  const newer = art({ id: 9, created_at: "2026-11-03T00:00:00Z" });
  assert.equal(selectHeadKeysArtifact([art(), newer], SHA).id, 9);
  assert.equal(selectHeadKeysArtifact(undefined, SHA), null);
});

test("selectHeadKeysArtifact ranks a missing created_at last and breaks ties on the higher id", () => {
  assert.equal(selectHeadKeysArtifact([art({ id: 20, created_at: undefined }), art({ id: 5 })], SHA).id, 5);
  assert.equal(selectHeadKeysArtifact([art({ id: 5 }), art({ id: 9 })], SHA).id, 9);
});

test("the signed download address is read without the token, and an artifact above 1 MiB yields the empty set", async () => {
  const { keys, sent } = await fetchKeys();
  assert.deepEqual(keys, ["a.b"]);
  const signed = sent.find(({ url }) => url === SIGNED);
  assert.equal(signed.options.headers, undefined);
  let unzipped = false;
  const large = await fetchKeys({
    routes: { "GET /signed": new Response(new Uint8Array(1024 * 1024 + 1)) },
    exec: async () => { unzipped = true; return Buffer.from('{"declaredKeys":["a.b"]}'); },
  });
  assert.deepEqual(large.keys, []);
  assert.equal(unzipped, false);
});

test("malformed --repo, --pr or --head-sha yield the empty set without a request", async () => {
  const exec = async () => { throw new Error("must not be called"); };
  const call = (over) => fetchHeadDeclaredKeys({ repo: "o/r", pr: 1, headSha: SHA, exec, ...over });
  for (const repo of ["mfittko", "../x/y", ""]) assert.deepEqual(await call({ repo }), [], repo);
  for (const pr of ["0", "12/../1", "abc", ""]) assert.deepEqual(await call({ pr }), [], pr);
  for (const headSha of ["a86e10f", SHA.toUpperCase(), ""]) assert.deepEqual(await call({ headSha }), [], headSha);
});

test("request paths are built from the validated slug; query, fragment, encoded and padded repos yield the empty set", async () => {
  for (const repo of ["mfittko/dev-loops", "o/r", "o.r/a_b-c"]) {
    const { keys, requests } = await fetchKeys({ repo });
    assert.deepEqual(keys, ["a.b"], repo);
    assert.ok(requests.filter((request) => request.startsWith("GET /repos/")).every((request) => request.startsWith(`GET /repos/${repo}/`)), repo);
  }
  const never = async () => { throw new Error("must not be called"); };
  for (const repo of ["o/r?x=1", " o/r", "o/r#x", "o/r%2F"]) {
    assert.deepEqual(await fetchHeadDeclaredKeys({ repo, pr: 1, headSha: SHA, exec: never }), [], repo);
  }
});

test("an error on the zip download or on unzip yields the empty set", async () => {
  assert.deepEqual(await run({ routes: { "GET /signed": new Response("gone", { status: 404 }) } }), []);
  assert.deepEqual(await run({ exec: async () => { throw new Error("exec failed"); } }), []);
});

test("a malformed artifact yields the empty set", async () => {
  for (const zipText of [
    "not json",
    '{"declaredKeys":"a"}',
    '{"declaredKeys":[1]}',
    '{"declaredKeys":["bad key!"]}',
    '{"declaredKeys":["a..b"]}',
    '{"declaredKeys":[""]}',
    JSON.stringify({ declaredKeys: ["x".repeat(101)] }),
    JSON.stringify({ declaredKeys: ["x".repeat(300 * 1024)] }),
  ]) {
    assert.deepEqual(await run({ zipText }), [], zipText.slice(0, 40));
  }
});

test("the detector and fetcher share one strict schema", () => {
  assert.deepEqual(parseHeadDeclaredKeys('{"declaredKeys":["a","b.c"]}'), ["a", "b.c"]);
  assert.deepEqual(parseHeadDeclaredKeys('{"declaredKeys":["a","bad key"]}'), ["a"]);
});

test("a failed keys job (empty --head-declared-keys value) parses to the empty set, not a CLI error", () => {
  const base = ["--repo", "o/r", "--pr", "1"];
  assert.deepEqual(parseDetectCheckpointEvidenceCliArgs([...base, "--head-declared-keys="]).headDeclaredKeys, []);
  assert.deepEqual(parseDetectCheckpointEvidenceCliArgs([...base, "--head-declared-keys"]).headDeclaredKeys, []);
});

test("stripConfigKeyPaths never touches Object.prototype through a __proto__ path", () => {
  stripConfigKeyPaths('{"a":1}', ".devloops", ["__proto__.x", "__proto__.toString", "a.__proto__.y"]);
  assert.equal(Object.prototype.x, undefined);
  assert.equal(typeof Object.prototype.toString, "function");
});

test("stripConfigKeyPaths does not delete an aliased setting through a shared YAML object", () => {
  const raw = "gates:\n  draft: &d\n    angles: [a]\n    x: 1\nrefinement: *d\n";
  const out = JSON.parse(stripConfigKeyPaths(raw, ".devloops", ["refinement.angles"]));
  assert.deepEqual(out.gates.draft.angles, ["a"]);
  assert.equal(out.refinement.angles, undefined);
  assert.equal(out.refinement.x, 1);
});
