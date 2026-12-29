// Claude PreToolUse Bash gate: this suite drives the REAL hook script (the harness
// `test/loop/fixer-pull-line-hook.test.mjs` mirrors). The hook holds no command list of its own: the
// shared `decideBashGate` and the token rules in the hook decide every command, and a deny the decider
// implements must be reachable from the hook.
// Covered here:
//   - `ADR-TRIPWIRE-STANDING-WAIVER`: raw `gh pr edit` body writes and `gh api` body writes to
//     `pulls/<n>`/`issues/<n>`, including either shape behind any process wrapper, which the
//     whole-command token rule (`gh`, `pr`, `edit|create` and a body flag, or `gh`, `api` and a body
//     field or `--input`) reads without a wrapper parser;
//   - the `timeout N <sanctioned command>` wrapper;
//   - `OPERATOR-OWNED-LINE`: raw comment and review writes, denied with the comment reason;
//   - one fixture per deny branch of `decideBashGate`, asserting the hook returns the decider's result.
// Each deny that `denyForEveryActor` pins (`ADR-TRIPWIRE-STANDING-WAIVER`, `OPS-NO-INLINE-INTERPRETER`,
// `OPS-NO-TIMEOUT-WRAPPER`, `OPERATOR-DECISION-RECORDER`, `OPS-NO-PATTERN-KILL`) applies to EVERY Claude actor (Claude exposes
// `agent_type` only inside a subagent, so its absence IS the main agent). One form per distinct deny
// reason text of those rules is asserted for every actor in `ACTORS`; every other form of the
// body-write and recorder loops is asserted for one actor per hook/decider path (`GROUP_ACTORS`).
import assert from "node:assert/strict";
import { classifyDecisionRecorderCommand } from "../../packages/core/src/loop/bash-command-classify.mjs";
import { POLICY_HOOK_COMPLIANT_FORMS } from "../../packages/core/src/loop/bash-gate-decisions.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "bun:test";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const BASH_HOOK = path.resolve(".claude/hooks/pre-tool-use-bash-gate.mjs");
// Strip `GIT_DIR`/`GIT_WORK_TREE` (the hook resolves the repo root itself) and this repo's own
// `DEVLOOPS_COORDINATOR_READONLY`, which its `.claude/settings.json` sets for its own sessions, so
// the actor matrix below is the only thing that scopes a deny.
// A main-session merge command makes the hook write a merge-owner grant: it goes to a temporary directory, never the real one.
const APPROVALS = fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-precheck-approvals-"));
afterAll(() => fs.rmSync(APPROVALS, { recursive: true, force: true }));
const env = () => {
  const base = runIdFreeEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined, DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: APPROVALS });
  delete base.DEVLOOPS_COORDINATOR_READONLY;
  return base;
};

const bash = (cwd, command, agentType, extraEnv) => {
  const input = { tool_name: "Bash", tool_input: { command }, cwd };
  if (agentType !== undefined) input.agent_type = agentType;
  const result = spawnSync("node", [BASH_HOOK],{ input: JSON.stringify(input), encoding: "utf8", env: { ...env(), ...extraEnv } });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : null;
  return { decision: out?.permissionDecision ?? "allow", reason: out?.permissionDecisionReason ?? "" };
};

async function withRepo(fn, { managed = true, remote = null } = {}) {
  await withTempDir(async (dir) => {
    const root = path.join(await realpath(dir), "repo");
    await mkdir(root);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: env() });
    if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: root, env: env() });
    if (managed) fs.writeFileSync(path.join(root, ".devloops"), "version: 1\n", "utf8");
    await fn(root);
  }, { prefix: "dev-loops-bash-gate-hook-" });
}
const withManagedRepo = (fn) => withRepo(fn, { managed: true });

// `undefined` is the operator/main agent; the rest are the roles Claude reports in a subagent.
// `judge` is deliberately absent: its own read-only boundary denies every command before any rule
// below runs, with a different message, so the rule-message assertion could never hold for it.
const ACTORS = [undefined, "developer", "docs", "fixer", "quality", "refiner", "review", "dev-loop", "gate-coordinator"];

// The main agent, a developer or fixer (the shell-write rule), and any other subagent.
const GROUP_ACTORS = [undefined, "developer", "review"];

const denyForEveryActor = (root, command, reason, actors = ACTORS) => {
  for (const agentType of actors) {
    const actor = agentType === undefined ? "operator/main agent" : agentType;
    const { decision, reason: actual } = bash(root, command, agentType);
    assert.equal(decision, "deny", `${command} as ${actor} must be denied`);
    assert.match(actual, reason, `${command} as ${actor} must carry that rule's own deny message`);
  }
};

