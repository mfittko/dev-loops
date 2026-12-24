# Structural quality

Canonical owner for structural quality standards across all workflow families.

## Core principles

- **KISS**: Keep implementations simple; prefer thin glue over thick abstraction
- **SRP**: Single Responsibility Principle — one reason to change per module
- **YAGNI**: Don't add speculative features, compatibility shims, or unused abstractions
- **Strict TypeScript** (`extension/*.ts`): No `any`, no implicit coercion, explicit return types

<!-- rule: DESIGN-SIMPLEST-FIRST -->
`DESIGN-SIMPLEST-FIRST`: before any code, the planner MUST state the simplest design that meets every AC row, name the heavier alternatives it rejects and why, and compare the slice cost with the cost of the problem it fixes. Every input, flag, branch and abstraction MUST trace to an AC row. The issue body and each slice carry this as a `## Simplest design` section. A speculative input, flag, branch or abstraction with no AC row is removed before the first push. The rule binds every role, including the grill, the reviewers, the judge and the fixer. A role that wants an addition with no AC row proposes it to the operator and does not add it. In a spike with a [stretch target](spike-mode-contract.md#stretch-target), the rule applies from the Recommendation on, and a graduated plan follows the rule unchanged.

A diff that adds a hard guardrail, refusal or required hand-back MUST answer the three questions of `PURPOSE-GUIDANCE-FIRST` in the [contract style guide](contract-style-guide.md); when the third answer is yes, that is a finding.

## Deep review standards

Apply these standards and the self-check rules below during implementation, not just at review time:

1. **Cohesion**: Related functionality lives together; unrelated functionality is separated
2. **Coupling**: Minimize dependencies between modules; prefer explicit injection over globals
3. **Error handling**: All error paths are explicit and tested; no silent failures
4. **Testability**: Every public function is independently testable; no hidden state
5. **Naming**: Names describe what, not how; consistent vocabulary across codebase

## Implementation self-check rules

- **Prefer deletion over addition**: Question every new file, export, layer, and moving part. If it does not earn its keep, remove it.
- **File size ceiling**: Files over ~1k lines need extraction or an explicit justification kept in a code comment or doc reference.
- **Logic placement**: Do not bolt conditionals onto unrelated paths; push logic into its own dedicated boundary.
- **Avoid thin abstractions**: No thin wrappers, re-export-only files, or identity abstractions that add indirection without clarity.
- **No leaky abstractions**: Do not leak feature-specific logic into shared or general-purpose modules.

## Code-comment convention

Code comments describe behavior and never cite PR or issue numbers (those are ephemeral tracker references that rot).

A rule ID (e.g. `WORKTREE-DEFAULT-BRANCH-GUARD`, `GATE-EXEC-FIRST-WAVE-RELEASE`) is a stable contract identifier and may be cited. Where a script refuses an operation because a rule forbids it, name the rule ID in the **enforcement error message** (asserted by a test) rather than only in a comment. The rule-registry validator (`validate-rule-ownership.mjs`) counts a `runtime`-classified rule as enforced only when that ID appears in a **refusal/error string** in runtime source. A comment, docstring, usage text, or data/log string does not count. See `required-rules.json` `enforcement` classification.

## Anti-patterns to avoid

- Over-engineering: adding abstraction layers "just in case"
- Copy-paste duplication: extracting shared logic too late
- Magic values: undocumented constants or configuration
- God modules: single file doing too many unrelated things

## Cross-references

- [Anti-patterns](anti-patterns.md)
- [Validation policy](validation-policy.md)
