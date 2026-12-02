import { ApiError } from "../apiResponse.ts";

export type AutopilotProbeDisposition = "legacy-inactive" | "legacy-disabled" | "blocked";

export const MAX_AUTOPILOT_PROBE_RETRIES = 5;

export type AutopilotProbeFailurePlan =
  | { action: "stop-legacy"; disposition: Exclude<AutopilotProbeDisposition, "blocked"> }
  | { action: "retry"; delayMs: number }
  | { action: "stop-blocked"; retryExhausted: boolean };

export function exactAutopilotApiCode(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.detailEnvelope !== "nested-detail"
      || error.detailData === null || typeof error.detailData !== "object"
      || Array.isArray(error.detailData)) return null;
  const row = error.detailData as Record<string, unknown>;
  const keys = Object.keys(row).sort();
  if (keys.length !== 2 || keys[0] !== "code" || keys[1] !== "message") return null;
  return typeof row.code === "string" && typeof row.message === "string" ? row.code : null;
}

/** Only these exact 409s prove that mounting the legacy runner is safe. */
export function classifyAutopilotProbeError(error: unknown): AutopilotProbeDisposition {
  if (!(error instanceof ApiError) || error.status !== 409) return "blocked";
  const code = exactAutopilotApiCode(error);
  if (code === "autopilot_not_active") return "legacy-inactive";
  // 两个部署开关码都是稳定事实:真实场次全关时门禁按分类报
  // autopilot_real_sessions_disabled(D2),与模拟开关关闭同样安全地放行人工平面。
  if (code === "autopilot_p0a_disabled"
      || code === "autopilot_real_sessions_disabled") return "legacy-disabled";
  return "blocked";
}

/** Network uncertainty stays fail-closed but should recover without a reload. */
export function isRetryableAutopilotProbeError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 408 || error.status === 429
      || error.status >= 500;
  }
  return error instanceof TypeError;
}

/**
 * Turn one failed `/autopilot/next` read into a bounded lifecycle decision.
 *
 * `autopilot_not_active` and an explicitly disabled P0a gate are stable facts for
 * the current capability/session epoch.  They admit the manual runner once, but
 * must never create a 1.5 second 409 request storm: polling stops until an
 * explicit serverOwned wake (sync/autopilotWake.ts — console 权威回执证明服务器
 * 已持有本场次后发的一次性唤醒) or a capability/session epoch change.  Network
 * uncertainty remains fail-closed and retries with a finite exponential budget;
 * re-pairing (a new capability epoch) is the explicit way to obtain a fresh
 * budget.
 */
export function planAutopilotProbeFailure(
  error: unknown,
  retryAttempt: number,
): AutopilotProbeFailurePlan {
  const disposition = classifyAutopilotProbeError(error);
  if (disposition !== "blocked") {
    return { action: "stop-legacy", disposition };
  }
  if (!isRetryableAutopilotProbeError(error)) {
    return { action: "stop-blocked", retryExhausted: false };
  }
  if (!Number.isSafeInteger(retryAttempt) || retryAttempt < 0
      || retryAttempt >= MAX_AUTOPILOT_PROBE_RETRIES) {
    return { action: "stop-blocked", retryExhausted: true };
  }
  return {
    action: "retry",
    delayMs: Math.min(1_500 * (2 ** Math.min(retryAttempt, 4)), 15_000),
  };
}

/**
 * 所有权探测先重放本 owner 滞留的回执，再读 /next。
 *
 * 重放被 409 拒绝、本会落 blocked 时，它只证明这条回执送不进去，证明不了本场还在
 * 自动带练：换凭据后撞号的 autopilot_ack_conflict 由服务器先于模式检查判出，转人工
 * 之后照样是它，老人端就永远回不到人工平面。所以只在这时多读一次 /next：拿到
 * stop-legacy 的精确 409，就把它交给探测收口；200、别的拒绝、断网，一律原样抛回
 * 回执的拒绝。回执不丢不改，切回自动带练时照样先重放它。
 */
export async function drainPendingUnlessReleased<T>(
  drainPending: () => Promise<T>,
  next: () => Promise<unknown>,
): Promise<T> {
  try {
    return await drainPending();
  } catch (refusal) {
    if (!(refusal instanceof ApiError) || refusal.status !== 409
        || classifyAutopilotProbeError(refusal) !== "blocked") throw refusal;
    try {
      await next();
    } catch (error) {
      if (classifyAutopilotProbeError(error) !== "blocked") throw error;
    }
    throw refusal;
  }
}