// Each command has its own timeout budget. A representative (one per deny reason text) runs for every
// actor in `ACTORS` and pins that text; every other command runs for `GROUP_ACTORS`.
const BODY_WRITE_REPRESENTATIVES = {
  "gh pr edit 5 --body-file waiver.md": /ADR-TRIPWIRE-STANDING-WAIVER: raw `gh pr edit` body writes/,
  "stdbuf -oL gh pr create --body x": /ADR-TRIPWIRE-STANDING-WAIVER: this command holds raw PR body-write tokens/,
};
// Every `gh pr edit` body form the hook header names is pinned here — the short `-b`/`-F`
// flags as well as the long ones — together with the two API forms beyond a plain body
// field (an `--input` payload and a `gh api graphql` `updatePullRequest`), so the header
// cannot drift from what the nominated predicate denies.
for (const command of [
  ...Object.keys(BODY_WRITE_REPRESENTATIVES),
  "gh pr edit 5 --body 'text with an adr-tripwire:allow line'",
  "gh pr edit 5 -b 'text with an adr-tripwire:allow line'",
  "gh pr edit 5 -F waiver.md",
  "gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "gh api -X PATCH repos/o/r/issues/5 --field body=x",
  "gh api -X PATCH repos/o/r/pulls/5 --input body.json",
  "gh api graphql -f query=mutation{updatePullRequest}",
  // A wrapper prefix must not hide the shape. The hook has no wrapper parser:
  // the whole-command token rule reads every token, so any wrapper spelling reaches the deny.
  "timeout 300 gh pr edit 5 --body-file waiver.md",
  // An unplaceable wrapper option or duration changes nothing: the token rule ignores the wrapper.
  "env -P /usr/bin gh pr edit 5 --body x",
  "exec -a n gh pr edit 5 --body x",
  "sudo -r x gh pr edit 5 --body x",
  "sudo -t x gh pr edit 5 --body x",
  "xargs -d , gh pr edit 5 --body x",
  "timeout inf gh pr edit 5 --body x",
  "env -S 'gh pr edit 5 --body x'",
  "env -S 'timeout 30 gh pr edit 5 --body x'",
  "env -S 'sudo -n gh pr edit 5 --body x'",
  "GH pr edit 5 --body x",
  "sudo GH api -X PATCH repos/o/r/pulls/5 -f body=x",
  "env -S 'A=1' timeout 30 gh pr edit 5 --body x",
  "env -S timeout 30 gh pr edit 5 --body x",
  "env -S'gh pr edit 5 --body x'",
  "env --split-string='gh pr edit 5 --body x'",
  "env -S'gh api -X PATCH repos/o/r/pulls/5 -f body=x'",
  "env --split-string='gh api -X PATCH repos/o/r/pulls/5 -f body=x'",
  "env --split-string='gh api -X PATCH repos/o/r/issues/5 --field body=x'",
  "env -S 'gh api -X PATCH repos/o/r/pulls/5 -f body=x'",
  "setsid gh pr edit 5 --body x",
  "stdbuf -oL gh pr edit 5 --body x",
  "ionice -c3 gh pr edit 5 --body x",
  "timeout 300 gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "timeout -k 5 60 gh api -X PATCH repos/o/r/issues/5 --input body.json",
  "FOO=1 timeout 60 gh pr edit 5 --body x",
  "/usr/bin/timeout 60 gh api repos/o/r/pulls/5 --field body=x",
  "sudo gh pr edit 5 --body 'text with an adr-tripwire:allow line'",
  "sudo -n gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  // Separate option values must be consumed before later wrapper options are read.
  "sudo -u root gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "sudo -u root -n gh pr edit 5 --body-file waiver.md",
  "sudo -u root -n gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  ...["&&", "||", ";", "|", "&", "\n"].flatMap((separator) => [
    `cd . ${separator} timeout 30 gh pr edit 5 --body x`,
    `cd . ${separator} sudo -u root -n gh api -X PATCH repos/o/r/pulls/5 -f body=x`,
  ]),
  "nice -n 5 gh pr edit 5 --body x",
  // Whole-command deny: any order and any body-flag spelling.
  "gh -R o/r pr edit 5 --body x",
  "gh pr -R o/r edit 5 --body x",
  "{gh,x} pr edit 5 --body x",
  "gh pr {edit,view} 5 --body x",
  "gh pr edit 5 --{body,x} y",
  "${G:-gh} pr edit 5 --body x",
  "${G-gh} pr edit 5 --body x",
  "gh pr edit 5 -bx",
  "gh pr edit 5 -b=x",
  "gh pr edit 5 -Fwaiver.md",
  "gh pr edit 5 -db x",
  "echo gh pr edit 5 --body x | sh",
  "echo gh pr edit 5 --body x",
  "echo 'gh pr edit 5 --body x' | sh",
  "echo 'gh pr edit 5 --body x' | fish",
  "echo 'gh pr edit 5 --body x' | tcsh",
  "echo 'gh pr edit 5 --body x' | env -u NAME 'sh'",
  "echo 'gh pr edit 5 --body x' | /bin/csh",
  "gh pr edit 5 '--body=example text'",
  "gh api -X PUT repos/o/r/pulls/5/reviews/9 '--input=my file.json'",
  "gh api -X PATCH repos/o/r/pulls/5 --input r.json > response.json",
  "echo x | xargs gh pr edit 5 --body-file b.md",
  "bash -c 'gh pr edit 5 --body x'",
  'eval "gh api repos/o/r/pulls/5 -f body=x"',
  "sudo -n echo gh pr edit 5 --body x",
  "setsid -f gh pr edit 5 --body x",
  "ionice -c3 gh pr edit 5 -F waiver.md",
  "setsid gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "stdbuf -oL gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "stdbuf -o L gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "ionice -c 3 gh api -X PATCH repos/o/r/issues/5 --field body=x",
  "setsid -f gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "env -i gh pr edit 5 --body-file f",
  "time -p gh api -X PATCH repos/o/r/issues/5 --field body=x",
  "x=$(gh pr edit 5 --body x)",
  "echo $(gh pr edit 5 --body x)",
  "`echo gh` pr edit 5 --body x",
  "/usr/bin/gh pr -R o/r edit 5 --body x",
  // The gh api token rule: any wrapper, any order, any body field spelling.
  "sudo -i gh pr edit 5 --body x",
  "caffeinate gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "doas gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "chrt 1 gh api -X PATCH repos/o/r/pulls/5 --input f.json",
  "env -iSgh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "env -iS'gh api -X PATCH repos/o/r/pulls/5 -f body=x'",
  "env -P /usr/bin gh api -X PATCH repos/o/r/pulls/5 -f body=x",
  "gh api -X PATCH repos/o/r/pulls/5 -F body=@f.md",
  "pwd && gh api -X PATCH repos/o/r/pulls/5 --input r.json",
  "gh api -X PATCH 'repos/o/r/pulls/5?x=1' --input r.json",
  "gh api -X PATCH repos/o/r/pulls/5 --input - <<'JSON'\n{}\nJSON",
  "gh api <<'JSON' -X PATCH repos/o/r/pulls/5 --input -\n{}\nJSON",
  "gh api 2<<'JSON' -X PATCH repos/o/r/pulls/5 --input -\n{}\nJSON",
  "gh api -X PUT repos/o/r/rulesets/1 --input - <<J\\\nSON\n$(echo data)\nJSON",
  "gh api -X PUT $EP --input - <<'JSON'\n{}\nJSON",
  "gh api -X PUT repos/o/r/rulesets/1 --input - <<JSON\n$(echo data)\nJSON",
  "gh api repos/o/r/issues/5 -f 'body=example text'",
  "gh api repos/o/r/issues/5 '-f' 'body=example text'",
  "'gh' pr edit 5 --body-file b.md",
  "gh api repos/o/r/rulesets/1 --input r.json && gh api $EP --input r.json",
  "printf '{}' | gh api repos/o/r/issues/5 --input -",
  "gh api -X PATCH repos/o/r/pulls/5 --raw-field body=x",
  "gh api -X PATCH repos/o/r/pulls/5 -fbody=x",
  "gh api -f body=x -X PATCH repos/o/r/pulls/5",
  "gh api -X PUT repos/o/r/pulls/5/reviews/9 -f body=x",
  'gh api "$EP" --input f.json',
  'GH_HOST=github.com gh api "$EP" --input f.json',
  "GH_HOST=github.com gh api repos/o/r/issues/5 --input f.json",
  'gh api --header="X-Note: some text" repos/o/r/pulls/5 --input f.json',
  "gh api user && echo 'gh api repos/o/r/pulls/5 --input f.json' | sh",
  "gh pr edit 5 --title x && echo 'gh pr edit 5 --body y' | sh",
  // The graphql body-write token rule: gh, api, graphql and updatePullRequest/updateIssue/body.
  "sudo gh api graphql -f query=mutation{updatePullRequest}",
  "gh api graphql -f query='mutation{updatePullRequest(input:{pullRequestId:\"x\"}){clientMutationId}}'",
  "gh api graphql -f query=mutation{updateIssue}",
  "caffeinate gh api graphql -f query='mutation{u:updatePullRequest(input:{pullRequestId:\"x\",body:\"y\"}){clientMutationId}}'",
  "sudo gh api graphql -f query='mutation{a:updateIssue(input:{id:\"x\",body:\"y\"}){clientMutationId}}'",
  // A comma-less group nested in a comma group still expands.
  "gh pr edit 5 --bo{dy,x{y}} hello",
  "gh pr edit 5 --{body,x{y}} hello",
]) {
  const representative = BODY_WRITE_REPRESENTATIVES[command];
  const covered = representative ? "every Claude actor" : "the main agent, developer and review";
  test(`PR/issue body write is denied for ${covered}: ${command}`, async () => {
    await withManagedRepo(async (root) => {
      denyForEveryActor(root, command, representative ?? /ADR-TRIPWIRE-STANDING-WAIVER/, representative ? ACTORS : GROUP_ACTORS);
    });
  });
}

