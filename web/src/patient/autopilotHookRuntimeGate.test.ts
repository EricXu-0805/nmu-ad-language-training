import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ApiError } from "../apiResponse.ts";
import type { AutopilotTerminalFailureLatch } from "./autopilotAckOutbox.ts";
import {
  resolvePatientAutopilotVisibleMode,
  type PatientAutopilotMode,
} from "./autopilotAdmission.ts";
import {
  classifyAutopilotDrainFailure,
  pendingAckPermanentlyFenced,
} from "./autopilotDrainRetryPolicy.ts";
import {
  canStartAutopilotRunner,
  isAutopilotRuntimeTerminal,
  shouldBootstrapAutopilotRunner,
  shouldReprobeAfterServerResume,
  shouldSchedulePassiveAutopilotPoll,
} from "./autopilotHookRuntimeGate.ts";
import {
  drainPendingUnlessReleased,
  planAutopilotProbeFailure,
} from "./autopilotProbePolicy.ts";
import {
  restoreAutopilotRuntimeAfterRefresh,
  type AutopilotRecoveryDependencies,
} from "./autopilotRecordingRecovery.ts";
import type { AutopilotAck, NextCommandProjection } from "./autopilotProtocol.ts";
import type { AutopilotRuntimePhase, AutopilotRuntimeState } from "./autopilotRuntime.ts";

test("isAutopilotRuntimeTerminal 只认 paused 与 scope_completed", () => {
  assert.equal(isAutopilotRuntimeTerminal("paused"), true);
  assert.equal(isAutopilotRuntimeTerminal("scope_completed"), true);
  for (const phase of [
    "waiting_command", "tts_ready", "tts_playing", "waiting_server_after_tts",
    "record_ready", "recording", "waiting_server_after_record",
  ] as const) {
    assert.equal(isAutopilotRuntimeTerminal(phase), false, phase);
  }
});

test("shouldBootstrapAutopilotRunner / shouldSchedulePassiveAutopilotPoll 在终态时一致地拒绝", () => {
  assert.equal(shouldBootstrapAutopilotRunner("paused"), false);
  assert.equal(shouldBootstrapAutopilotRunner("scope_completed"), false);
  assert.equal(shouldBootstrapAutopilotRunner("waiting_command"), true);
  assert.equal(shouldSchedulePassiveAutopilotPoll("paused"), false);
  assert.equal(shouldSchedulePassiveAutopilotPoll("record_ready"), true);
});

test("canStartAutopilotRunner：即使 command 是 null，paused 的 runtime 也不得起 controller", () => {
  const pausedWithoutCommand: AutopilotRuntimeState = {
    phase: "paused", command: null, last_device_event_seq: 3, last_ack: null,
    pause_reason: "technical_failure",
  };
  assert.equal(canStartAutopilotRunner(pausedWithoutCommand), false);
  const waiting: AutopilotRuntimeState = {
    phase: "waiting_command", command: null, last_device_event_seq: 3, last_ack: null, pause_reason: null,
  };
  assert.equal(canStartAutopilotRunner(waiting), true);
});

// ---------------- 同一次 Hook 生命周期：owner load → 第二阶段重取 → controller 闸 ----------------

function pendingTts(): NextCommandProjection {
  return {
    schema_version: 1,
    command_key: "cmd-gate-question-0001",
    command_seq: 1,
    kind: "tts",
    state: "pending",
    command_revision: 0,
    control_generation: 1,
    runner_generation: 1,
    item_ref: "itm-0001",
    turn_seq: 1,
    attempt_seq: 1,
    prompt_level: 0,
    payload: { speech_key: "wk2.01.question", speech_text: "问题", purpose: "question" },
  };
}

function latchFor(command: NextCommandProjection): AutopilotTerminalFailureLatch {
  return {
    commandKey: command.command_key,
    command,
    ack: {
      idempotency_key: "ack.tts_failed.5.gate",
      ack_type: "tts_failed",
      error_code: "audio_playback_failed",
      control_generation: command.control_generation,
      runner_generation: command.runner_generation,
      command_revision: command.command_revision,
      device_event_seq: 5,
    } as unknown as AutopilotAck,
  };
}

function noOutboxDeps(): AutopilotRecoveryDependencies {
  return {
    acquireLease: async () => {
      throw new Error("不应触发麦克风租约：这次 latch 场景不是录音命令");
    },
    recoverySnapshot: async () => ({ entries: [], invalidBlobKeyCount: 0, legacyOrphans: [] }),
    readBlob: async () => null,
    finish: async () => { throw new Error("不应触发音频收尾"); },
  };
}

