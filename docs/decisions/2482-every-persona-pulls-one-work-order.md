# 2482. Every persona pulls its brief from one command, as a role template and an execution context

## Status

Accepted — 2026-12-11 ([issue 2482](https://github.com/mfittko/dev-loops/issues/2482))

Amends [0106](./0106-workers-pull-deterministic-work-orders.md): a work order has two layers, an execution context and a role template, and the pull serves both through the same command. The context pull, the receipt and the immutability rules of that record stay in force.

Amends [0107](./0107-fixer-mutation-authority-bound-to-pulled-work-order.md): the fixer's Edit/Write grant also binds to the template pull when the order pins a template.

Amends [0115](./0115-dispatch-pointer-carries-the-execution-identity-alone.md): the sanctioned pull line has two more forms, `--role <role> <executionIdentity>` and `--role <role>`, and the execution identity has five more prefixes.

Amends [0164](./0164-coordinator-execution-identity-prefix.md): the coordinator prefix `c` becomes one entry of one identity map that holds all nine prefixes.

Amends [3887](./3887-pull-line-launcher-root.md): the judge boundary and the Pi reviewer gate also accept two root template forms, `dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs --role <role> <executionIdentity>` (anchored on the execution index entry under the root) and `dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs --role <role>` (anchored on the directory `<root>/tmp/work-order-executions`). The fixer boundary takes no root form.

Amends [0304](./0304-developer-pre-pr-self-check.md): the developer's brief moves to the same pulled context and template (slices S2 and S3 of the issue).

Amends [3876](./3876-main-session-review-dispatch-via-coordinator.md): the main session dispatches the coordinator as the pointer of a fresh coordinator work order, never a prose prompt. The route flags `--review`, `--ui-review`, `--lightweight` and `--auto` travel in its typed `startup` field, so `--auto` is no longer stated in the dispatch prompt.

## Context

Agents get their briefing over different paths. The review, judge, fixer and coordinator orders are pulled with the sanctioned pull line. The gate coordinator runs `gate runbook` as a second command. The developer runs `loop implementation-brief` by hand after a manual spec fetch. Docs, quality and refiner dispatches carry prose written by the dispatcher. Each emitter also mixes generic procedure text with run values in one order, so the generic text has two homes (the emitter strings and the agent definitions) and drifts, and a brief that the dispatcher writes by hand misses criteria that later gate rounds apply. The inventory and the retro evidence are in [issue 2482](https://github.com/mfittko/dev-loops/issues/2482).

The Claude session loads the hooks of the main checkout during a dev-loops PR gate, while the emitters, the pull and the acceptance consumers run from the PR worktree (ADR 0117, ADR 3920). A change of the pull forms therefore has to reach the main hooks before any emitter sends the new forms (`GATE-SELF-HOST-EXPAND-CONTRACT`).

## Decision

- A brief has two layers. The execution context is specific to one execution: the identifiers, the spec, the findings, the step-specific required reads. The role template is generic: the same bytes for every execution of the role at one repository revision, with no run value in it. The context names its template with a pin, `roleTemplate: { role, path, digest }`, where `path` is the stored template file and `digest` is `materializationHash` of its bytes. The work-order digest covers the context and so covers the template digest, and the absolute `path` is local material that the digest leaves out.
- One command, `scripts/github/pull-work-order.mjs`, has three forms, each also with the launcher root prefix `dev-loops-run --repo-root <checkout>` (ADR 3887):
  1. `<executionIdentity>` prints the context and writes the context receipt, as before.
  2. `--role <role> <executionIdentity>` is the bound template pull. `<role>` is the role of the identity prefix, or the pull refuses with `dispatch_identity_mismatch`. The pull resolves the context, runs the `materializationHash` check on the stored template bytes and prints them. It never rebuilds the template. It writes a template receipt under `tmp/work-order-receipts/templates/`, in a subdirectory so that the fixer grant scan of the receipt directory never reads it. A context that pins no template refuses with `role_template_not_pinned`. A stored template that is missing or changed refuses with `local_materialization_integrity_failure`, and its `recovery` is to re-emit the context.
  3. `--role <role>` builds the current template of `<role>` from the checkout it runs in, prints it with its digest and writes no receipt. A role with no template source yet refuses with `role_template_missing`, and its `recovery` is the plain context pull.
- The nine identity prefixes live in one map, `IDENTITY_ROLES` in `packages/core/src/loop/work-order-digest.mjs`: `r` review, `j` judge, `f` fixer, `c` coordinator, `d` developer, `w` docs, `q` quality, `s` refiner, `g` gate-coordinator. `EXECUTION_IDENTITY_RE` and the dispatch-pointer prefix table of the hook derive from it. A new role is one entry. The map moves out of `scripts/github/_work-order-protocol.mjs` so that the vendored hook bundle can read it.
- The template builder is extracted from `buildGateRunbook` into `scripts/github/_role-template.mjs`. It keeps the runbook's fail-closed checks (`contract_missing`, `rule_unresolved`, `contract_drift`), and a role registers its builder there. The runbook output stays byte-identical. Later slices add the template sources of the other roles.
- Acceptance needs a template receipt only when the context pins a template. The context receipt records the pinned `templateDigest`, and `verifyPullReceipt` then requires a template receipt of the same identity, role, work-order digest and template digest (`template_receipt_missing` or `template_receipt_mismatch` otherwise). Reviewer fan-in, `judge-pass` and the fixer verifier all accept through that function. An order that pins no template passes with its context receipt alone.
- The hooks accept the two template forms for every role. The judge boundary (`JUDGE_READ_BOUNDARY`) and the Pi read-only gate, which serves the reviewer, accept the plain forms and the root forms. A root form of the bound pull needs the execution index entry under the root, as the root form of the context pull does. The root lookup form names no identity, so it needs the directory `<root>/tmp/work-order-executions`. The fixer boundary (`FIXER_PULL_LINE`) accepts the plain forms only, so the fixer rule of ADR 3887 stays plain-only. The fixer's grant binding stays bound to the plain context pull, and the plain bound template pull records a second, template binding. A grant requires that template binding and a matching template receipt only for an order that pins a template.
- The lookup form prints a `toolchainRoot:` line after its digest. A template names its contracts as `<toolchainRoot>/...`; a pulled template resolves the placeholder against the `roleTemplate.toolchainRoot` of its context, and a lookup, which has no context, uses that line.
- A fresh coordinator emission (`--entry fresh`) records the unit it published in `current.json` beside the unit directories of its target, and an execution of another unit of that target refuses as superseded (`dispatch_reference_mismatch`, also at the coordinator hand-back). The record is written after the publish. Only a missing record means no record; an unreadable or malformed one refuses with `local_materialization_integrity_failure`. The route flags of the request travel in the typed `startup` field of the context.
- S0 is the expand step. It changes no emitter and no payload builder, so a main-checkout gate keeps working: the PR-head emitters print today's pointer and pull line, the PR-head puller serves them unchanged, and no order pins a template. S1 is the contract step: the emitters of review, judge, fixer and coordinator pin templates, and acceptance stops tolerating an order that pins none. Each later slice adds its role to the pointer-dispatch set when its emitter lands, so a role keeps its current dispatch path until then.

Rejected alternatives:

- One self-contained order per execution: every order repeats the generic procedure, and the text drifts from the agent definitions.
- A separate brief command per role: a second command and a second brief producer.
- Building the whole brief at pull time from agent type and head SHA: several units share role and head, and a rebuilt brief loses the digest binding to what the dispatcher emitted.
- Rebuilding the template at pull time: a worktree redirect or a renderer skew between the emitting and the pulling toolchain would change what the agent reads.

## Consequences

The main-checkout hooks accept both template forms and all nine prefixes before S1 changes any emitter, so the S1 gate runs on hooks that already know the forms. The hooks carry two more accepted line shapes. The anchor of the root lookup form is a directory, which binds the root to a checkout that ran an emitter and does not bind it against a PR that commits such a directory (the same residual as ADR 3887). Until S1 lands, `--role <role>` alone refuses with `role_template_missing` for every role, because no role has registered a template source.

The supersession of a coordinator unit has three limits:
- The record is keyed by `issue ?? pr` of the target. A fresh `--pr 10` unit does not supersede a resumed `{issue: 5, pr: 10}` emission, because the two keys differ. This record does not change the keying.
- A `current.json` lives in one tmp root. An emission into a second tmp root supersedes nothing in the first.
- The main-checkout puller of S0 has no `current.json` check, so a pointer rooted at the main checkout does not enforce supersession until S1 merges and the main checkout holds the new puller.