test("redirects cannot hide protected or unresolved API endpoints", async () => {
  await withManagedRepo(async (root) => {
    for (const command of [
      "gh api -X PATCH $EP --input r.json > response.json",
      "gh api -X PATCH > response.json repos/o/r/pulls/5 --input r.json",
    ]) {
      const { decision, reason } = bash(root, command);
      assert.equal(decision, "deny", command);
      assert.match(reason, /ADR-TRIPWIRE-STANDING-WAIVER/);
    }
  });
});

test("an unterminated heredoc containing a body write fails closed", async () => {
  await withManagedRepo(async (root) => {
    denyForEveryActor(root, "cat > tmp/x.mjs <<'EOF'\ngh pr edit 5 --body x", /OPS-NO-INLINE-INTERPRETER/);
  });
});

test("non-body writes and reads remain allowed", async () => {
  await withManagedRepo(async (root) => {
    // Naming the shapes must not turn the token rules into a blanket deny: a read that merely
    // mentions a body, the sanctioned launcher writer, and the wrapper prefix in front of either
    // still pass through. (A wrapped *sanctioned* command is a separate deny, owned by the
    // `timeout N <sanctioned command>` rule, so it is asserted in the suite below.)
    for (const command of [
      "grep -n body README.md",
      "dev-loops-run cli/index.mjs pr edit --body-file waiver.md",
      "dev-loops-run cli/index.mjs pr create --title 'explain gh pr edit --body'",
      "cat > tmp/x.mjs <<'EOF'\nxargs gh api repos/o/r/issues/5 --input f.json\nEOF",
      "printf '%s' 'xargs gh api repos/o/r/issues/5 --input f.json'",
      "sed -i '' 's#a#gh pr edit 5 --body-file b.md#' tmp/x.md",
      "printf '%s' 'cd . && timeout 30 gh pr edit 5 --body x'",
      "gh api -X PUT repos/o/r/rulesets/1 --input r.json",
      "gh api -X PUT repos/o/r/rulesets/1 --input - <<'JSON'\n{}\nJSON",
      "GH_HOST=github.com gh api -X PUT repos/o/r/rulesets/1 --input r.json",
      "git commit -m '--body=example gh pr edit 5 --body x'",
      "printf '%s' 'xargs' 'gh pr edit 5 --body x'",
      "env printf '%s' 'xargs' 'gh pr edit 5 --body x'",
      "gh api -X PUT > response.json repos/o/r/rulesets/1 --input r.json",
      "printf '%s' '--body=example gh pr edit 5 --body x'",
      "echo 'gh pr edit 5 --body x' | cat",
      "gh api -X PUT repos/o/r/rulesets/1 '--input=my file.json'",
      "gh api -X PUT repos/o/r/rulesets/1 --input r.json > response.json",
      "pwd && gh api -X PUT repos/o/r/rulesets/1 --input r.json",
      "printf '{}' | gh api -X PUT repos/o/r/rulesets/1 --input -",
      "gh api repos/o/r/pulls/5 && gh api repos/o/r/rulesets/1 --input r.json",
      "gh api -X PUT 'repos/o/r/rulesets/1?includes_parents=false' --input r.json",
      "printf '%s' 'body=example gh pr edit 5 --body x'",
      "rg 'gh pr edit 5 --body x' .",
      "dev-loops-run cli/index.mjs pr create --title 'gh' --body-file f.md",
      'gh api --header="X-Note: some text" repos/o/r/rulesets/1 --input r.json',
      "timeout 30 gh pr edit 5 --add-label needs-review",
      "timeout 30 gh api repos/o/r/pulls/5",
      "nice -n 5 gh pr edit 5 --add-label needs-review",
      "time -p gh pr list --json body",
      "gh pr list 5",
      "env -S'gh pr list 5'",
      "setsid gh pr list 5",
      "gh pr list",
      "gh search issues 5",
      "timeout inf echo hi",
      "command -v gh",
      "command -v jq",
      "command -v jq >/dev/null && echo ok",
      "command -v bun && bun --version",
      "command -v bun >/dev/null && bun run x",
      "nice -5 make",
      "env - ls",
      "echo {a}",
      "exec -a x true",
      "env -P /usr/bin echo hi",
      "env -x gh pr list 5",
      "sudo -i ls",
      "nice -10 ls",
      "xargs -d x echo hi",
      "echo {a} {x,y}",
      "gh api repos/o/r/pulls/5",
      "gh api graphql -f query='query{viewer{login}}'",
      "gh api graphql -F query=@q.graphql",
      // The brace limit alone denies nothing in a segment without a `gh` token.
      `perl -0pi -e 's/x/${"{a,b}".repeat(30)}/' a.tsx`,
      // A `gh` read in another segment does not bring the limit back.
      `perl -0pi -e 's/x/${"{a,b}".repeat(30)}/' a.tsx && gh pr list`,
      `dev-loops-run scripts/github/edit-issue.mjs --repo o/r --issue 5 --body "${"\\`{id:string,name:string,count:number}\\` ".repeat(5)}"`,
      "gh api user --jq .login && dev-loops-run scripts/github/comment-issue.mjs --repo o/r --issue 5 --body-file x.md",
      "dev-loops-run scripts/github/comment-issue.mjs --repo o/r --issue 5 --body-file x.md && gh api user --jq .login",
    ]) {
      assert.equal(bash(root, command, undefined).decision, "allow", command);
    }
  });
});

