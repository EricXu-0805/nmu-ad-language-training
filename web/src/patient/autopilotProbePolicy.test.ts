import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ApiError } from "../apiResponse.ts";
import {
  classifyAutopilotProbeError,
  drainPendingUnlessReleased,
  isRetryableAutopilotProbeError,
  MAX_AUTOPILOT_PROBE_RETRIES,
  planAutopilotProbeFailure,
} from "./autopilotProbePolicy.ts";

function exact(code: string): ApiError {
  return new ApiError(
    409,
    "probe",
    { code, message: "probe" },
    "nested-detail",
  );
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail("应当 reject");
}

test("legacy is admitted only by the two exact canonical 409 proofs", () => {
  assert.equal(classifyAutopilotProbeError(exact("autopilot_not_active")), "legacy-inactive");
  assert.equal(classifyAutopilotProbeError(exact("autopilot_p0a_disabled")), "legacy-disabled");
  // D2 分类先行后,真实场次全关的门禁码是 real_sessions_disabled:同样是稳定的
  // 部署开关事实,患者端应挂载人工平面而不是吓人的 blocked 屏。
  assert.equal(
    classifyAutopilotProbeError(exact("autopilot_real_sessions_disabled")),
    "legacy-disabled");
  for (const error of [
    exact("autopilot_state_invalid"),
    new ApiError(500, "down"),
    new ApiError(409, "decorated", {
      code: "autopilot_not_active", message: "probe", request_id: "trace",
    }, "nested-detail"),
    new ApiError(409, "top-level", {
      code: "autopilot_not_active", message: "probe",
    }, "noncanonical-json"),
  ]) {
    assert.equal(classifyAutopilotProbeError(error), "blocked");
  }
});

test("network uncertainty retries while permanent contracts remain blocked", () => {
  assert.equal(isRetryableAutopilotProbeError(new TypeError("network")), true);
  assert.equal(isRetryableAutopilotProbeError(new ApiError(0, "offline")), true);
  assert.equal(isRetryableAutopilotProbeError(new ApiError(408, "timeout")), true);
  assert.equal(isRetryableAutopilotProbeError(new ApiError(503, "down")), true);
  assert.equal(isRetryableAutopilotProbeError(new ApiError(401, "expired")), false);
  assert.equal(isRetryableAutopilotProbeError(new Error("bad contract")), false);
});

test("inactive and disabled gates stop polling for the current paired session", () => {
  assert.deepEqual(planAutopilotProbeFailure(
    exact("autopilot_not_active"), 0,
  ), {
    action: "stop-legacy",
    disposition: "legacy-inactive",
  });
  assert.deepEqual(planAutopilotProbeFailure(
    exact("autopilot_p0a_disabled"), 0,
  ), {
    action: "stop-legacy",
    disposition: "legacy-disabled",
  });
});

test("transient probe failures use finite exponential backoff", () => {
  const transient = new ApiError(503, "down");
  assert.deepEqual(
    Array.from({ length: MAX_AUTOPILOT_PROBE_RETRIES }, (_, attempt) => (
      planAutopilotProbeFailure(transient, attempt)
    )),
    [
      { action: "retry", delayMs: 1_500 },
      { action: "retry", delayMs: 3_000 },
      { action: "retry", delayMs: 6_000 },
      { action: "retry", delayMs: 12_000 },
      { action: "retry", delayMs: 15_000 },
    ],
  );
  assert.deepEqual(
    planAutopilotProbeFailure(transient, MAX_AUTOPILOT_PROBE_RETRIES),
    { action: "stop-blocked", retryExhausted: true },
  );
  assert.deepEqual(
    planAutopilotProbeFailure(exact("autopilot_state_invalid"), 0),
    { action: "stop-blocked", retryExhausted: false },
  );
});

test("滞留回执的 409 挡不住「服务器已不自动带练」:再读一次 /next,stop-legacy 的精确 409 换成它", async () => {
  // 12-02 C 路:换凭据后第一条 ACK 撞上旧凭据用过的序号。apply_device_ack 先判重放、
  // 后看模式,转人工之后这条回执仍是 409 autopilot_ack_conflict,每次探测都先撞它。
  const conflict = exact("autopilot_ack_conflict");
  for (const released of [
    exact("autopilot_not_active"),
    exact("autopilot_p0a_disabled"),
    exact("autopilot_real_sessions_disabled"),
  ]) {
    let nextCalls = 0;
    const error = await rejection(drainPendingUnlessReleased(
      async () => { throw conflict; },
      async () => { nextCalls += 1; throw released; },
    ));
    assert.equal(error, released);
    assert.equal(nextCalls, 1);
    assert.equal(planAutopilotProbeFailure(error, 0).action, "stop-legacy");
  }
});

test("/next 证明不了已释放时原样抛回回执的 409:200、别的拒绝、断网都不改告警档", async () => {
  const conflict = exact("autopilot_ack_conflict");
  for (const next of [
    async () => null,
    async () => ({ command_key: "cmd-still-owned" }),
    async () => { throw exact("autopilot_runtime_inactive"); },
    async () => {
      throw new ApiError(409, "decorated", {
        code: "autopilot_not_active", message: "probe", request_id: "trace",
      }, "nested-detail");
    },
    async () => { throw new ApiError(503, "down"); },
    async () => { throw new TypeError("network"); },
  ]) {
    assert.equal(await rejection(drainPendingUnlessReleased(
      async () => { throw conflict; }, next)), conflict);
  }
  assert.deepEqual(planAutopilotProbeFailure(conflict, 0),
    { action: "stop-blocked", retryExhausted: false });
});

test("只有本会落 blocked 的 409 才多读 /next:成功、瞬时失败、凭据失效、本地错误、已能回人工的拒绝都不读", async () => {
  let nextCalls = 0;
  const next = async () => { nextCalls += 1; throw exact("autopilot_not_active"); };
  const drained = { commandKey: "cmd-drained" };
  assert.equal(await drainPendingUnlessReleased(async () => drained, next), drained);
  assert.equal(await drainPendingUnlessReleased(async () => null, next), null);
  for (const refusal of [
    new ApiError(503, "down"),
    new ApiError(0, "offline"),
    new TypeError("network"),
    new ApiError(401, "revoked"),
    new Error("已有未定型的 ACK 投递，禁止重放"),
    exact("autopilot_not_active"),
    exact("autopilot_p0a_disabled"),
  ]) {
    assert.equal(await rejection(drainPendingUnlessReleased(
      async () => { throw refusal; }, next)), refusal);
  }
  assert.equal(nextCalls, 0);
});

test("所有权探测只经 drainPendingUnlessReleased 重放回执,证明释放用同一个 transport 的 /next", () => {
  const source = readFileSync(new URL("./usePatientAutopilot.ts", import.meta.url), "utf8");
  assert.match(source,
    /const drained = await drainPendingUnlessReleased\(\s*\(\) => delivery\.drainPending\(\),\s*\(\) => autopilotHttpTransport\.next\(sessionId\)\);/);
  assert.equal(source.split("drainPending()").length, 2);
});

test("patient hook has no inactive standby loop and fences every passive terminal poll", () => {
  const source = readFileSync(new URL("./usePatientAutopilot.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /standby probe/);
  assert.doesNotMatch(source, /window\.setTimeout\(check,\s*[\d_]+\)/);
  assert.match(source, /if \(!sessionId \|\| input\.sessionTerminal\)/);
  assert.match(source, /mediaAllowed \|\| !probeAllowed/);
  assert.match(source, /input\.sessionPaused \|\| input\.sessionTerminal/);
});
