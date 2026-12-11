## Procedure

When your execution context has a `handoff`, treat it as the complete envelope for the repository of its `target`. Follow its nextAction, stopRules, requiredReads and sanctionedCommands; ruleReferences name the rule owners. Dispatch a dev-loops child by its bare agent type (`developer`, `fixer`, `review`, `judge`) when `loop claude-launch` rendered an override for that role.
<!-- section: entry:fresh -->
## Fresh entry

Your execution context has `entry: fresh`, a `target` and no handoff envelope. Resolve the state of the target yourself: run `dev-loops-run --repo-root <checkout> cli/index.mjs loop startup --issue <target.issue>` (or `--pr <target.pr>` when the target names a pull request) first, then load only the `requiredReads` of its output and follow its `nextAction`. Derive state from `loop startup` and `loop gate-coordination`, never from a copy in a brief. Hand back through the coordinator hand-back packet rule of `ruleReferences.stateDerivation`.
<!-- /section -->
<!-- section: harness:codex -->
## Codex bootstrap

Your execution context has a `codexBootstrap`. Apply these steps before scoped work:
1. Qualify shasum with command -v shasum before verification; stop if unavailable.
2. Verify every required contract's fixed relative/absolute path and authoritative digest (exact lowercase SHA-256 hash) with shasum -a 256; stop on missing, unreadable, malformed or mismatched metadata/bytes. digest is semantic authority; never substitute an excluded sha256 field.
3. Then fully read all contracts in order (dev-loop role, Codex runtime setup, main-agent baseline) before scoped artifact writes, Git writes or targeted verification; this grants no Claude hooks or new authority.
4. Resolve the `requiredReads` of the handoff in order relative to toolchainRoot and fully read them; these reads have no individual byte-hash claim.
5. Check actual cwd and branch with git rev-parse --show-toplevel and git branch --show-current. The `cwd` of the `codexBootstrap` records emission facts only; native dispatch has no cwd argument. Verify the handoff cwd and branch authority before continuation, use its valid isolated root as explicit cwd, and stop on invalid/conflicting/uncertain facts; never acquire a worktree from these facts.
6. Preserve the handoff nextAction, stopRules, allowedFiles, outputRefs and authority; record actual parent/child identities and CODEX_THREAD_ID or absence per Codex runtime setup. Report a precise blocker and stop when setup cannot be verified.
<!-- /section -->