test("timeout-wrapped sanctioned commands are denied for every Claude actor", async () => {
  await withManagedRepo(async (root) => {
    const command = "timeout 300 dev-loops-run scripts/github/wait-pr-checks.mjs --repo acme/widgets --pr 5";
    denyForEveryActor(root, command, /OPS-NO-TIMEOUT-WRAPPER: do not wrap sanctioned dev-loops commands in `timeout N`/);
    // The bare form still reaches the decider: the wrapper is the deny, not the sanctioned script.
    assert.equal(bash(root, "dev-loops-run scripts/github/wait-pr-checks.mjs --repo acme/widgets --pr 5", undefined).decision, "allow");
  });
});

test("OPERATOR-DECISION-RECORDER: only the plain canonical spelling from the main agent passes the hook", async () => {
  await withManagedRepo(async (root) => {
    const tail = "decision record --repo o/n --target pr 5 --kind accept --head x --operator-answer-file a.json --body-file b.md";
    const plain = `dev-loops-run cli/index.mjs ${tail}`;
    assert.equal(bash(root, plain, undefined).decision, "allow", "the plain prefix form as the main agent");
    for (const agentType of ACTORS.filter((a) => a !== undefined)) {
      const { decision, reason } = bash(root, plain, agentType);
      assert.equal(decision, "deny", `${plain} as ${agentType}`);
      assert.match(reason, /OPERATOR-DECISION-RECORDER/);
    }
  });
});

test("quoted validation script and Vitest stay allowed for a fixer together and separately", async () => {
  const script = "node '/workspace/tmp/targeted-validation.mjs' 'app/pipeline.tsx' 'app/facts.tsx' test/offer.test.ts test/cards.test.ts";
  const vitest = "pnpm exec vitest run test/offer.test.ts test/cards.test.ts";
  await withManagedRepo(async (root) => {
    for (const command of [`${script}\n${vitest}`, script, vitest]) {
      assert.equal(classifyDecisionRecorderCommand(command), null, command);
      const { decision, reason } = bash(root, command, "fixer");
      assert.equal(decision, "allow", `${command}: ${reason}`);
    }
  });
});

// The --repo-root ask pattern stays unverified in a live session (ADR 0295), so that spelling is denied for every actor.
// Each command is its own test for its own timeout budget. The --repo-root spelling runs for every
// actor in `ACTORS`; every other spelling runs for `GROUP_ACTORS`.
const RECORDER_TAIL = "decision record --repo o/n --target pr 5 --kind accept --head x --operator-answer-file a.json --body-file b.md";
const RECORDER_REPRESENTATIVE = `dev-loops-run --repo-root /w/x cli/index.mjs ${RECORDER_TAIL}`;
for (const command of [
  RECORDER_REPRESENTATIVE,
  `node cli/index.mjs ${RECORDER_TAIL}`,
  `dev-loops-run cli/index.mts ${RECORDER_TAIL}`,
  `bun cli/index.mjs ${RECORDER_TAIL}`,
  `bun run cli/index.mjs ${RECORDER_TAIL}`,
  `.claude/bin/dev-loops-run cli/index.mjs ${RECORDER_TAIL}`,
  `dev-loops ${RECORDER_TAIL}`,
  `dev-loops-run decision record --kind accept`,
  `FOO=1 dev-loops-run cli/index.mjs ${RECORDER_TAIL}`,
  `cd /w && node /w/cli/index.mjs ${RECORDER_TAIL}`,
  "dev-loops-run scripts/github/record-operator-decision.mjs --repo o/n",
  "dev-loops-run --repo-root /w scripts/github/record-operator-decision.mjs --repo o/n",
  "node scripts/github/record-operator-decision.mjs --repo o/n",
  "bun scripts/github/record-operator-decision.mjs --repo o/n",
  `dev-loops-run cli/index.mjs decision "record" --repo o/n`,
  `dev-loops-run cli/index.mjs 'decision' record --repo o/n`,
  `dev-loops-run cli/index.mjs dec""ision record --repo o/n`,
  "dev-loops-run cli/index.mjs decision \\\nrecord --repo o/n",
  `dev-loops-run  cli/index.mjs ${RECORDER_TAIL}`,
  `dev-loops-run\tcli/index.mjs ${RECORDER_TAIL}`,
]) {
  const representative = command === RECORDER_REPRESENTATIVE;
  const covered = representative ? "every Claude actor" : "the main agent, developer and review";
  test(`OPERATOR-DECISION-RECORDER: denied for ${covered}: ${command}`, async () => {
    await withManagedRepo(async (root) => {
      denyForEveryActor(root, command, /OPERATOR-DECISION-RECORDER/, representative ? ACTORS : GROUP_ACTORS);
    });
  });
}

test("both denies stay scoped to a managed repo, and the resolved-slug API form is covered", async () => {
  const bodyWrite = "gh api -X PATCH repos/acme/widgets/pulls/5 -f body=x";
  const timeoutWrap = "timeout 300 dev-loops-run scripts/github/merge-pr.mjs --repo acme/widgets --pr 5";
  // Neither deny is a local command boundary: outside a dev-loops-managed repo the hook must
  // keep allowing them, or this change would widen the gate beyond its rule scope.
  await withRepo(async (root) => {
    for (const command of [bodyWrite, timeoutWrap, "gh pr edit 5 --body x"]) {
      assert.equal(bash(root, command, undefined).decision, "allow", command);
    }
  }, { managed: false });
  // With the cwd repo's identity resolved, the API half matches through the resolved slug rather
  // than the null-slug wildcard the remote-less fixtures exercise.
  await withRepo(
    async (root) => {
      denyForEveryActor(root, bodyWrite, /ADR-TRIPWIRE-STANDING-WAIVER/);
    },
    { remote: "git@github.com:acme/widgets.git" },
  );
});

test("the token-rule deny names both sanctioned launcher routes", async () => {
  await withManagedRepo(async (root) => {
    const { decision, reason } = bash(root, "stdbuf -oL gh pr create --body x", undefined);
    assert.equal(decision, "deny");
    assert.match(reason, /ADR-TRIPWIRE-STANDING-WAIVER/);
    assert.match(reason, /cli\/index\.mjs pr create/);
    assert.match(reason, /cli\/index\.mjs pr edit/);
  });
});