test("同一次挂载：owner load 落 paused 之后，第二阶段无 drained 的重取仍然是 paused，且两个闸都拒绝继续", async () => {
  const command = pendingTts();
  const latch = latchFor(command);
  const delivery = { initialDeviceEventSeq: 5, terminalFailureLatch: latch, send: async () => { throw new Error("不应再次发送"); } };

  // 第一阶段：owner probe 的 drainPending 已经把这次失败记进 latch（模拟已经
  // 发生过一次 drainPending → deliver → 本地内存 latch 生效)，owner load 本身
  // 用 drained 恢复出 paused seed。
  const seed = await restoreAutopilotRuntimeAfterRefresh({
    sessionId: "S-GATE", next: async () => null, delivery, deps: noOutboxDeps(),
    drained: { command, ack: latch.ack },
  });
  assert.equal(seed.phase, "paused");
  assert.equal(shouldBootstrapAutopilotRunner(seed.phase), false);

  // 第二阶段：mediaAllowed=false 的被动轮询、或 mediaAllowed=true 的 bootstrap，
  // 都会不带 drained 再调一次同一个恢复函数。即使真的被调用，latch 仍然存在
  // （同一个 delivery 实例），reconcile 必须继续给出 paused，不是 waiting_command。
  const secondStage = await restoreAutopilotRuntimeAfterRefresh({
    sessionId: "S-GATE", next: async () => null, delivery, deps: noOutboxDeps(),
  });
  assert.equal(secondStage.phase, "paused");
  assert.equal(secondStage.pause_reason, "tts_failed");
  assert.equal(shouldSchedulePassiveAutopilotPoll(secondStage.phase), false);
  assert.equal(shouldBootstrapAutopilotRunner(secondStage.phase), false);
  assert.equal(canStartAutopilotRunner(secondStage), false);
});

// ---------------- 源码接线守卫：闸函数必须真的被 usePatientAutopilot 调用 ----------------

