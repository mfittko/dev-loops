// ADR 0238: the one trust predicate for comment, review and thread text that can
// reach an agent. Owner rule: GATE-REVIEW-COMMENT-TRUST in
// skills/docs/gate-review-sub-loop-contract.md.
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
// The sanctioned Copilot pull-request reviewer, matched exactly (GraphQL login, with or without
// the [bot] suffix, and the bare `Copilot` login the REST API emits for the same Bot).
const SANCTIONED_COPILOT_REVIEWER = /^(?:copilot-pull-request-reviewer(?:\[bot\])?|copilot)$/i;

const GITHUB_ACTIONS_BOT = /^github-actions(?:\[bot\])?$/i;

interface TrustConfig {
  githubActionsBot: boolean;
  reviewers: readonly string[];
}

const BUILTIN_TRUST_CONFIG: Readonly<TrustConfig> = Object.freeze({ githubActionsBot: true, reviewers: Object.freeze([]) });
let trustConfig = BUILTIN_TRUST_CONFIG;

/** Sets the process-scoped trust config once per entry script; a missing key takes the built-in default. */
export function setCommentTrustConfig({ githubActionsBot = true, reviewers = [] }: { githubActionsBot?: boolean; reviewers?: readonly string[] } = {}) {
  trustConfig = Object.freeze({ githubActionsBot, reviewers: Object.freeze(reviewers.map((entry) => entry.toLowerCase())) });
}

// GraphQL returns a Bot login without `[bot]` and REST returns it with: strip the suffix on both sides. A `[bot]` entry also needs type Bot; a plain entry matches the login, or a Bot's login in either form.
const stripBotSuffix = (value: string) => value.replace(/\[bot\]$/i, "");
function isConfiguredReviewer(name: string, isBot: boolean) {
  const lower = name.toLowerCase();
  return trustConfig.reviewers.some((entry) => (entry.endsWith("[bot]") ? isBot && stripBotSuffix(lower) === stripBotSuffix(entry) : lower === entry || (isBot && stripBotSuffix(lower) === entry)));
}

/** Exact match on the sanctioned Copilot reviewer login; `copilot-helper[bot]` and other lookalikes are false. */
export function isSanctionedCopilotReviewerLogin(login: unknown) {
  return typeof login === "string" && SANCTIONED_COPILOT_REVIEWER.test(login);
}

interface TrustOptions {
  /** Admits the sanctioned Copilot reviewer (a Bot whose login is exactly copilot-pull-request-reviewer, with an optional [bot] suffix, or Copilot). */
  allowCopilot?: boolean;
}

export function isTrustedCommentAuthor({ login, type, association }: { login?: unknown; type?: unknown; association?: unknown } = {}, { allowCopilot = false }: TrustOptions = {}) {
  const name = typeof login === "string" ? login : "";
  if (name.length === 0) return false;
  const typeIsBot = typeof type === "string" && type.toLowerCase() === "bot";
  const isBot = typeIsBot || /\[bot\]$/i.test(name);
  if (allowCopilot && SANCTIONED_COPILOT_REVIEWER.test(name) && isBot) return true;
  // Trusted by default; `trust.githubActionsBot: false` turns it off (ADR 0290).
  if (trustConfig.githubActionsBot && GITHUB_ACTIONS_BOT.test(name) && isBot) return true;
  if (isConfiguredReviewer(name, typeIsBot)) return true;
  // Exact sanctioned logins with a non-Bot type stay untrusted; a lookalike such as `copilot-fan` or `github-actions-fan` is judged by association.
  if (SANCTIONED_COPILOT_REVIEWER.test(name) || GITHUB_ACTIONS_BOT.test(name) || isBot) return false;
  return isTrustedAssociation(association);
}

/** GraphQL comment node: `author { login __typename }` plus `authorAssociation`. A missing association is untrusted. The viewer's own comments (`viewerDidAuthor`, set by GitHub, never by the commenter) are trusted so a gate posting under a bot identity keeps its own threads. */
export function isTrustedGraphqlComment(comment: any, options?: TrustOptions) {
  return comment?.viewerDidAuthor === true || isTrustedCommentAuthor({ login: comment?.author?.login, type: comment?.author?.__typename ?? comment?.author?.type, association: comment?.authorAssociation }, options);
}

/** REST comment or review: `user.login`, `user.type`, `author_association`. */
export function isTrustedRestComment(comment: any, options?: TrustOptions) {
  return isTrustedCommentAuthor({ login: comment?.user?.login, type: comment?.user?.type, association: comment?.author_association }, options);
}

export const UNTRUSTED_COMMENT_REMEDY = "a maintainer (OWNER, MEMBER or COLLABORATOR) replies to or resolves the thread, or restates the finding, or the repo lists the login under `trust.reviewers` in `.devloops` on the default branch";

/** Remedy for a skipped PR conversation comment, which has no thread to reply to or resolve. */
export const UNTRUSTED_CONVERSATION_COMMENT_REMEDY = "a maintainer (OWNER, MEMBER or COLLABORATOR) restates the request in their own comment";

/** Association-only trust: a configured `trust.reviewers` login never passes here, so it cannot approve a merge or source a review-body fix (ADR 0290). */
export function isTrustedAssociation(association: unknown) {
  return TRUSTED_ASSOCIATIONS.has(typeof association === "string" ? association.toUpperCase() : "");
}