test("the sanctioned writer accepts a quoted title mentioning gh and a body file", async () => {
  await withManagedRepo(async (root) => {
    const { decision } = bash(root, "dev-loops-run cli/index.mjs pr create --title 'fix(gh): x' --body-file f.md", undefined);
    assert.equal(decision, "allow");
  });
});

test("an unclosed brace followed by a long comma run is decided fast and denies", async () => {
  await withManagedRepo(async (root) => {
    const started = Date.now();
    const { decision } = bash(root, `echo 'x{${",".repeat(400000)}'; gh pr edit 5 --body x`, undefined);
    assert.equal(decision, "deny");
    assert.ok(Date.now() - started < 10000, "the brace scan must be linear");
  });
});

test("a 64-way prefix with a huge final group denies before allocating the alternatives", async () => {
  await withManagedRepo(async (root) => {
    const { decision } = bash(root, `echo ${"{a,b}".repeat(6)}{${",".repeat(2500000)}}; gh pr edit 5 --body x`, undefined);
    assert.equal(decision, "deny");
  });
});

test("a word with many brace groups is decided fast and fails closed", async () => {
  await withManagedRepo(async (root) => {
    const groups = "{a,b,c}".repeat(25);
    const json = `[${Array.from({ length: 30 }, () => '{"a":1,"b":2}').join(",")}]`;
    for (const command of [
      `echo '${groups}'; gh pr edit 5 --body x`,
      `echo ${"{a,b}".repeat(30)}; git stash`,
      `gh api repos/o/r/issues/5/comments -f body='${json}'`,
      `gh pr ed{it,x}${"{,}".repeat(7)} 5 --body x`,
      // No readable `gh`: strings nested past the depth bound deny on their own.
      `eval "${DEEP_STRING.replace(/[\\"$`]/g, "\\$&")}"`,
    ]) {
      const started = Date.now();
      const { decision, reason } = bash(root, command, undefined);
      assert.equal(decision, "deny", command);
      if (command.startsWith("gh api")) assert.match(reason, /^OPERATOR-OWNED-LINE/, command);
      if (command.startsWith("eval ")) assert.match(reason, /ADR-TRIPWIRE-STANDING-WAIVER/, command);
      if (command.startsWith("gh pr ed{")) assert.match(reason, /launcher command read it/, "an over-cap deny names a usable exit");
      assert.ok(Date.now() - started < 10000, `${command.slice(0, 40)} must decide quickly`);
    }
  });
});

test("a quoted body-write word inside a command substitution still denies", async () => {
  await withManagedRepo(async (root) => {
    for (const command of [
      'echo $(gh pr "edit" 5 --body x)',
      'echo $(gh api repos/o/r/pulls/5 -f "body=x")',
      'echo "$(echo $(gh pr "edit" 5 --body x))"',
      'echo $(gh pr ed"it" 5 --body x)',
      'echo `gh pr edit 5 --body x`',
      'gh api repos/o/r/issues/5 -f "body=x"',
      "timeout 5 gh pr $'\\x65dit' 5 --body x",
      "echo $(gh pr $'\\145dit' 5 --body x)",
      "echo `gh pr $'\\x65dit' 5 --body x`",
      "echo `gh pr $'\\\\x65dit' 5 --body x`",
      "sudo gh api -X PATCH repos/o/r/pulls/5 --{field,raw-field}=body=x",
    ]) {
      assert.equal(bash(root, command, undefined).decision, "deny", command);
    }
  });
});