test("源码接线守卫：usePatientAutopilot 确实调用了 bootstrap/should-poll/should-start-controller 三个闸", () => {
  const hookPath = join(dirname(fileURLToPath(import.meta.url)), "usePatientAutopilot.ts");
  const source = readFileSync(hookPath, "utf8");
  assert.match(source, /shouldBootstrapAutopilotRunner\(/);
  assert.match(source, /shouldSchedulePassiveAutopilotPoll\(/);
  assert.match(source, /canStartAutopilotRunner\(/);
  // 闸必须挡在 controller 构造之前，不能只是名义上出现在文件里。
  const bootstrapGateIndex = source.indexOf("shouldBootstrapAutopilotRunner(");
  const controllerConstructIndex = source.indexOf("new PatientAutopilotController(");
  assert.ok(bootstrapGateIndex >= 0 && controllerConstructIndex > bootstrapGateIndex);
  const startGateIndex = source.indexOf("canStartAutopilotRunner(");
  assert.ok(startGateIndex >= 0 && controllerConstructIndex > startGateIndex);
  // 必须传完整 initialRuntime（restored.runtime），不能只传 initialCommand/
  // restored.current——否则一个 paused-with-null-command 的 seed 会被控制器
  // 自己的 restoreAutopilotRuntime(null) 重建成 waiting_command。
  assert.match(source, /initialRuntime:\s*restored\.runtime/);
  assert.doesNotMatch(source, /initialCommand:\s*restored\.current/);
});

// ---------------- D5①:服务端 resume 事实要能解开终态死角 ----------------

test("D5①:session.paused 真→假的权威下降沿,在 server-终态或任一 blocked 档时恰好放行一次重探", () => {
  // 病根:一次 owner load 落到 paused 后,本次挂载再无任何轮询——接管+resume
  // 之后患者端永远停在「我们先休息一下」。resume 下降沿是唯一的权威解锁信号。
  const base = {
    previousServerPaused: true,
    serverPaused: false,
    mode: "server" as const,
    runtimePhase: "paused" as const,
  };
  assert.equal(shouldReprobeAfterServerResume(base), true);
  assert.equal(shouldReprobeAfterServerResume({
    ...base, runtimePhase: "scope_completed",
  }), true);
  assert.equal(shouldReprobeAfterServerResume({
    ...base, mode: "blocked", runtimePhase: null,
  }), true);
  // 非下降沿不放行:一直暂停/一直活跃都不是 resume 事实。
  assert.equal(shouldReprobeAfterServerResume({ ...base, previousServerPaused: false }), false);
  assert.equal(shouldReprobeAfterServerResume({ ...base, serverPaused: true }), false);
  assert.equal(shouldReprobeAfterServerResume({
    ...base, mode: "blocked", runtimePhase: null, previousServerPaused: false,
  }), false);
  // 活跃 server runner(非终态)自有轮询,不额外重探。
  assert.equal(shouldReprobeAfterServerResume({ ...base, runtimePhase: "recording" }), false);
  assert.equal(shouldReprobeAfterServerResume({ ...base, runtimePhase: null }), false);
  // legacy 本来就跟 live 通道走;probing 已在探测,重启在途探测反而会先放 owner 锁。
  assert.equal(shouldReprobeAfterServerResume({ ...base, mode: "legacy" }), false);
  assert.equal(shouldReprobeAfterServerResume({ ...base, mode: "probing" }), false);
});

test("D5① 源码接线守卫:usePatientAutopilot 用 serverPaused 下降沿消费 shouldReprobeAfterServerResume", () => {
  const hookPath = join(dirname(fileURLToPath(import.meta.url)), "usePatientAutopilot.ts");
  const source = readFileSync(hookPath, "utf8");
  assert.match(source, /shouldReprobeAfterServerResume\(/);
  // 输入必须是权威 session.paused(serverPaused),不是含本地闩的 effectivePaused。
  assert.match(source, /serverPaused: input\.serverPaused/);
  assert.match(source, /setProbeEpoch\(\(value\) => value \+ 1\)/);
  const shellPath = join(dirname(fileURLToPath(import.meta.url)), "PatientShell.tsx");
  const shell = readFileSync(shellPath, "utf8");
  assert.match(shell, /serverPaused: session\?\.paused === true/);
});

// 2026-12-02 S2:12 次「继续」里 8 次老人端一次 /autopilot/next 都没发。每一次都停在
// blocked 告警档——#6 是收麦把别人的 409 判成告警,#19 起是换凭据后旧命令的
// drain device mismatch。研究者点「继续」本身就是处置,服务器只在已有收麦或终止
// 证明时才接受 resume;重探只是一次读,条件仍不成立就落回 blocked,fail-closed。
test("D5③:blocked 告警档也等这次 resume 醒来——平静、耗尽、告警三档一视同仁", () => {
  const edge = {
    previousServerPaused: true, serverPaused: false,
    mode: "blocked" as const, runtimePhase: null,
  };
  assert.equal(shouldReprobeAfterServerResume(edge), true);
  assert.equal(shouldReprobeAfterServerResume({ ...edge, previousServerPaused: false }), false);
  assert.equal(shouldReprobeAfterServerResume({ ...edge, serverPaused: true }), false);
});

test("D5① 边沿源码锚:先取 lastServerPaused 的上一值再记下这一值,依赖只有 serverPaused 与 visibleMode", () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "usePatientAutopilot.ts"), "utf8");
  const start = source.indexOf("const lastServerPaused = useRef(input.serverPaused);");
  const end = source.indexOf("}, [input.serverPaused, visibleMode]);", start);
  assert.ok(start > 0 && end > start, "resume 下降沿 effect 的依赖必须恰好是这两项");
  const effect = source.slice(start, end);
  const readAt = effect.indexOf("const previousServerPaused = lastServerPaused.current;");
  const writeAt = effect.indexOf("lastServerPaused.current = input.serverPaused;");
  const gateAt = effect.indexOf("shouldReprobeAfterServerResume({");
  // 电平触发(只看「此刻没暂停」)会在每次 visibleMode 变化时重探,探测失败落回
  // blocked 又是一次变化——那就是请求环。必须是「上一值真、这一值假」的边沿。
  assert.ok(readAt > 0 && writeAt > readAt && gateAt > writeAt, "先读上一值、再写这一值、再过闸");
  assert.match(effect,
    /shouldReprobeAfterServerResume\(\{\s*previousServerPaused,\s*serverPaused: input\.serverPaused,/);
  assert.doesNotMatch(effect, /blockedCalm|blockedRetryExhausted/);
  // lastServerPaused 只在这一处写:别处改它会凭空造出或吞掉下降沿。
  assert.equal(source.split("lastServerPaused.current =").length, 2);
});

// ---------------- D5④/D5⑤:按渲染顺序喂入真实序列 ----------------

interface RenderFrame {
  serverPaused: boolean;
  mode: PatientAutopilotMode;
  runtimePhase: AutopilotRuntimePhase | null;
}

function frame(
  serverPaused: boolean,
  mode: PatientAutopilotMode,
  runtimePhase: AutopilotRuntimePhase | null = null,
): RenderFrame {
  return { serverPaused, mode, runtimePhase };
}

/**
 * 复刻 hook 里 resume 下降沿 effect 的记账:lastServerPaused 只在 effect 里改,
 * 依赖 [input.serverPaused, visibleMode] 没变的渲染不跑 effect。闸是生产函数,
 * 接线由上面的「D5① 边沿源码锚」钉住。返回这一帧是否 bump 了 probeEpoch。
 */
function resumeEdgeEffect(mountServerPaused: boolean): (next: RenderFrame) => boolean {
  const lastServerPaused = { current: mountServerPaused };
  let deps: readonly [boolean, PatientAutopilotMode] | null = null;
  return (next) => {
    if (deps !== null && deps[0] === next.serverPaused && deps[1] === next.mode) return false;
    deps = [next.serverPaused, next.mode];
    const previousServerPaused = lastServerPaused.current;
    lastServerPaused.current = next.serverPaused;
    return shouldReprobeAfterServerResume({
      previousServerPaused,
      serverPaused: next.serverPaused,
      mode: next.mode,
      runtimePhase: next.runtimePhase,
    });
  };
}

function firedAt(frames: RenderFrame[], effect: (next: RenderFrame) => boolean): number[] {
  return frames.map(effect).flatMap((fired, index) => fired ? [index] : []);
}

test("D5④:按渲染顺序喂入 12-02 S2 序列,每次「继续」恰好重探一次,其余渲染一次都不触发", () => {
  // A 路(#5→#6):上传卡住、runner 先被拆,服务器按 record_failed 暂停,runtime 停在
  // 陈旧的 recording,被动 /next 409 runtime_inactive 写下 blocked。B 路(#8→#9):老人
  // 按暂停,runner 自己推到 paused。重探仍被拒就落回 blocked:没有下降沿,不再重探。
  assert.deepEqual(firedAt([
    frame(false, "probing"),
    frame(false, "server", "recording"),
    frame(true, "server", "recording"),
    frame(true, "blocked"),
    frame(false, "blocked"),
    frame(false, "probing"),
    frame(false, "server", "waiting_command"),
    frame(true, "server", "paused"),
    frame(false, "server", "paused"),
    frame(false, "probing"),
    frame(false, "blocked"),
    frame(false, "blocked"),
  ], resumeEdgeEffect(false)), [4, 8]);

  // C 路(#19 起):换凭据后整页重挂载,挂上时就在暂停里。收麦问到的是旧凭据发的
  // 暂停命令(drain device mismatch),探测 /next 拿到 runtime_inactive,都落 blocked。
  const mismatch = new ApiError(409, "收麦回执不属于该命令的当前发行设备", {
    code: "autopilot_drain_device_mismatch",
    message: "收麦回执不属于该命令的当前发行设备",
  }, "nested-detail");
  assert.equal(classifyAutopilotDrainFailure(mismatch), "issuer-revoked");
  assert.deepEqual(firedAt([
    frame(true, "probing"),
    frame(true, "blocked"),
    frame(false, "blocked"),
    frame(false, "probing"),
    frame(false, "server", "waiting_command"),
    frame(true, "server", "paused"),
    frame(true, "blocked"),
    frame(false, "blocked"),
  ], resumeEdgeEffect(true)), [2, 7]);
});

test("D5⑤:转为人工后研究者继续,下降沿重探一次,/next 409 not_active 走 stop-legacy 回人工平面", () => {
  const notActive = new ApiError(409, "当前场次没有运行中的 P0a", {
    code: "autopilot_not_active", message: "当前场次没有运行中的 P0a",
  }, "nested-detail");
  const probeKey = "S-TAKEOVER\u0000capability-epoch";
  // 暂停时老人端停在 server 终态或任一 blocked 档(平静、耗尽、告警,闸不再区分)。
  for (const paused of [frame(true, "server", "paused"), frame(true, "blocked")]) {
    const tablet = resumeEdgeEffect(true);
    // 研究者暂停 → 收麦 → 「转为人工操作」:服务器改 manual,老人端这几帧不变。
    assert.equal(tablet(paused), false);
    // 研究者在人工流程里点继续:权威 session.paused 真→假。
    assert.equal(tablet({ ...paused, serverPaused: false }), true, paused.mode);
    // 重探先回 probing,GET /next 得到 409 autopilot_not_active。
    assert.equal(tablet(frame(false, "probing")), false);
    assert.deepEqual(planAutopilotProbeFailure(notActive, 0),
      { action: "stop-legacy", disposition: "legacy-inactive" });
    // 探测 catch 写 mode=legacy 并钉住 resolvedProbeKey(见下一条源码锚)。
    const visible = resolvePatientAutopilotVisibleMode({
      hasSession: true, hasExactCapability: true,
      probeKey, resolvedProbeKey: probeKey, resolvedMode: "legacy",
    });
    assert.equal(visible, "legacy");
    // 人工平面跟 live 通道走:之后的暂停/继续不再重探,不会形成 409 风暴。
    assert.deepEqual(firedAt([
      frame(false, visible), frame(true, visible), frame(false, visible),
    ], tablet), []);
  }
});

test("D5⑤ 源码锚:探测 catch 的 stop-legacy 收口写 legacy、清原因、钉住 resolvedProbeKey", () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "usePatientAutopilot.ts"), "utf8");
  assert.match(source,
    /if \(failurePlan\.action === "stop-legacy"\) \{\s*probeRetryAttempt\.current = 0;\s*setMode\("legacy"\);\s*setReason\(null\);\s*setResolvedProbeKey\(probeKey\);/);
});

test("D5⑤ 撞号滞留回执:转人工后重探先撞 409 ack_conflict,/next 的 not_active 照样把老人端送回人工平面", async () => {
  // 12-02 C 路:换凭据后第一条 ACK 撞上旧凭据用过的序号,envelope 留在 outbox。
  // apply_device_ack 先判重放、后看模式,转人工之后它仍是 409 autopilot_ack_conflict,
  // 不是能丢的 command_not_current;探测先重放它,原来每次都在这里落回告警档。
  const conflict = new ApiError(409, "设备回执幂等事实或事件序号冲突", {
    code: "autopilot_ack_conflict", message: "设备回执幂等事实或事件序号冲突",
  }, "nested-detail");
  const notActive = new ApiError(409, "当前场次没有运行中的 P0a", {
    code: "autopilot_not_active", message: "当前场次没有运行中的 P0a",
  }, "nested-detail");
  assert.equal(pendingAckPermanentlyFenced(conflict), false);
  const probeKey = "S-STUCK-ACK\u0000capability-epoch";
  const tablet = resumeEdgeEffect(true);
  assert.equal(tablet(frame(true, "blocked")), false);
  // 转人工之后研究者点继续:下降沿重探一次。
  assert.equal(tablet(frame(false, "blocked")), true);
  assert.equal(tablet(frame(false, "probing")), false);
  const probeError = await drainPendingUnlessReleased(
    async () => { throw conflict; },
    async () => { throw notActive; },
  ).then(() => assert.fail("探测不应成功"), (error: unknown) => error);
  assert.deepEqual(planAutopilotProbeFailure(probeError, 0),
    { action: "stop-legacy", disposition: "legacy-inactive" });
  const visible = resolvePatientAutopilotVisibleMode({
    hasSession: true, hasExactCapability: true,
    probeKey, resolvedProbeKey: probeKey, resolvedMode: "legacy",
  });
  assert.equal(visible, "legacy");
  assert.deepEqual(firedAt([
    frame(false, visible), frame(true, visible), frame(false, visible),
  ], tablet), []);

  // 点的是「继续」而不是转人工:服务器仍在自动带练(/next 200),回执的拒绝原样
  // 落告警档。接着自动带练要靠 ACK 序号接续让新凭据不再撞号;已卡住的凭据要重新配对。
  const stillOwned = await drainPendingUnlessReleased(
    async () => { throw conflict; },
    async () => null,
  ).then(() => assert.fail("探测不应成功"), (error: unknown) => error);
  assert.equal(stillOwned, conflict);
  assert.deepEqual(planAutopilotProbeFailure(stillOwned, 0),
    { action: "stop-blocked", retryExhausted: false });
});
