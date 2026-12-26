// Contract of .github/workflows/gh-wire-release.yml: its trigger, the split of rights between
// the two jobs, the step order and the two skips that make a second run safe.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { parse } from "yaml";

const WORKFLOWS = path.resolve(import.meta.dirname, "..", "..", ".github", "workflows");
const load = (name) => parse(readFileSync(path.join(WORKFLOWS, name), "utf8"));
const workflow = load("gh-wire-release.yml");
const { check, publish } = workflow.jobs;
const script = (job) => job.steps.map((step) => step.run ?? "").join("\n");
const stepIndex = (job, pattern) => {
  const index = job.steps.findIndex((step) => pattern.test(step.run ?? step.uses ?? ""));
  assert.notEqual(index, -1, String(pattern));
  return index;
};

test("a gh-wire-v* tag starts only the gh-wire workflow and a v* tag only the dev-loops workflow", () => {
  const starts = (tag) => readdirSync(WORKFLOWS).filter((name) => {
    const on = load(name).on;
    if (!on || !Object.hasOwn(on, "push")) return false;
    // A push trigger with no filter at all also runs for every tag.
    const { tags, branches } = on.push ?? {};
    if (!tags) return !branches;
    return tags.some((glob) => new Bun.Glob(glob).match(tag));
  });
  assert.deepEqual(starts("gh-wire-v1.0.0"), ["gh-wire-release.yml"]);
  assert.deepEqual(starts("v1.0.0"), ["release.yml"]);
  assert.deepEqual(Object.keys(workflow.on), ["push"]);
});

test("only the publish job holds publish rights, and it runs no build and no test", () => {
  assert.equal(workflow.permissions, undefined);
  assert.deepEqual(check.permissions, { contents: "read", issues: "read" });
  assert.deepEqual(publish.permissions, { contents: "write", "id-token": "write" });
  assert.equal(publish.environment, "npm-gh-wire");
  assert.equal(check.environment, undefined);
  assert.equal(publish.needs, "check");
  assert.equal(publish.if, undefined);
  assert.doesNotMatch(script(publish), /\b(bun|build\.mjs|test:|npm (ci|install|run|test|pack))/);
});

test("the tested file is the uploaded file and the published file", () => {
  const pack = stepIndex(check, /npm pack \.\/packages\/gh-wire\/dist --pack-destination packed/);
  const tests = stepIndex(check, /bun run test:gh-wire/);
  const upload = stepIndex(check, /^actions\/upload-artifact@/);
  assert.ok(pack < tests && tests < upload);
  const packed = "packed/dev-loops-gh-wire-${VERSION}.tgz";
  assert.equal(check.steps[tests].env.GH_WIRE_PACKED_FILE, "${{ github.workspace }}/packed/dev-loops-gh-wire-${{ steps.version.outputs.version }}.tgz");
  assert.equal(check.steps[upload].with.path, "packed/dev-loops-gh-wire-${{ steps.version.outputs.version }}.tgz");
  const download = publish.steps[stepIndex(publish, /^actions\/download-artifact@/)];
  assert.equal(download.with.name, check.steps[upload].with.name);
  assert.equal(download.with.path, "packed");
  assert.ok(script(publish).includes(`npm publish "./${packed}" --provenance --access public --tag "\${DIST_TAG}"`));
});

test("the check job verifies the tag, the gh-wire approval and the release notes before the upload", () => {
  const upload = stepIndex(check, /^actions\/upload-artifact@/);
  for (const pattern of [
    /assert-gh-wire-release\.mjs --tag "\$\{GITHUB_REF_NAME\}"/,
    /verify-release-approval\.mjs \\\n\s*--package gh-wire/,
    /extract-changelog-section\.mjs[\s\S]*--changelog packages\/gh-wire\/CHANGELOG\.md/,
  ]) assert.ok(stepIndex(check, pattern) < upload, String(pattern));
  assert.equal(check.steps[0].with["fetch-depth"], 0);
});

test("a second run publishes nothing again and creates the missing release", () => {
  const npm = publish.steps[stepIndex(publish, /npm publish/)];
  assert.match(npm.run, /if \[ "\$\(npm view "@dev-loops\/gh-wire@\$\{VERSION\}" version[^\n]*" = "\$\{VERSION\}" \]; then[\s\S]*else\s+npm publish/);
  const release = publish.steps[stepIndex(publish, /gh release create/)];
  assert.match(release.run, /if gh release view "\$\{GITHUB_REF_NAME\}"[\s\S]*else[\s\S]*gh release create/);
  assert.match(release.run, /--latest=false/);
  assert.match(release.run, /--prerelease/);
  assert.match(release.run, /--notes-file release-notes\.md/);
  assert.ok(stepIndex(publish, /npm publish/) < stepIndex(publish, /gh release create/));
});