// Raw comment and review writes (`OPERATOR-OWNED-LINE`): the sanctioned writers refuse an
// operator-owned line, a raw write does not, so the token rule denies the write for every actor.
const MERGE_APPROVAL = "approve merge 0123456789abcdef0123456789abcdef01234567";
const COMMENT_ACTORS = [undefined, "developer", "dev-loop", "fixer"];
const BIG_WORD = "{a,b}".repeat(7);
// Five nested `$'...'` strings: past the depth bound of `segmentWriteKind`.
const DEEP_STRING = Array(5).fill().reduce((t) => `$'x ${t.replace(/[\\']/g, "\\$&")}'`, "a b");
const COMMENT_WRITES = [
  // A word past the brace limit or strings past the depth limit do not change the reason.
  `gh issue comment 5 --body 'see ${BIG_WORD} here'`,
  `gh pr review 5 --approve --body 'see ${BIG_WORD} here'`,
  `gh issue comment 5 --body 'x y'; echo ${BIG_WORD}`,
  `gh issue comment 5 --body "see ${DEEP_STRING.replace(/[\\"$`]/g, "\\$&")} here"`,
  ...["--body", "-b", "--body-file", "-F"].flatMap((flag) => [`gh pr comment 5 ${flag} '${MERGE_APPROVAL}'`, `gh issue comment 5 ${flag} '${MERGE_APPROVAL}'`]),
  `sh -c "gh pr comment 5 --body '${MERGE_APPROVAL}'"`,
  `bash -c 'gh issue comment 5 -b "${MERGE_APPROVAL}"'`,
  `echo $(gh pr comment 5 --body '${MERGE_APPROVAL}')`,
  `for n in 5 6; do gh pr comment $n --body '${MERGE_APPROVAL}'; done`,
  `timeout 60 gh pr comment 5 --body '${MERGE_APPROVAL}'`,
  `env GH_TOKEN=x gh pr comment 5 -F note.md`,
  "gh pr review 5 --comment -b 'x'",
  "gh pr review 5 --comment --body-file note.md",
  `sh -c "gh pr review 5 --comment -b '${MERGE_APPROVAL}'"`,
  "gh issue close 5 --comment x",
  "gh pr reopen feat/zsh -c x",
  "gh pr reopen zsh -c x",
  "gh issue close bash -c x",
  // A backslash-newline continuation joins `-` and `c` into the flag `-c`.
  "gh issue close 5 -\\\nc x",
  "gh pr close 5 -\\\nc x",
  "gh pr reopen 5 -\\\nc x",
  "gh issue reopen 5 --com\\\nment x",
  // An ANSI-C quoted `-c` exists only in the decoded words, so any `$'` word in a gh command is denied.
  "gh pr reopen zsh $'\\x2dc' x",
  "gh pr reopen zsh $'\\055c' x",
  "gh pr reopen zsh -$'c' x",
  "gh pr reopen sh $'\\x2d\\x63' x",
  "gh issue close bash $'\\x2dc' x",
  "gh issue close bash $'\\055c' x",
  "gh issue close bash $'\\x2d\\x63' x",
  "gh pr close bash $'\\x2dc' x",
  "gh pr reopen /bin/zsh $'\\x2dc' x",
  // Any ANSI-C word in a gh command is denied, including the last position and a flag glued to its value.
  "gh pr reopen 5 $'\\x2dcbody'",
  "gh pr reopen 5 $'\\x2dcAPPROVED'",
  "gh pr $'\\x72eopen' 5 $'\\x2dc' x",
  "gh issue $'\\x63lose' 5 $'\\x2dc' x",
  "eval gh pr reopen 5 \\$\\'\\\\x2dc\\' x",
  `eval gh pr reopen 5 "$"\\'"\\x2dc"\\' x`,
  // The only decoded `gh` sits in an appended region (nested `$'` or tick text), after the outer shell word.
  `eval "\\$'\\x67h'" pr reopen zsh $'\\x2dc' x`,
  `G=gh; eval "\\$G pr reopen zsh $'\\x2dc' x"; echo "$'gh'"`,
  "echo `\\gh` pr reopen zsh $'\\x2dc' x",
  // A double-quoted shell string keeps `$'...'` literal for the inner shell to decode.
  `bash -c "gh pr reopen 5 $'\\x2dc' x"`,
  `bash -c "gh pr comment 5 $'\\x2d\\x2dbody' x"`,
  `sh -c "gh pr reopen zsh $'\\x2dc' x"`,
  "gh issue reopen 5 -c x",
  "gh pr close 5 -c x",
  "gh pr reopen 5 --comment x",
  "gh issue close 5 -cx",
  "gh pr reopen 5 -c'text'",
  "gh pr close 5 -dc x",
  `sh -c "gh issue close 5 -c x"`,
  `sh -c "gh pr reopen sh -c x"`,
  // GH_EDITOR can supply the body through the editor flag.
  'GH_EDITOR="cp body.md" gh pr comment 5 -e',
  "gh issue comment 5 --editor",
  "gh issue comment 5 --edit-last",
  `gh api graphql -f query='mutation { addComment(input: {subjectId: "X", body: "${MERGE_APPROVAL}"}) { clientMutationId } }'`,
  `gh api graphql -f query='mutation($body:String!){addComment(input:{subjectId:"X",body:$body}){clientMutationId}}' -f body='${MERGE_APPROVAL}'`,
  `sh -c "gh api graphql -f query='mutation { addComment(input: {subjectId: \\"X\\", body: \\"x\\"}) { clientMutationId } }'"`,
  "gh api graphql -f query='mutation { addPullRequestReview(input: {pullRequestId: \"X\"}) { clientMutationId } }'",
  // The REST issue comment forms and graphql updateIssueComment get the comment reason too.
  `sh -c "gh api repos/o/r/issues/5/comments -f body=x"`,
  `sh -c "gh api -X PATCH repos/o/r/issues/comments/9 -f body=x"`,
  `sh -c "gh api repos/o/r/issues/5/comments --input f.json"`,
  `gh api graphql -f query='mutation { updateIssueComment(input: {id: "X", body: "x"}) { clientMutationId } }'`,
];
for (const command of COMMENT_WRITES) {
  test(`raw comment or review write is denied for the main agent and subagents: ${command}`, async () => {
    await withManagedRepo(async (root) => {
      for (const agentType of COMMENT_ACTORS) {
        const { decision, reason } = bash(root, command, agentType);
        assert.equal(decision, "deny", `${command} as ${agentType ?? "main agent"}`);
        assert.match(reason, /OPERATOR-OWNED-LINE[\s\S]*comment-issue\.mjs/, `${command} as ${agentType ?? "main agent"}`);
      }
    });
  });
}

test("a subagent raw comment write ends with the SUBAGENT_EXTERNAL_WRITE stop marker", async () => {
  await withManagedRepo(async (root) => {
    const { decision, reason } = bash(root, "gh issue comment 5 --body x", "developer");
    assert.equal(decision, "deny");
    assert.match(reason, /OPERATOR-OWNED-LINE[\s\S]*comment-issue\.mjs/);
    assert.match(reason.split("\n").at(-1), /^stop: escalate; SUBAGENT_EXTERNAL_WRITE; /);
    assert.equal(reason.split("\n").filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1);
  });
});

test("PR body edits, graphql updatePullRequest and PR review comment writes keep the body reason", async () => {
  await withManagedRepo(async (root) => {
    for (const command of [
      "gh pr edit 5 --body x",
      "gh pr edit 5 --body $'a\\nb'",
      `gh api graphql -f query='mutation { updatePullRequest(input: {pullRequestId: "X", body: "x"}) { clientMutationId } }'`,
      "gh api repos/o/r/pulls/5/comments -f body=x",
    ]) {
      const { decision, reason } = bash(root, command, undefined);
      assert.equal(decision, "deny", command);
      assert.match(reason, /ADR-TRIPWIRE-STANDING-WAIVER/, command);
    }
  });
});

test("the hook's own comment and body-write denies end with the policy-hook marker line (OPS-POLICY-HOOK-DENIAL-RECOVERABLE)", async () => {
  await withManagedRepo(async (root) => {
    const lastLine = (command) => bash(root, command, undefined).reason.split("\n").at(-1);
    // A raw `gh pr comment ... <<EOF` whose heredoc text holds "PR", "comment" and "body" tokens: a genuine raw comment write.
    assert.equal(
      lastLine("gh pr comment 5 --body-file tmp/x.md <<'EOF'\nPR comment body\nEOF"),
      `policy-hook: OPERATOR-OWNED-LINE; compliant form: ${POLICY_HOOK_COMPLIANT_FORMS["OPERATOR-OWNED-LINE"]}`,
    );
    // The wrapped REST comment write is the form the decider denies under ADR-TRIPWIRE-STANDING-WAIVER; the hook swaps in the marked comment reason.
    assert.equal(
      lastLine(`sh -c "gh api repos/o/r/issues/5/comments -f body=x"`),
      `policy-hook: OPERATOR-OWNED-LINE; compliant form: ${POLICY_HOOK_COMPLIANT_FORMS["OPERATOR-OWNED-LINE"]}`,
    );
    assert.equal(
      lastLine("gh pr edit 5 --body x"),
      `policy-hook: ADR-TRIPWIRE-STANDING-WAIVER; compliant form: ${POLICY_HOOK_COMPLIANT_FORMS["ADR-TRIPWIRE-STANDING-WAIVER"]}`,
    );
  });
});

