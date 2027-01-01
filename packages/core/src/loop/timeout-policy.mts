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

interface TimeoutRequest {
  timeoutMs?: number;
  explicitProbe?: boolean;
  contextLabel?: string;
  contractLabel?: string;
}

export function enforceExternalHealthyWaitTimeout({
  timeoutMs = EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY.defaultTimeoutMs,
  explicitProbe = false,
  contextLabel = "External healthy wait",
  contractLabel = "external healthy",
}: TimeoutRequest = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new Error(`${contextLabel} timeout must be a non-negative integer`);
  }

  if (explicitProbe) {
    return 0;
  }

  if (timeoutMs === 0) {
    throw new Error(`${contextLabel} uses the ${contractLabel} timeout contract; use an explicit probe/status path instead of timeout 0.`);
  }

  const { minimumTimeoutMs } = EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY;
  if (timeoutMs < minimumTimeoutMs) {
    throw new Error(`${contextLabel} requires at least ${minimumTimeoutMs} ms (30 minutes) for ${contractLabel} waits; received ${timeoutMs}.`);
  }

  return timeoutMs;
}
