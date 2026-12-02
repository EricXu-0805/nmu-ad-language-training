import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ApiError } from "../apiResponse.ts";
import {
  classifyAutopilotDrainFailure,
  drainRetryDelayMs,
  pendingAckPermanentlyFenced,
} from "./autopilotDrainRetryPolicy.ts";

function canonical(status: number, code: string): ApiError {
  const detail = { code, message: "test" };
  return new ApiError(status, "test", detail, "nested-detail");
}

test("drain retries only uncertainty and transient server failures", () => {
  assert.equal(classifyAutopilotDrainFailure(new TypeError("network")), "retry");
  assert.equal(classifyAutopilotDrainFailure(new ApiError(408, "timeout")), "retry");
  assert.equal(classifyAutopilotDrainFailure(new ApiError(429, "busy")), "retry");
  assert.equal(classifyAutopilotDrainFailure(new ApiError(503, "down")), "retry");
  assert.equal(classifyAutopilotDrainFailure(canonical(
    409, "autopilot_drain_not_current")), "retry");
  assert.deepEqual([0, 1, 2, 3, 4, 10].map(drainRetryDelayMs), [
    1_500, 3_000, 6_000, 12_000, 15_000, 15_000,
  ]);
});

test("released, credential and permanent contract failures do not request-storm", () => {
  assert.equal(classifyAutopilotDrainFailure(canonical(
    409, "autopilot_not_active")), "released");
  assert.equal(classifyAutopilotDrainFailure(new ApiError(401, "expired")),
    "repair-credential");
  assert.equal(classifyAutopilotDrainFailure(new ApiError(403, "wrong device")),
    "repair-credential");
  assert.equal(classifyAutopilotDrainFailure(canonical(
    409, "autopilot_drain_target_invalid")), "blocked");
  assert.equal(classifyAutopilotDrainFailure(new ApiError(422, "contract")), "blocked");
  assert.equal(classifyAutopilotDrainFailure(new Error("invalid response")), "blocked");
});

// 2026-12-02 S2 07:41:57:平板丢了场次凭据,/device/attach 换发新凭据、吊销旧凭据。
// 暂停那条命令发给的是旧凭据,新页面问 drain-target 得 409 drain_device_mismatch,
// 进了告警档,之后每次「继续」都叫不醒。走得到这条拒绝,本页凭据一定有效(吊销/
// 过期是 401,只可恢复是 409 recovery_only);create_capability 又会吊销本场次其余
// 全部未吊销凭据,所以发行凭据只能是被吊销的那张,服务器拿这次吊销当收麦证明。
// 本页没有媒体要收、也没有证据要交,只该平静地等研究者「继续」。
test("换凭据后旧命令的 drain device mismatch 判为 issuer-revoked,其余分类一条不变", () => {
  assert.equal(classifyAutopilotDrainFailure(canonical(
    409, "autopilot_drain_device_mismatch")), "issuer-revoked");
  // 只认精确的 canonical 409:带额外字段、非 nested-detail 都不算这条证据。
  assert.equal(classifyAutopilotDrainFailure(new ApiError(409, "test", {
    code: "autopilot_drain_device_mismatch", message: "test", request_id: "trace",
  }, "nested-detail")), "blocked");
  assert.equal(classifyAutopilotDrainFailure(new ApiError(409, "test", {
    code: "autopilot_drain_device_mismatch", message: "test",
  }, "noncanonical-json")), "blocked");
  assert.equal(classifyAutopilotDrainFailure(canonical(
    503, "autopilot_drain_device_mismatch")), "retry");
  for (const code of [
    "autopilot_drain_target_unavailable", "autopilot_drain_not_current",
    "autopilot_drain_cas_conflict", "autopilot_drain_pause_mismatch",
    "autopilot_command_not_current", "autopilot_revision_conflict",
  ]) {
    assert.equal(classifyAutopilotDrainFailure(canonical(409, code)), "retry", code);
  }
  for (const code of [
    "autopilot_drain_target_invalid", "autopilot_drain_proof_missing",
    "autopilot_drain_invalid", "autopilot_runtime_inactive",
    "autopilot_command_device_mismatch", "device_capability_recovery_only",
  ]) {
    assert.equal(classifyAutopilotDrainFailure(canonical(409, code)), "blocked", code);
  }
  for (const code of ["autopilot_not_active", "autopilot_p0a_disabled"]) {
    assert.equal(classifyAutopilotDrainFailure(canonical(409, code)), "released", code);
  }
  assert.equal(classifyAutopilotDrainFailure(canonical(
    401, "device_capability_revoked")), "repair-credential");
});

test("hook 收到 issuer-revoked 进 blocked 平静档、不再重试;告警档分支原样保留", () => {
  const source = readFileSync(new URL("./usePatientAutopilot.ts", import.meta.url), "utf8");
  const drainCatch = source.slice(
    source.indexOf("const disposition = classifyAutopilotDrainFailure(error);"),
    source.indexOf("const delay = drainRetryDelayMs(retryAttempt);"));
  const calmAt = drainCatch.indexOf('if (disposition === "issuer-revoked") {');
  assert.ok(calmAt > 0, "收麦 catch 必须单独处理 issuer-revoked");
  const calm = drainCatch.slice(calmAt, drainCatch.indexOf("return;", calmAt));
  assert.match(calm, /setMode\("blocked"\);/);
  assert.match(calm, /setBlockedCalm\(true\);/);
  assert.match(calm, /setBlockedRetryExhausted\(false\);/);
  assert.match(calm, /setReason\("练习已暂停，请稍候"\);/);
  assert.doesNotMatch(calm, /setTimeout|report\(\)|DEVICE_PAIR_REQUIRED_EVENT/);
  const alarmAt = drainCatch.indexOf('if (disposition === "blocked") {');
  const alarm = drainCatch.slice(alarmAt, drainCatch.indexOf("return;", alarmAt));
  assert.match(alarm, /setBlockedCalm\(false\);/);
  assert.match(alarm, /收麦证据与服务器状态不一致/);
});

test("只有精确的 409 command_not_current 判为代际围栏可丢弃", () => {
  assert.equal(pendingAckPermanentlyFenced(
    canonical(409, "autopilot_command_not_current")), true);
  assert.equal(pendingAckPermanentlyFenced(
    canonical(409, "autopilot_runtime_inactive")), false);
  assert.equal(pendingAckPermanentlyFenced(
    canonical(409, "autopilot_revision_conflict")), false);
  assert.equal(pendingAckPermanentlyFenced(
    canonical(500, "autopilot_command_not_current")), false);
  assert.equal(pendingAckPermanentlyFenced(new TypeError("network")), false);
  assert.equal(pendingAckPermanentlyFenced(new Error("parse")), false);
});


test("收麦交接不再被「仍在 server 模式」挡住:暂停即应答,无上下文(刷新)也应答", () => {
  const source = readFileSync(new URL("./usePatientAutopilot.ts", import.meta.url), "utf8");
  // 暂停落在命令领取窗口时,runtime_inactive 先把本机踢进平静档;守卫若要求
  // server 模式/本机上下文,收麦交接永不发生,takeover_ready 永假,研究者只剩中止。
  assert.match(source, /if \(!input\.sessionPaused \|\| input\.sessionTerminal \|\| !input\.sessionId\) return;/);
  assert.doesNotMatch(source, /visibleMode !== "server" \|\| !context/);
  assert.match(source, /standaloneDrainedKey/);
});