test("sanctioned comment writers and reads stay allowed; an unmanaged repo is unchanged", async () => {
  await withManagedRepo(async (root) => {
    for (const command of [
      "dev-loops-run scripts/github/comment-issue.mjs --repo o/r --issue 5 --body-file x.md",
      "node scripts/github/edit-comment.mjs --repo o/r --comment-id 9 --body-file x.md",
      "gh pr list --json comments",
      'sh -c "gh search issues x"',
      "bash -c 'gh search issues x'",
      "/bin/bash -c 'gh search issues x'",
      'bash -c "gh pr list --json comments"',
      "gh pr checks 5",
      "x=$(tr $'\\n' ' ' < f)",
      "echo $(printf $'\\t') `tr $'\\n' ' ' < f`",
      "gh pr list --jq $'.title'",
      "gh pr list --json number | tr $'\\n' ' '",
      "git commit -m $'fix gh pr view\\nbody'",
      "git status",
    ]) {
      for (const agentType of [undefined, "developer"]) assert.equal(bash(root, command, agentType).decision, "allow", command);
    }
  });
  await withRepo(async (root) => {
    assert.equal(bash(root, "gh pr comment 5 --body x", undefined).decision, "allow");
  }, { managed: false });
});

test("a payload without a command string reaches the single allow", async () => {
  await withManagedRepo(async (root) => {
    const result = spawnSync("node", [BASH_HOOK], { input: JSON.stringify({ tool_name: "Bash", tool_input: {}, cwd: root }), encoding: "utf8", env: env() });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision : "allow", "allow");
  });
});

