const DEV_LOOP_TIMEOUT_CLASSIFICATION = Object.freeze({
  PERSISTENT_INTERNAL_WAIT: "persistent_internal_wait",
  EXTERNAL_HEALTHY_WAIT: "external_healthy_wait",
});

export const PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY = Object.freeze({
  classification: DEV_LOOP_TIMEOUT_CLASSIFICATION.PERSISTENT_INTERNAL_WAIT,
  minimumTimeoutMs: 3_600_000,
  defaultTimeoutMs: 3_600_000,
});

export const EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY = Object.freeze({
  classification: DEV_LOOP_TIMEOUT_CLASSIFICATION.EXTERNAL_HEALTHY_WAIT,
  minimumTimeoutMs: 1_800_000,
  defaultTimeoutMs: 1_800_000,
});

interface TimeoutPolicy {
  classification: string;
  minimumTimeoutMs: number;
  defaultTimeoutMs: number;
}

interface TimeoutRequest {
  timeoutMs?: number;
  explicitProbe?: boolean;
  contextLabel?: string;
  contractLabel?: string;
}

function formatTimeoutDuration(timeoutMs: number) {
  if (timeoutMs === 3_600_000) {
    return "1 hour";
  }

  if (timeoutMs === 1_800_000) {
    return "30 minutes";
  }

  return `${timeoutMs} ms`;
}

function enforceTimeoutPolicy(policy: TimeoutPolicy, { timeoutMs = policy.defaultTimeoutMs, explicitProbe = false, contextLabel, contractLabel }: TimeoutRequest) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new Error(`${contextLabel} timeout must be a non-negative integer`);
  }

  if (explicitProbe) {
    return 0;
  }

  if (timeoutMs === 0) {
    throw new Error(`${contextLabel} uses the ${contractLabel} timeout contract; use an explicit probe/status path instead of timeout 0.`);
  }

  if (timeoutMs < policy.minimumTimeoutMs) {
    throw new Error(`${contextLabel} requires at least ${policy.minimumTimeoutMs} ms (${formatTimeoutDuration(policy.minimumTimeoutMs)}) for ${contractLabel} waits; received ${timeoutMs}.`);
  }

  return timeoutMs;
}

export function enforcePersistentInternalWaitTimeout(options: TimeoutRequest = {}) {
  return enforceTimeoutPolicy(
    PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY,
    {
      contextLabel: "Persistent internal wait",
      contractLabel: "persistent internal",
      ...options,
    },
  );
}

export function enforceExternalHealthyWaitTimeout(options: TimeoutRequest = {}) {
  return enforceTimeoutPolicy(
    EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY,
    {
      contextLabel: "External healthy wait",
      contractLabel: "external healthy",
      ...options,
    },
  );
}