test("the hook entry point holds no second predicate list", () => {
  const source = fs.readFileSync(BASH_HOOK, "utf8");
  const classifierNames = [...source.replace(/\/\*\*[\s\S]*?\*\//, "").matchAll(/\bcommandContains\w+/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(classifierNames)], ["commandContainsGhPrMerge"]);
  const allows = [...source.matchAll(/emitAllow\(\)/g)];
  assert.equal(allows.length, 1);
  assert.ok(source.trimEnd().endsWith("emitAllow();"));
  assert.ok(allows[0].index > source.indexOf("decideBashGate(bashGateFacts)"));
});

// Every deny branch of `decideBashGate` must be reachable from the hook: the hook's reason equals the
// decider's reason for the same facts.
const DENY_BRANCHES = {
  judge: ["ls", "judge"],
  "fixer pull line": ["cd x && dev-loops-run scripts/github/pull-work-order.mjs f1-0123abcd", "fixer"],
  "coordinator verify": ["bun test", "dev-loop", { DEVLOOPS_COORDINATOR_READONLY: "1" }],
  "coordinator verify (gate-coordinator)": ["bun test", "gate-coordinator", { DEVLOOPS_COORDINATOR_READONLY: "1" }],
  "inline interpreter": ["python3 -c 'print(1)'"],
  "detached wait": ["nohup sleep 5 &"],
  "timeout wrapper": ["timeout 300 dev-loops-run scripts/github/merge-pr.mjs --repo o/r --pr 5"],
  "sub-issue write": ["gh api -X POST repos/o/r/issues/5/sub_issues -F sub_issue_id=9"],
  "reply/resolve bypass": ["gh api -X POST repos/o/r/pulls/5/comments/9/replies -f body=x"],
  "copilot request bypass": ["gh api -X POST repos/o/r/pulls/5/requested_reviewers -f 'reviewers[]=copilot'"],
  "copilot summon comment": ["gh pr comment 5 --body '/copilot re-review'"],
  "raw body write": ["gh pr edit 5 --body-file x.md"],
  "git stash": ["git stash"],
  "subagent raw external write": ["gh issue create --title x", "developer"],
  "gh pr create": ["gh pr create --title x"],
  "gh pr ready": ["gh pr ready 5"],
  "gh pr ready without a number": ["gh pr ready"],
  "gh pr merge without a number": ["gh pr merge", undefined, undefined, { humanMergeOnly: false }],
  "raw merge bypass": ["gh pr merge 5 --squash", undefined, undefined, { humanMergeOnly: false }],
  "graphql resolveReviewThread": ["gh api graphql -f query='mutation{resolveReviewThread(input:{threadId:\"x\"}){clientMutationId}}'"],
  "human-merge-only merge": ["gh pr merge 5 --squash"],
};
for (const [branch, [command, agentType, extraEnv, { humanMergeOnly = branch === "human-merge-only merge" } = {}]] of Object.entries(DENY_BRANCHES)) {
  test(`decideBashGate deny branch is reachable from the hook: ${branch}`, async () => {
    const { decideBashGate } = await import(path.resolve(".claude/hooks/_hook-decisions.mjs"));
    await withManagedRepo(async (root) => {
      if (/merge/.test(command) && !humanMergeOnly) fs.writeFileSync(path.join(root, ".devloops"), "version: 1\nautonomy:\n  humanMergeOnly: false\n", "utf8");
      const expected = decideBashGate({
        command, agentType: agentType ?? null, inManagedContext: true,
        enforceCoordinator: extraEnv?.DEVLOOPS_COORDINATOR_READONLY === "1", humanMergeOnly,
      });
      assert.equal(expected.decision, "deny", `decider must deny ${command}`);
      assert.deepEqual(bash(root, command, agentType, extraEnv), { decision: expected.decision, reason: expected.reason });
    });
  });
}

test("the hook denies a kill by pattern for every actor", async () => {
  await withManagedRepo(async (root) => {
    denyForEveryActor(root, 'pkill -f "bun test"', /OPS-NO-PATTERN-KILL/);
  });
});

// Spellings of a `--repo` value, and whether each one is proven foreign to the managed `acme/widgets`.
const REPO_SPELLINGS = [
  ["acme/widgets", false],
  ["ACME/Widgets", false],
  ["'acme/widgets'", false],
  ["github.com/acme/widgets", false],
  ["https://github.com/acme/widgets", false],
  ["https://github.com/acme/widgets.git", false],
  ["git@github.com:acme/widgets.git", false],
  ["other/tool", true],
  ["Other/Tool", true],
  ["'other/tool'", true],
  ["https://github.com/other/tool", false],
  ["other/tool.git", false],
];
const REPO_SCOPED_COMMANDS = [
  ["merge", (repo) => `gh pr merge 5 --repo ${repo}`, undefined, /RAW-GH-PR-MERGE-BYPASS/],
  ["ready", (repo) => `gh pr ready 5 --repo ${repo}`, undefined, /gh pr ready blocked/],
  ["create", (repo) => `gh pr create --repo ${repo} --fill`, undefined, /OPS-DRAFT-FIRST-PR/],
  ["external write", (repo) => `gh pr comment 5 --repo ${repo}`, "developer", /from a subagent are blocked/],
];
for (const [name, command, agentType, reason] of REPO_SCOPED_COMMANDS) {
  test(`the repository name comparison covers each --repo spelling: ${name}`, async () => {
    await withRepo(async (root) => {
      fs.writeFileSync(path.join(root, ".devloops"), "version: 1\nautonomy:\n  humanMergeOnly: false\n", "utf8");
      // Missing gate scripts: the probes fail without a network call.
      const missing = path.join(root, "no-gate-script.mjs");
      const gateEnv = { DEVLOOPS_PRE_PR_READY_GATE_SCRIPT: missing, DEVLOOPS_PRE_MERGE_GATE_SCRIPT: missing };
      for (const [repo, foreign] of REPO_SPELLINGS) {
        const result = bash(root, command(repo), agentType, gateEnv);
        assert.equal(result.decision, foreign ? "allow" : "deny", `${command(repo)}: ${result.reason}`);
        if (!foreign) assert.match(result.reason, reason, command(repo));
      }
    }, { remote: "git@github.com:acme/widgets.git" });
  });
}

// Commands read as gh reads them: each row is the command, the calling agent and whether it is denied.
const REPO_READING_ROWS = [
  ["gh pr merge -r feature/foo", undefined, true],
  ["gh pr merge 5 --repo other/tool --repo acme/widgets", undefined, true],
  ["gh pr merge https://github.com/acme/widgets/pull/5 --repo other/x", undefined, true],
  ["gh pr create --fill -r acme/widgets owner/reviewers", undefined, true],
  ["gh pr create --repo other/tool -R acme/widgets --fill", undefined, true],
  ["gh pr create --repo other/tool -mt -R acme/widgets --fill", undefined, true],
  [`gh pr merge 5 --repo acme/widgets --body "see --repo other/tool now"`, undefined, true],
  ["gh pr merge 5 --repo other/tool -Racme/widgets", undefined, true],
  [`gh pr merge 5 --repo other/tool --body "a; b" --repo acme/widgets`, undefined, true],
  ["gh pr merge 57 --repo other/tool && gh pr merge 5", undefined, true],
  ["gh pr merge 5 --repo other/tool && gh pr merge 5", undefined, true],
  ["gh pr create --repo other/tool; gh pr create", undefined, true],
  ["gh pr create --fill --repo other/tool && gh pr create --fill", undefined, true],
  ["gh pr ready 5 --repo other/tool && gh pr ready 5", undefined, true],
  ["gh pr merge 57 --repo other/tool && gh pr merge 5 --repo other/tool", undefined, false],
  ["gh pr merge 5 -R other/tool", undefined, false],
  ["gh pr create --fill --repo other/tool", undefined, false],
  [`gh pr create --repo other/tool --title "first\nsecond"`, undefined, false],
  // A URL never proves a foreign repository, and it must name the same repository as the flag or `GH_REPO`.
  ["gh pr merge https://github.com/other/tool/pull/5", undefined, true],
  ["gh pr merge https://github.com/other/tool/pull/5 --repo Other/Tool", undefined, false],
  ["GH_REPO=other/tool gh pr merge https://github.com/other/tool/pull/5", undefined, false],
  ["gh pr merge https://github.com/other/tool/pull/5 --repo acme/widgets", undefined, true],
  [`gh pr merge "\${PR:-https://github.com/other/tool/pull/5}"`, undefined, true],
  [`gh pr merge "\${PR:-https://github.com/acme/widgets/pull/5}" --repo other/tool`, undefined, true],
  // A URL in flag text is no argument.
  [`gh pr merge 5 --repo other/tool --body="see https://github.com/acme/widgets/pull/5"`, undefined, false],
  // No body flag: the hook denies every raw comment body write under its own rule.
  [`gh pr comment 5 --repo other/tool "see --repo acme/widgets now"`, "developer", false],
  ["gh issue comment https://github.com/acme/widgets/issues/5 --repo other/tool --delete-last --yes", "developer", true],
  ["gh issue comment https://github.com/other/tool/issues/5 --delete-last --yes", "developer", true],
  // gh never receives here-string or process substitution text as an argument.
  [`gh pr merge 5 --squash -F - <<< "https://github.com/other/tool/pull/7"`, undefined, true],
  ["gh pr merge 5 --squash -F <(echo https://github.com/other/tool/pull/7)", undefined, true],
  ["gh pr merge 5 --squash --body-file=<(echo https://github.com/other/tool/pull/7)", undefined, true],
  [`gh pr merge 5 --repo other/tool -F - <<< "note"`, undefined, false],
  [`gh pr merge 5 --repo other/tool --body "see <(x)"`, undefined, false],
  [`gh pr merge 5 --repo other/tool --body "$(cat <<'EOF'\nUse "parse(x)" here\nEOF\n)"`, undefined, false],
  ["gh pr merge 5 --squash -F <(echo --repo other/tool x)", undefined, true],
  // Only flags without a value can precede a clustered -R; the set depends on the verb.
  [`gh pr merge 5 --repo other/tool -t"Release 1.2"`, undefined, false],
  ["gh pr create --repo other/tool --fill -tRelease", undefined, false],
  // No b or f in the value: the older body-write token rule denies a `create` with such a short word.
  ["gh pr create --repo other/tool --fill -rRon", undefined, false],
  ["gh pr merge 5 --repo other/tool -sRacme/widgets", undefined, true],
  ["gh pr create --repo other/tool -fRacme/widgets", undefined, true],
];
// One test per row: each hook spawn gets its own timeout budget on a loaded runner.
for (const [command, agentType, denied] of REPO_READING_ROWS) {
  test(`the hook reads the repository of ${JSON.stringify(command)}`, async () => {
    await withRepo(async (root) => {
      fs.writeFileSync(path.join(root, ".devloops"), "version: 1\nautonomy:\n  humanMergeOnly: false\n", "utf8");
      const missing = path.join(root, "no-gate-script.mjs");
      const gateEnv = { DEVLOOPS_PRE_PR_READY_GATE_SCRIPT: missing, DEVLOOPS_PRE_MERGE_GATE_SCRIPT: missing };
      const result = bash(root, command, agentType, gateEnv);
      assert.equal(result.decision, denied ? "deny" : "allow", `${command}: ${result.reason}`);
    }, { remote: "git@github.com:acme/widgets.git" });
  });
}
