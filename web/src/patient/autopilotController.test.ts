import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../apiResponse.ts";
import type { DeviceCapabilityRecord } from "../security/deviceCapability.ts";
import {
  AUTOPILOT_CONTROLLER_AUTHORITY_TEST_ONLY,
  AUTOPILOT_DEVICE_REQUEST_TIMEOUT_MS,
  AUTOPILOT_TRANSIENT_RETRY_BUDGET_MS,
  AUTOPILOT_TTS_START_DEADLINE_MS,
  AutopilotAckPersistenceError,
  PatientAutopilotController,
  deviceCapabilityAllowsAutopilot,
  type AutopilotAckDelivery,
  type AutopilotAckPersistenceIdentity,
  type AutopilotRecordingExecutor,
  type AutopilotSpeechExecutor,
  type AutopilotTransientRetryPorts,
  type AutopilotTransport,
} from "./autopilotController.ts";
import {
  DurableAutopilotAckDelivery,
  type AutopilotAckStore,
} from "./autopilotAckDelivery.ts";
import {
  nextAutopilotAckCheckpoint,
  type AutopilotAckCheckpoint,
  type AutopilotAckEnvelope,
} from "./autopilotAckOutbox.ts";
import {
  buildAutopilotAck,
  type AutopilotAck,
  type AutopilotMimeType,
  type NextCommandProjection,
} from "./autopilotProtocol.ts";
import { AutopilotMediaError } from "./autopilotMediaError.ts";
import {
  admitCaptureBeforeDeadline,
  answerWindowMs,
  armCaptureDeadline,
  assertCaptureDurationWithinCommandLimit,
} from "./autopilotCaptureWindow.ts";
import {
  AUTOPILOT_AWAITING_SERVER_TICK_MS,
  AUTOPILOT_IDLE_TICK_MS,
  autopilotNextTickDelayMs,
  canOpenAutopilotMicrophone,
  type AutopilotRuntimeState,
} from "./autopilotRuntime.ts";
import {
  canProbePatientAutopilot,
  canRunPatientAutopilotMedia,
  canSignalBedsideActivation,
  resolvePatientAutopilotVisibleMode,
} from "./autopilotAdmission.ts";

const CHECKSUM = "b".repeat(64);

test("media admission requires tap, explicit TTS, connection, and server ownership", () => {
  const ready = {
    serverOwned: true,
    hasDurableDelivery: true,
    activated: true,
    ttsOn: true,
    connectionReady: true,
    sessionPaused: false,
    sessionTerminal: false,
  };
  assert.equal(canRunPatientAutopilotMedia(ready), true);
  for (const key of [
    "serverOwned", "hasDurableDelivery", "activated", "ttsOn", "connectionReady",
  ] as const) {
    assert.equal(canRunPatientAutopilotMedia({ ...ready, [key]: false }), false);
  }
  assert.equal(canRunPatientAutopilotMedia({ ...ready, sessionPaused: true }), false);
  assert.equal(canRunPatientAutopilotMedia({ ...ready, sessionTerminal: true }), false);
});

test("bedside activation signal needs an explicit tap, tts on and a ready connection", () => {
  const ready = {
    sessionId: "S-1",
    sessionMode: "task" as const,
    sessionTerminal: false,
    activatedForSessionId: "S-1",
    ttsOn: true,
    connectionReady: true,
    alreadySignaledSessionId: null,
  };
  assert.equal(canSignalBedsideActivation(ready), true);
  // 未点击激活(null)与上一场遗留的激活("S-0")都发不出本场信号。
  assert.equal(canSignalBedsideActivation({ ...ready, activatedForSessionId: null }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, activatedForSessionId: "S-0" }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, ttsOn: false }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, connectionReady: false }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, sessionMode: "rapport" as const }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, sessionMode: null }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, sessionTerminal: true }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, sessionId: null }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, sessionId: "" }), false);
  // 同一场次同一激活生命周期只发一次;只有换到新场次(新的激活周期)才会再发。
  assert.equal(canSignalBedsideActivation({ ...ready, alreadySignaledSessionId: "S-1" }), false);
  assert.equal(canSignalBedsideActivation({ ...ready, alreadySignaledSessionId: "S-0" }), true);
});

test("a fresh unpaired tab never guesses that a non-rapport session is legacy", () => {
  const baseline = {
    hasSession: true,
    hasExactCapability: false,
    probeKey: "",
    resolvedProbeKey: "",
    resolvedMode: "legacy" as const,
  };
  assert.equal(resolvePatientAutopilotVisibleMode(baseline), "probing");
  assert.equal(resolvePatientAutopilotVisibleMode({
    ...baseline,
    hasExactCapability: true,
    probeKey: "S-ONE\u0000capability-a",
  }), "probing");
  assert.equal(resolvePatientAutopilotVisibleMode({
    ...baseline,
    hasExactCapability: true,
    probeKey: "S-ONE\u0000capability-a",
    resolvedProbeKey: "S-ONE\u0000capability-a",
  }), "legacy");
  assert.equal(resolvePatientAutopilotVisibleMode({
    ...baseline,
    hasSession: false,
  }), "legacy");
});

test("autopilot polling requires a paired non-terminal session", () => {
  assert.equal(canProbePatientAutopilot({
    hasSession: true, hasExactCapability: true, sessionTerminal: false,
  }), true);
  assert.equal(canProbePatientAutopilot({
    hasSession: true, hasExactCapability: false, sessionTerminal: false,
  }), false);
  assert.equal(canProbePatientAutopilot({
    hasSession: true, hasExactCapability: true, sessionTerminal: true,
  }), false);
  assert.equal(canProbePatientAutopilot({
    hasSession: false, hasExactCapability: true, sessionTerminal: false,
  }), false);
});

function questionCommand(state: "pending" | "started" = "pending"): NextCommandProjection {
  return {
    schema_version: 1,
    command_key: "cmd-question-controller-0001",
    command_seq: 1,
    kind: "tts",
    state,
    command_revision: state === "pending" ? 0 : 1,
    control_generation: 3,
    runner_generation: 7,
    item_ref: "itm-0001",
    turn_seq: 1,
    attempt_seq: 1,
    prompt_level: 0,
    payload: {
      speech_key: "wk2.01.question",
      speech_text: "请说出图片中的物品。",
      purpose: "question",
    },
  };
}

function recordCommand(state: "pending" | "started" = "pending"): NextCommandProjection {
  return {
    schema_version: 1,
    command_key: "cmd-record-controller-0002",
    command_seq: 2,
    kind: "record",
    state,
    command_revision: state === "pending" ? 0 : 1,
    control_generation: 3,
    runner_generation: 7,
    item_ref: "itm-0001",
    turn_seq: 1,
    attempt_seq: 1,
    prompt_level: 0,
    payload: {
      raw_audio_id: "raw-controller-issued-0001",
      turn_ref: "itm-0001#1",
      max_duration_seconds: 12,
      contains_direct_identifier: false,
      presentation_speech_key: "controller.question",
      presentation_speech_text: "请说出图片中的物品。",
      presentation_purpose: "question",
    },
  };
}

function transportQueue(
  responses: Array<unknown | null>,
  events: string[],
  acks: AutopilotAck[],
): AutopilotTransport {
  return {
    next: async () => {
      events.push("next");
      if (responses.length === 0) throw new Error("测试命令队列已空");
      return responses.shift() ?? null;
    },
    ack: async (_sessionId, _commandKey, ack) => {
      events.push(`ack:${ack.ack_type}:r${ack.command_revision}:s${ack.device_event_seq}`);
      acks.push(ack);
      return { accepted: true };
    },
  };
}

function fixedAckKey(
  _command: NextCommandProjection,
  ackType: AutopilotAck["ack_type"],
  eventSeq: number,
): string {
  return `test:${ackType}:${eventSeq}:00000001`;
}

test("only an exact unexpired active-session capability admits autopilot", () => {
  const now = Date.parse("2026-07-18T10:00:00Z");
  const capability: DeviceCapabilityRecord = {
    capability: "x".repeat(43),
    sessionId: "S-ONE",
    expiresAt: "2026-07-18T11:00:00Z",
  };
  assert.equal(deviceCapabilityAllowsAutopilot(capability, "S-ONE", now), true);
  assert.equal(deviceCapabilityAllowsAutopilot(capability, "S-TWO", now), false);
  assert.equal(deviceCapabilityAllowsAutopilot(
    { ...capability, expiresAt: "2026-07-18T09:59:59Z" }, "S-ONE", now,
  ), false);
  assert.equal(deviceCapabilityAllowsAutopilot(null, "S-ONE", now), false);
});

test("question playback ACKs real start then server revision then real end; it never opens the mic", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  let recordStarts = 0;
  const speech: AutopilotSpeechExecutor = {
    start: (command) => {
      events.push(`speech:${command.payload.speech_text}`);
      return {
        started: Promise.resolve({ media_duration_ms: 900 }),
        ended: Promise.resolve({ media_duration_ms: 900 }),
        closed: Promise.resolve(),
        cancel: () => { events.push("speech:cancel"); },
      };
    },
  };
  const recording: AutopilotRecordingExecutor = {
    start: () => {
      recordStarts += 1;
      throw new Error("本轮不应请求麦克风");
    },
  };
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: transportQueue(
      [questionCommand(), questionCommand("started"), recordCommand()], events, acks,
    ),
    speech,
    recording,
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  assert.deepEqual(events, [
    "next",
    "speech:请说出图片中的物品。",
    "ack:tts_started:r0:s1",
    "next",
    "ack:tts_ended:r1:s2",
    "next",
  ]);
  assert.equal(recordStarts, 0);
  assert.equal(state.phase, "record_ready");
  assert.equal(canOpenAutopilotMicrophone(state), true);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["tts_started", "tts_ended"]);
});

test("提问播完、tts_ended 已签名之后，收麦不再多等一个空闲节拍", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const speech: AutopilotSpeechExecutor = {
    start: () => ({
      started: Promise.resolve({ media_duration_ms: 900 }),
      // 真实 ended 仍然先于开麦：这个 promise 落地之前 runSpeech 不会返回。
      ended: Promise.resolve({ media_duration_ms: 900 }),
      closed: Promise.resolve(),
      cancel: () => { events.push("speech:cancel"); },
    }),
  };
  const recording: AutopilotRecordingExecutor = {
    start: (command) => {
      events.push("record:getUserMedia");
      return {
        started: Promise.resolve({ mime_type: "audio/webm", channels: 1 }),
        stopped: Promise.resolve({
          stop_reason: "max_duration",
          raw_audio_id: command.payload.raw_audio_id,
          receipt_server_seq: 44,
          checksum: CHECKSUM,
          byte_count: 4_096,
          duration_seconds: 14.02,
        }),
        closed: Promise.resolve(),
        cancel: () => { events.push("record:cancel"); },
      };
    },
  };
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: transportQueue(
      [
        questionCommand(), questionCommand("started"), recordCommand(),
        recordCommand(), recordCommand("started"), null,
      ],
      events,
      acks,
    ),
    speech,
    recording,
    idempotencyKey: fixedAckKey,
  });

  // 复刻 usePatientAutopilot 的 runner tick：每轮 pollOnce 之后按运行时状态
  // 决定下一轮的间隔。
  const scheduledDelays: number[] = [];
  const phases: string[] = [];
  for (let round = 0; round < 2; round += 1) {
    const runtime = await controller.pollOnce();
    if (runtime.phase === "paused" || runtime.phase === "scope_completed") break;
    phases.push(runtime.phase);
    scheduledDelays.push(autopilotNextTickDelayMs(runtime));
  }

  // 第一轮结束时服务器已经签发本轮录音命令 → 立即进入下一轮，0ms。
  // 第二轮 record_stopped 已交回服务器、等它 ASR/判分后签发下一条 → 等服务器的短节拍
  // (2026-09-20 起 300 ms;此前是 900 ms 的空闲节拍)。
  assert.deepEqual(phases, ["record_ready", "waiting_server_after_record"]);
  assert.deepEqual(scheduledDelays, [0, AUTOPILOT_AWAITING_SERVER_TICK_MS]);
  assert.equal(AUTOPILOT_IDLE_TICK_MS, 900);
  assert.equal(AUTOPILOT_AWAITING_SERVER_TICK_MS, 300);
  // 开麦仍然排在真实 ended 与持久化 tts_ended 之后，一步都没提前。
  assert.deepEqual(events, [
    "next",
    "ack:tts_started:r0:s1",
    "next",
    "ack:tts_ended:r1:s2",
    "next",
    "next",
    "record:getUserMedia",
    "ack:record_started:r0:s3",
    "next",
    "ack:record_stopped:r1:s4",
    "next",
  ]);
  assert.equal(events.indexOf("record:getUserMedia") > events.indexOf("ack:tts_ended:r1:s2"), true);
  assert.deepEqual(acks.map((ack) => ack.ack_type),
    ["tts_started", "tts_ended", "record_started", "record_stopped"]);
});

/**
 * 持久 delivery 替身：与生产 DurableAutopilotAckDelivery 一样，每条被服务器确认的
 * ACK 都把收据里的 command 锁成权威。tts_ended 的收据带回服务器**同一瞬间**签发
 * 的 pending 录音命令(status waiting_recording)；record_started 带回 started 投影。
 */
function receiptFollowupDelivery(events: string[], acks: AutopilotAck[], drift: {
  /** tts_ended 收据随身的投影；undefined = 正常的 pending 录音命令。 */
  endedFollowup?: NextCommandProjection | null;
  endedAckType?: AutopilotAck["ack_type"];
  endedIdempotencyKey?: string;
  endedCommandKey?: string;
} = {}) {
  let authority: ReceiptAuthority | null = null;
  return {
    initialDeviceEventSeq: 0,
    get lastReceiptAuthority() { return authority; },
    send: async (
      command: NextCommandProjection,
      seq: number,
      facts: Parameters<typeof buildAutopilotAck>[3],
    ) => {
      events.push(`delivery:${facts.ack_type}:r${command.command_revision}`);
      const ack = buildAutopilotAck(command, seq, `k:${facts.ack_type}:${seq}`, facts);
      acks.push(ack);
      if (facts.ack_type === "tts_ended") {
        authority = {
          commandKey: drift.endedCommandKey ?? command.command_key,
          ackType: drift.endedAckType ?? "tts_ended",
          ackIdempotencyKey: drift.endedIdempotencyKey ?? ack.idempotency_key,
          commandRevision: command.command_revision + 1,
          command: drift.endedFollowup === undefined ? recordCommand() : drift.endedFollowup,
        };
      } else if (facts.ack_type === "record_started") {
        authority = {
          commandKey: command.command_key,
          ackType: "record_started",
          ackIdempotencyKey: ack.idempotency_key,
          commandRevision: 1,
          command: recordCommand("started"),
        };
      } else {
        authority = {
          commandKey: command.command_key,
          ackType: facts.ack_type,
          ackIdempotencyKey: ack.idempotency_key,
          commandRevision: command.command_revision + 1,
          command: null,
        };
      }
      return ack;
    },
  };
}

function receiptFollowupRunner(events: string[], acks: AutopilotAck[], input: {
  /** /next 的应答队列；读空即抛，钉住「多读了一次」。 */
  nextQueue: Array<NextCommandProjection | null>;
  drift?: Parameters<typeof receiptFollowupDelivery>[2];
}) {
  return new PatientAutopilotController({
    sessionId: "S-RECEIPT",
    transport: {
      next: async () => {
        events.push("next");
        if (input.nextQueue.length === 0) throw new Error("多读了一次 /next");
        return input.nextQueue.shift() ?? null;
      },
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: {
      start: () => ({
        started: Promise.resolve({ media_duration_ms: 900 }),
        ended: Promise.resolve({ media_duration_ms: 900 }),
        closed: Promise.resolve(),
        cancel: () => { events.push("speech:cancel"); },
      }),
    },
    recording: {
      start: (command) => {
        events.push("record:getUserMedia");
        return {
          started: Promise.resolve({ mime_type: "audio/webm" as const }),
          stopped: Promise.resolve({
            stop_reason: "max_duration" as const,
            raw_audio_id: command.payload.raw_audio_id,
            receipt_server_seq: 44,
            checksum: CHECKSUM,
            byte_count: 4_096,
            duration_seconds: 11.5,
          }),
          closed: Promise.resolve(),
          cancel: () => { events.push("record:cancel"); },
        };
      },
    },
    ackDelivery: receiptFollowupDelivery(events, acks, input.drift),
    idempotencyKey: fixedAckKey,
  });
}

test("tts_ended 收据随身带回录音命令：当场采纳，下一拍不再读 /next 就开麦", async () => {
  // 2026-09-17 养老院实测：服务器 0.00 s 签发录音命令，平板中位 1.61 s 才 record_started，
  // 老人在提问声里就开口，那句话没录进去。收据里已经有这条命令，不该再去 /next 读两遍。
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const controller = receiptFollowupRunner(events, acks, {
    nextQueue: [questionCommand(), questionCommand("started"), null],
  });

  const afterQuestion = await controller.pollOnce();
  assert.equal(afterQuestion.phase, "record_ready");
  assert.equal(afterQuestion.command?.command_key, recordCommand().command_key);
  assert.equal(autopilotNextTickDelayMs(afterQuestion), 0);
  // tts_ended 持久化之后一次 /next 都没读：录音命令来自收据权威。
  assert.deepEqual(events, [
    "next",
    "delivery:tts_started:r0",
    "next",
    "delivery:tts_ended:r1",
  ]);

  const afterRecord = await controller.pollOnce();
  assert.equal(afterRecord.phase, "waiting_server_after_record");
  // 这一拍开头也不读 /next：开麦前的服务器闸是执行器里紧贴 onstart 的那次授权。
  assert.deepEqual(events.slice(4), [
    "record:getUserMedia",
    "delivery:record_started:r0",
    "delivery:record_stopped:r1",
  ]);
  assert.deepEqual(acks.map((ack) => ack.ack_type),
    ["tts_started", "tts_ended", "record_started", "record_stopped"]);

  // 跳过只对紧接着的那一拍生效：之后的节拍照旧先读 /next。
  await controller.pollOnce();
  assert.equal(events.at(-1), "next");
  assert.equal(events.filter((row) => row === "next").length, 3);
});

for (const negative of [
  { name: "收据没投影命令（exact 重放 / 非媒体等待态）", drift: { endedFollowup: null } },
  { name: "收据投影的是下一条 TTS 而不是录音", drift: { endedFollowup: questionCommand() } },
  { name: "收据投影的录音不是 pending", drift: { endedFollowup: recordCommand("started") } },
  {
    name: "收据投影的录音不是这条提问的后继（command_seq 跳号）",
    drift: { endedFollowup: { ...recordCommand(), command_seq: 3 } },
  },
  {
    name: "收据投影的录音换了 runner 代际",
    drift: { endedFollowup: { ...recordCommand(), runner_generation: 8 } },
  },
  { name: "收据 ACK 类型不是 tts_ended", drift: { endedAckType: "tts_started" as const } },
  { name: "收据 ACK 幂等键对不上", drift: { endedIdempotencyKey: "k:forged:2" } },
  { name: "收据命令键对不上", drift: { endedCommandKey: "cmd-question-controller-9999" } },
]) {
  test(`收据权威不足（${negative.name}）：不采纳、不判死，照旧读 /next`, async () => {
    const events: string[] = [];
    const acks: AutopilotAck[] = [];
    const controller = receiptFollowupRunner(events, acks, {
      nextQueue: [questionCommand(), questionCommand("started"), recordCommand(), recordCommand()],
      drift: negative.drift,
    });

    const afterQuestion = await controller.pollOnce();
    // 采纳失败一步都不改本地状态：/next 交回的 pending 录音命令照常进入 record_ready。
    assert.equal(afterQuestion.phase, "record_ready");
    assert.equal(afterQuestion.pause_reason, null);
    assert.deepEqual(events, [
      "next",
      "delivery:tts_started:r0",
      "next",
      "delivery:tts_ended:r1",
      "next",
    ]);

    const afterRecord = await controller.pollOnce();
    assert.equal(afterRecord.phase, "waiting_server_after_record");
    // 没有采纳就没有跳过：下一拍照旧先读 /next 再开麦。
    assert.deepEqual(events.slice(5, 7), ["next", "record:getUserMedia"]);
  });
}

test("the recorder is requested only after an exact record command and returns the server receipt tuple", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  let speechStarts = 0;
  let recordedRawId: string | null = null;
  const speech: AutopilotSpeechExecutor = {
    start: () => {
      speechStarts += 1;
      throw new Error("录音命令不应启动 TTS");
    },
  };
  const recording: AutopilotRecordingExecutor = {
    start: (command) => {
      recordedRawId = command.payload.raw_audio_id;
      events.push(`record:${recordedRawId}`);
      return {
        started: Promise.resolve({ mime_type: "audio/webm", channels: 1 }),
        stopped: Promise.resolve({
          stop_reason: "silence",
          raw_audio_id: command.payload.raw_audio_id,
          receipt_server_seq: 31,
          checksum: CHECKSUM,
          byte_count: 8_192,
          duration_seconds: 3.25,
        }),
        closed: Promise.resolve(),
        cancel: () => { events.push("record:cancel"); },
      };
    },
  };
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: transportQueue(
      [recordCommand(), recordCommand("started"), null], events, acks,
    ),
    speech,
    recording,
    initialDeviceEventSeq: 2,
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  assert.equal(speechStarts, 0);
  assert.equal(recordedRawId, "raw-controller-issued-0001");
  assert.deepEqual(events, [
    "next",
    "record:raw-controller-issued-0001",
    "ack:record_started:r0:s3",
    "next",
    "ack:record_stopped:r1:s4",
    "next",
  ]);
  assert.equal(state.phase, "waiting_server_after_record");
  const stopped = acks[1];
  assert.equal(stopped?.ack_type, "record_stopped");
  if (stopped?.ack_type === "record_stopped") {
    assert.equal(stopped.receipt_server_seq, 31);
    assert.equal(stopped.raw_audio_id, "raw-controller-issued-0001");
    assert.equal(stopped.checksum, CHECKSUM);
  }
});

/**
 * 真控制器 + 真 admitCaptureBeforeDeadline + 假麦克风/假时钟。
 * 用来证明"后置授权卡过截止时刻"这条路径的编排结果，不是算术。
 */
function deadlineRaceHarness(
  authorization: Promise<"authorized">,
  options: { durationSeconds?: number } = {},
) {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const uploaded: string[] = [];
  const pendingTimers = new Map<number, () => void>();
  let nextHandle = 1;
  let nowMs = 5_000;
  let commandLimitSeconds = 0;
  const recordingStartedAt = nowMs - 20;   // 真实录音起点到武装之间过了 20ms

  const recording: AutopilotRecordingExecutor = {
    start: (command) => {
      events.push("record:getUserMedia");
      commandLimitSeconds = command.payload.max_duration_seconds;
      let resolveStarted!: (value: { mime_type: "audio/webm" }) => void;
      let rejectStarted!: (error: unknown) => void;
      let resolveStopped!: (value: never) => void;
      let rejectStopped!: (error: unknown) => void;
      let resolveClosed!: () => void;
      const started = new Promise<{ mime_type: "audio/webm" }>((resolve, reject) => {
        resolveStarted = resolve;
        rejectStarted = reject;
      });
      const stopped = new Promise<never>((resolve, reject) => {
        resolveStopped = resolve as (value: never) => void;
        rejectStopped = reject;
      });
      const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
      void (async () => {
        try {
          const deadline = armCaptureDeadline({
            deadlineAt: recordingStartedAt
              + answerWindowMs(command.payload.max_duration_seconds),
            now: () => nowMs,
            setTimer: (callback) => {
              const handle = nextHandle;
              nextHandle += 1;
              pendingTimers.set(handle, callback);
              return handle;
            },
            clearTimer: (handle) => { pendingTimers.delete(handle); },
            failClosed: () => { events.push("record:mic-physically-stopped"); },
          });
          try {
            await admitCaptureBeforeDeadline(authorization, deadline);
          } finally {
            deadline.clear();
          }
          resolveStarted({ mime_type: "audio/webm" });
          // 生产顺序：Recorder.stop 读数 → 上限闸 → 才 stage/上传。
          const durationSeconds = options.durationSeconds ?? 10.98;
          assertCaptureDurationWithinCommandLimit(
            durationSeconds, command.payload.max_duration_seconds);
          uploaded.push(command.payload.raw_audio_id);
          resolveStopped({
            stop_reason: "max_duration",
            raw_audio_id: command.payload.raw_audio_id,
            receipt_server_seq: 77,
            checksum: CHECKSUM,
            byte_count: 2_048,
            duration_seconds: durationSeconds,
          } as never);
        } catch (error) {
          rejectStarted(error);
          rejectStopped(error);
        } finally {
          resolveClosed();
        }
      })();
      return {
        started,
        stopped: stopped as unknown as AutopilotRecordingCaptureStopped,
        closed,
        cancel: () => { events.push("record:cancel"); },
      };
    },
  };

  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: transportQueue([recordCommand(), recordCommand("started"), null], events, acks),
    speech: { start: () => { throw new Error("录音命令不应启动 TTS"); } },
    recording,
    initialDeviceEventSeq: 2,
    idempotencyKey: fixedAckKey,
  });

  return {
    events,
    acks,
    uploaded,
    controller,
    get pendingTimerCount() { return pendingTimers.size; },
    fireTimers() {
      // 定时器烧掉的同时把单调时钟推到截止时刻，与生产一致。
      nowMs = recordingStartedAt + answerWindowMs(commandLimitSeconds);
      for (const [handle, callback] of [...pendingTimers]) {
        pendingTimers.delete(handle);
        callback();
      }
    },
  };
}

type AutopilotRecordingCaptureStopped = AutopilotRecordingExecutor extends never ? never
  : ReturnType<AutopilotRecordingExecutor["start"]>["stopped"];

test("后置授权卡过截止时刻：按截止时刻关麦，不上传、不产生成功 record ACK", async () => {
  const harness = deadlineRaceHarness(new Promise<"authorized">(() => {}));

  const polled = harness.controller.pollOnce();
  for (let turn = 0; turn < 50 && harness.pendingTimerCount === 0; turn += 1) {
    await Promise.resolve();
  }
  assert.equal(harness.pendingTimerCount, 1);
  harness.fireTimers();
  const state = await polled;

  // 麦克风被物理关掉，而且是在任何持久化之前。
  assert.ok(harness.events.includes("record:mic-physically-stopped"));
  assert.deepEqual(harness.uploaded, []);
  // 只有一个 record_failed，没有 record_started / record_stopped。
  assert.deepEqual(harness.acks.map((ack) => ack.ack_type), ["record_failed"]);
  const failed = harness.acks[0];
  assert.equal(failed?.ack_type, "record_failed");
  if (failed?.ack_type === "record_failed") {
    assert.equal(failed.error_code, "device_command_timeout");
  }
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "record_failed");
});

test("后置授权按时返回：照常进入可持久 capture 并回执真实时长", async () => {
  const harness = deadlineRaceHarness(Promise.resolve("authorized"));

  const state = await harness.controller.pollOnce();

  assert.equal(harness.pendingTimerCount, 0);            // 准入定时器已撤
  assert.ok(!harness.events.includes("record:mic-physically-stopped"));
  assert.deepEqual(harness.uploaded, ["raw-controller-issued-0001"]);
  assert.deepEqual(harness.acks.map((ack) => ack.ack_type),
    ["record_started", "record_stopped"]);
  const stopped = harness.acks[1];
  if (stopped?.ack_type === "record_stopped") {
    // 真实时长照实上报，落在这条命令的服务器上限（12 秒）之内。
    assert.equal(stopped.duration_seconds, 10.98);
    assert.ok(stopped.duration_seconds <= 12);
    assert.equal(stopped.stop_reason, "max_duration");
  }
  assert.equal(state.phase, "waiting_server_after_record");
});

test("真实时长顶穿服务器上限时不进持久化，照实变成 record_failed", async () => {
  // recordCommand 的上限是 12 秒；停麦读到 12.6 秒。
  const harness = deadlineRaceHarness(Promise.resolve("authorized"),
    { durationSeconds: 12.6 });

  const state = await harness.controller.pollOnce();

  assert.deepEqual(harness.uploaded, []);                // 一个字节都没 stage/上传
  assert.deepEqual(harness.acks.map((ack) => ack.ack_type),
    ["record_started", "record_failed"]);
  const failed = harness.acks[1];
  if (failed?.ack_type === "record_failed") {
    assert.equal(failed.error_code, "recording_runtime_failed");
    // record_failed 必须回执 started 那一版本，否则服务器认不出这条命令。
    assert.equal(failed.command_revision, 1);
  }
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "record_failed");
});

test("autopilot emits no media start or ACK before the exact current image gate resolves", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  let releaseImage!: () => void;
  const imageReady = new Promise<void>((resolve) => { releaseImage = resolve; });
  let speechStarts = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: transportQueue(
      [questionCommand(), questionCommand("started"), null],
      events,
      acks,
    ),
    speech: {
      start: () => {
        speechStarts += 1;
        return {
          started: Promise.resolve({}),
          ended: Promise.resolve({}),
          closed: Promise.resolve(),
          cancel: () => {},
        };
      },
    },
    recording: { start: () => { throw new Error("不应开麦"); } },
    waitForPresentation: async (command, signal) => {
      assert.equal(command.command_key, "cmd-question-controller-0001");
      assert.equal(signal.aborted, false);
      await imageReady;
    },
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(speechStarts, 0);
  assert.equal(acks.length, 0);
  assert.deepEqual(events, ["next"]);

  releaseImage();
  await polling;
  assert.equal(speechStarts, 1);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["tts_started", "tts_ended"]);
});

test("image decode gate failure pauses autopilot without opening the microphone or ACKing", async () => {
  let recordStarts = 0;
  let ackCount = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { ackCount += 1; return {}; },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: {
      start: () => {
        recordStarts += 1;
        throw new Error("图片失败后不应开麦");
      },
    },
    waitForPresentation: async () => { throw new Error("图片解码失败"); },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();
  assert.equal(recordStarts, 0);
  assert.equal(ackCount, 0);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

test("null or an in-flight refresh command never starts either media executor", async () => {
  for (const response of [null, questionCommand("started"), recordCommand("started")]) {
    let speechStarts = 0;
    let recordStarts = 0;
    const controller = new PatientAutopilotController({
      sessionId: "S-ONE",
      transport: { next: async () => response, ack: async () => ({}) },
      speech: {
        start: () => {
          speechStarts += 1;
          throw new Error("不应启动语音");
        },
      },
      recording: {
        start: () => {
          recordStarts += 1;
          throw new Error("不应请求麦克风");
        },
      },
      idempotencyKey: fixedAckKey,
    });
    const state = await controller.pollOnce();
    assert.equal(speechStarts, 0);
    assert.equal(recordStarts, 0);
    assert.equal(state.phase, response === null ? "waiting_command" : "paused");
  }
});

test("concurrent polls share one media owner", async () => {
  let nextCalls = 0;
  let resolveNext: ((value: unknown | null) => void) | null = null;
  const nextPromise = new Promise<unknown | null>((resolve) => { resolveNext = resolve; });
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: {
      next: async () => { nextCalls += 1; return nextPromise; },
      ack: async () => ({}),
    },
    speech: { start: () => { throw new Error("不应启动"); } },
    recording: { start: () => { throw new Error("不应启动"); } },
    idempotencyKey: fixedAckKey,
  });
  const first = controller.pollOnce();
  const second = controller.pollOnce();
  assert.equal(first, second);
  assert.equal(nextCalls, 1);
  resolveNext?.(null);
  await first;
});

test("a real playback failure is ACKed and remains distinguishable from a transport failure", async () => {
  const acks: AutopilotAck[] = [];
  let cancels = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: {
      next: async () => questionCommand(),
      ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return {}; },
    },
    speech: {
      start: () => ({
        started: Promise.reject(new Error("本机无法播放")),
        ended: Promise.resolve({}),
        closed: Promise.resolve(),
        cancel: () => { cancels += 1; },
      }),
    },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "tts_failed");
  assert.equal(acks.length, 1);
  assert.equal(acks[0]?.ack_type, "tts_failed");
  // 无 stage 的裸 Error 失败绝不注入 failure_stage 键（存量语义保持）。
  assert.equal(Object.hasOwn(acks[0] ?? {}, "failure_stage"), false);
  assert.equal(cancels, 1);
});

test("带 stage 的播放拒绝照实回执 failure_stage=play_rejected", async () => {
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: {
      next: async () => questionCommand(),
      ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return {}; },
    },
    speech: {
      start: () => ({
        started: Promise.reject(new AutopilotMediaError(
          "audio_playback_failed", "浏览器拒绝开始播放合成语音",
          { failureStage: "play_rejected" })),
        ended: Promise.resolve({}),
        closed: Promise.resolve(),
        cancel: () => {},
      }),
    },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });
  const state = await controller.pollOnce();
  assert.equal(state.pause_reason, "tts_failed");
  const failed = acks[0];
  assert.equal(failed?.ack_type, "tts_failed");
  if (failed?.ack_type === "tts_failed") {
    assert.equal(failed.error_code, "audio_playback_failed");
    assert.equal(failed.failure_stage, "play_rejected");
  }
});

test("speech.start 同步抛带 stage 错误时回执 failure_stage=fetch_failed", async () => {
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: {
      next: async () => questionCommand(),
      ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return {}; },
    },
    speech: {
      start: () => {
        throw new AutopilotMediaError(
          "audio_playback_failed", "TTS 合成请求失败",
          { failureStage: "fetch_failed" });
      },
    },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });
  const state = await controller.pollOnce();
  assert.equal(state.pause_reason, "tts_failed");
  const failed = acks[0];
  assert.equal(failed?.ack_type, "tts_failed");
  if (failed?.ack_type === "tts_failed") {
    assert.equal(failed.error_code, "audio_playback_failed");
    assert.equal(failed.failure_stage, "fetch_failed");
  }
});

test("TTS 启动超时回执 device_command_timeout + failure_stage=media_timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: {
      next: async () => questionCommand(),
      ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return {}; },
    },
    speech: {
      start: () => ({
        started: new Promise(() => {}),
        ended: new Promise(() => {}),
        closed: Promise.resolve(),
        cancel: () => {},
      }),
    },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });
  const polled = controller.pollOnce();
  // 先让 pollOnce 走到 observeMedia 挂上起播期限定时器，再推进假时钟。
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  t.mock.timers.tick(AUTOPILOT_TTS_START_DEADLINE_MS - 1);
  await Promise.resolve();
  assert.equal(acks.length, 0);   // 期限之前一条 tts_failed 都不发
  t.mock.timers.tick(1);
  const state = await polled;
  assert.equal(state.pause_reason, "tts_failed");
  const failed = acks[0];
  assert.equal(failed?.ack_type, "tts_failed");
  if (failed?.ack_type === "tts_failed") {
    assert.equal(failed.error_code, "device_command_timeout");
    assert.equal(failed.failure_stage, "media_timeout");
  }
});

test("stopAndWait never treats a cancelled pending microphone as physically closed", async () => {
  let rejectStarted!: (error: unknown) => void;
  const started = new Promise<{ mime_type: "audio/webm" }>((_resolve, reject) => {
    rejectStarted = reject;
  });
  let rejectStopped!: (error: unknown) => void;
  const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  let captureCreated!: () => void;
  const created = new Promise<void>((resolve) => { captureCreated = resolve; });
  let cancels = 0;
  let ackCount = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-ONE",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { ackCount += 1; return {}; },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: {
      start: () => {
        captureCreated();
        return {
          started,
          stopped,
          closed,
          cancel: () => {
            cancels += 1;
            const error = new DOMException("权限请求已取消", "AbortError");
            rejectStarted(error);
            rejectStopped(error);
          },
        };
      },
    },
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await created;
  let shutdownSettled = false;
  const shutdown = controller.stopAndWait().then(() => { shutdownSettled = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(shutdownSettled, false);
  assert.equal(ackCount, 0);
  assert.ok(cancels >= 1);

  resolveClosed();
  await shutdown;
  await polling;
  assert.equal(shutdownSettled, true);
  assert.equal(ackCount, 0);
});

// ---------------- initialRuntime seed ----------------

function inertControllerDeps() {
  return {
    transport: { next: async () => null, ack: async () => ({}) } as AutopilotTransport,
    speech: { start: () => { throw new Error("不应播放"); } } as AutopilotSpeechExecutor,
    recording: { start: () => { throw new Error("不应开麦"); } } as AutopilotRecordingExecutor,
  };
}

test("initialRuntime：完整 paused runtime 原样保留，不被 restoreAutopilotRuntime 从 command 重建", () => {
  const command = questionCommand("pending");
  const pausedRuntime: AutopilotRuntimeState = {
    phase: "paused",
    command,
    last_device_event_seq: 5,
    last_ack: null,
    pause_reason: "tts_failed",
  };
  const controller = new PatientAutopilotController({
    sessionId: "S-INIT-RUNTIME",
    ...inertControllerDeps(),
    initialDeviceEventSeq: 5,
    initialRuntime: pausedRuntime,
  });
  // 只传 initialCommand 会让构造器自己用 restoreAutopilotRuntime(command) 重建，
  // 那样 pending 命令会变成 tts_ready，而不是这里要的 paused。
  assert.equal(controller.state.phase, "paused");
  assert.equal(controller.state.pause_reason, "tts_failed");
  assert.deepEqual(controller.state, pausedRuntime);
});

test("initialRuntime 与 initialCommand 同时提供时拒绝构造", () => {
  const runtime: AutopilotRuntimeState = {
    phase: "waiting_command", command: null, last_device_event_seq: 0, last_ack: null, pause_reason: null,
  };
  assert.throws(() => new PatientAutopilotController({
    sessionId: "S-INIT-RUNTIME",
    ...inertControllerDeps(),
    initialRuntime: runtime,
    initialCommand: null,
  }), /不得同时提供/);
});

test("initialRuntime.last_device_event_seq 与控制器序号起点不一致时拒绝构造", () => {
  const runtime: AutopilotRuntimeState = {
    phase: "waiting_command", command: null, last_device_event_seq: 3, last_ack: null, pause_reason: null,
  };
  assert.throws(() => new PatientAutopilotController({
    sessionId: "S-INIT-RUNTIME",
    ...inertControllerDeps(),
    initialDeviceEventSeq: 5,
    initialRuntime: runtime,
  }), /序号起点不一致/);
});

test("initialRuntime 与 ackDelivery.initialDeviceEventSeq 不一致时同样拒绝构造", () => {
  const runtime: AutopilotRuntimeState = {
    phase: "waiting_command", command: null, last_device_event_seq: 3, last_ack: null, pause_reason: null,
  };
  assert.throws(() => new PatientAutopilotController({
    sessionId: "S-INIT-RUNTIME",
    ...inertControllerDeps(),
    ackDelivery: { initialDeviceEventSeq: 5, send: async () => { throw new Error("不应发送"); } },
    initialRuntime: runtime,
  }), /序号起点不一致/);
});

test("旧 API：只传 initialCommand 时行为不变（向后兼容）", () => {
  const controller = new PatientAutopilotController({
    sessionId: "S-INIT-RUNTIME",
    ...inertControllerDeps(),
    initialCommand: questionCommand("pending"),
  });
  assert.equal(controller.state.phase, "tts_ready");
  assert.equal(controller.state.pause_reason, null);
});

test("stopRecordingNow：服务器还没进 recording，点击照样命中当前 capture", () => {
  const requestStopCalls: Array<"user_done" | undefined> = [];
  const capture = {
    started: Promise.resolve({ mime_type: "audio/webm" as const }),
    stopped: new Promise<never>(() => {}),
    closed: new Promise<void>(() => {}),
    locallyStarted: true,
    requestStop: (reason?: "user_done") => { requestStopCalls.push(reason); },
    cancel: () => { throw new Error("stopRecordingNow 不应触发 cancel"); },
  };
  // 关键：runtime 停在 waiting_recording——record_started 的 ACK 还在路上。
  // 旧实现在这里直接 return，老人点了按钮什么都不会发生。
  const pendingAckRuntime: AutopilotRuntimeState = {
    phase: "waiting_recording",
    command: recordCommand("started"),
    last_device_event_seq: 3,
    last_ack: null,
    pause_reason: null,
  };
  const controller = new PatientAutopilotController({
    sessionId: "S-STOP-NOW",
    ...inertControllerDeps(),
    initialDeviceEventSeq: 3,
    initialRuntime: pendingAckRuntime,
  });
  // 直接注入 activeRecording：这是控制器在 capture.started 落地之后才会设置的
  // 私有字段，也就是"本地已真实开录"这个事实本身。这里只钉住 stopRecordingNow
  // 的判定边界，不重放 getUserMedia → audioSaved → record_stopped 整条链
  // （该链在 BrowserAutopilotCapture，未被这份测试覆盖，见下方 gap 说明）。
  (controller as unknown as { activeRecording: unknown }).activeRecording = capture;

  controller.stopRecordingNow();
  assert.deepEqual(requestStopCalls, ["user_done"]);
  assert.equal(controller.state.phase, "waiting_recording");

  // 重复点击/重复 render：controller 这一层逐次原样转发，不去重——
  // “最终只生效一次”的幂等保证在 BrowserAutopilotCapture 的 stopLatch 里
  // （先到者赢，之后同一实例上谁再 signalStop 都是纯 no-op），不是这个方法的
  // 契约，也未被这份测试直接验证（见下方 gap）。
  controller.stopRecordingNow();
  assert.deepEqual(requestStopCalls, ["user_done", "user_done"]);
});

test("stopRecordingNow：本地尚未真实开录时点击无效，不向 capture 转发", () => {
  const requestStopCalls: string[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-STOP-NOW-EARLY",
    ...inertControllerDeps(),
  });
  (controller as unknown as { activeRecording: unknown }).activeRecording = {
    started: new Promise(() => {}),
    stopped: new Promise(() => {}),
    closed: new Promise(() => {}),
    locallyStarted: false,
    requestStop: () => { requestStopCalls.push("user_done"); },
    cancel: () => {},
  };
  controller.stopRecordingNow();
  assert.deepEqual(requestStopCalls, []);
});

test("stopRecordingNow：没有活动 capture 时静默无效，不抛异常", () => {
  const controller = new PatientAutopilotController({
    sessionId: "S-STOP-NOW-IDLE",
    ...inertControllerDeps(),
  });
  assert.equal(controller.state.phase, "waiting_command");
  controller.stopRecordingNow();
  assert.equal(controller.state.phase, "waiting_command");
});

// ---------------- 生命周期中断 ----------------

test("生命周期中断走 interrupt，绝不走 cancel；真实开录后由失败分支发 record_failed", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  let interruptCalls = 0;
  let rejectStopped!: (error: unknown) => void;
  let resolveClosed!: () => void;
  const capture = {
    started: Promise.resolve({ mime_type: "audio/webm" as const }),
    stopped: new Promise<never>((_resolve, reject) => { rejectStopped = reject; }),
    closed: new Promise<void>((resolve) => { resolveClosed = resolve; }),
    locallyStarted: true,
    requestStop: () => { events.push("record:requestStop"); },
    interrupt: () => {
      interruptCalls += 1;
      // 生产实现在这一步已经同步物理关麦并丢弃了半段音频。
      events.push("record:mic-physically-stopped");
      rejectStopped(new AutopilotMediaError(
        "device_runtime_failed", "页面已离开前台，本次录音已被丢弃"));
      resolveClosed();
      return "after_start" as const;
    },
    cancel: () => { events.push("record:cancel"); },
  };
  const controller = new PatientAutopilotController({
    sessionId: "S-LIFECYCLE",
    transport: transportQueue(
      [recordCommand(), recordCommand("started"), null], events, acks),
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => capture },
    initialDeviceEventSeq: 2,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  // 等 record_started 的 ACK 发出去、controller 记下 activeRecording。
  for (let turn = 0; turn < 50 && acks.length === 0; turn += 1) await Promise.resolve();
  const shutdown = controller.interruptRecordingForLifecycleAndWait();
  await polling;
  await shutdown;

  assert.equal(interruptCalls, 1);
  assert.equal(events.includes("record:cancel"), false);   // 绝不复用成功链
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  const failed = acks[1];
  if (failed?.ack_type === "record_failed") {
    assert.equal(failed.error_code, "device_runtime_failed");
  }
});

test("重复的生命周期事件复用同一条 shutdown，不并起第二条", async () => {
  let interruptCalls = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-LIFECYCLE-REPEAT",
    ...inertControllerDeps(),
  });
  (controller as unknown as { activeRecording: unknown }).activeRecording = {
    started: Promise.resolve({ mime_type: "audio/webm" as const }),
    stopped: Promise.reject(new Error("已丢弃")).catch(() => undefined),
    closed: Promise.resolve(),
    locallyStarted: true,
    interrupt: () => { interruptCalls += 1; return "after_start" as const; },
    cancel: () => { throw new Error("生命周期不得走 cancel"); },
  };

  const first = controller.interruptRecordingForLifecycleAndWait();
  const second = controller.interruptRecordingForLifecycleAndWait();
  assert.equal(first, second);
  await first;
  assert.equal(interruptCalls, 1);
});

// ---------------- 持久回执权威 / 无刷新 / 生命周期矩阵 ----------------

/**
 * 权威必须由**实际返回的那条 ACK**动态绑定。
 *
 * 三件事必须分清、绝不能拿同一个硬编码对象同时假装：服务器返回的 ACK 身份
 * （幂等键 / MIME）、回执权威（命令键 / 类型 / revision / 投影），以及本机观察到的
 * 开录 MIME。`drift` 只用来在负例里精确破坏其中一项。
 */
interface AuthorityDrift {
  ackType?: AutopilotAck["ack_type"];
  ackIdempotencyKey?: string;
  commandKey?: string;
  commandRevision?: number;
  omitRevision?: boolean;
  projected?: NextCommandProjection | null;
  /** 服务器返回的 record_started ACK 自称的编码，用来做 MIME 失配负例。 */
  returnedMimeType?: string;
  /** 服务器完全没有留下回执权威。 */
  suppressAuthority?: boolean;
}

type ReceiptAuthority = NonNullable<
  NonNullable<
    ConstructorParameters<typeof PatientAutopilotController>[0]["ackDelivery"]
  >["lastReceiptAuthority"]
>;

function durableAuthorityDelivery(
  events: string[],
  acks: AutopilotAck[],
  drift: AuthorityDrift = {},
) {
  let authority: ReceiptAuthority | null = null;
  return {
    get authority() { return authority; },
    delivery: {
      initialDeviceEventSeq: 2,
      get lastReceiptAuthority() { return authority; },
      send: async (
        command: NextCommandProjection,
        seq: number,
        facts: Parameters<typeof buildAutopilotAck>[3],
      ) => {
        events.push(`delivery:${facts.ack_type}:r${command.command_revision}`);
        const returned = facts.ack_type === "record_started" && drift.returnedMimeType
          ? { ...facts, mime_type: drift.returnedMimeType } as unknown as typeof facts
          : facts;
        const ack = buildAutopilotAck(
          command, seq, `k:${facts.ack_type}:${seq}`, returned);
        acks.push(ack);
        if (facts.ack_type === "record_started" && !drift.suppressAuthority) {
          // 服务器随这条 ACK 一起返回的权威：投影 revision 与收据 revision 是
          // 同一个数，幂等键就是刚刚真的发出去的那条 ACK 的键。
          const projected = drift.projected !== undefined
            ? drift.projected : recordCommand("started");
          authority = {
            commandKey: drift.commandKey ?? command.command_key,
            ackType: drift.ackType ?? "record_started",
            ackIdempotencyKey: drift.ackIdempotencyKey ?? ack.idempotency_key,
            commandRevision: drift.omitRevision
              ? undefined
              : drift.commandRevision ?? projected?.command_revision,
            command: projected,
          };
        }
        return ack;
      },
    },
  };
}

/** 一条已经真实开录、随后成功持久化的 capture 替身。 */
function settledCapture(events: string[], options: {
  stopped?: Promise<never>;
  closed?: Promise<void>;
} = {}) {
  return {
    started: Promise.resolve({ mime_type: "audio/webm" as const }),
    stopped: options.stopped ?? Promise.resolve({
      stop_reason: "user_done" as const,
      raw_audio_id: "raw-controller-issued-0001",
      receipt_server_seq: 12,
      checksum: CHECKSUM,
      byte_count: 1_024,
      duration_seconds: 2.5,
    }),
    closed: options.closed ?? Promise.resolve(),
    locallyStarted: true,
    cancel: () => { events.push("record:cancel"); },
  };
}

test("record_started 已确认但 /next 未回来时，失败 ACK 用服务器权威 command", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  let refreshCalls = 0;
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-AUTHORITY",
    transport: {
      next: async () => {
        refreshCalls += 1;
        if (refreshCalls === 1) return recordCommand();
        // 任何"本该发生"的刷新在这里都会炸。持久 delivery 路径根本不该调它。
        throw new Error("刷新失败");
      },
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => settledCapture(events) },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  // /next 只在开头取一次待办命令；started 确认之后与终态之后都不再刷新。
  assert.equal(refreshCalls, 1);
  // record_stopped 绑在服务器自己签发的 started revision 上，客户端一次都没有
  // 自行递增/拼装 revision。
  assert.deepEqual(events.filter((row) => row.startsWith("delivery:")), [
    "delivery:record_started:r0",
    "delivery:record_stopped:r1",
  ]);
  // 权威是动态绑上去的：幂等键就是那条实际返回的 record_started ACK 的键。
  assert.equal(authority.authority?.ackIdempotencyKey, acks[0]?.idempotency_key);
  assert.equal(authority.authority?.commandRevision, 1);
  assert.equal(events.includes("record:cancel"), false);
  assert.equal(state.phase, "waiting_server_after_record");
  assert.equal(state.last_device_event_seq, 4);
});

// §7-9 九条权威负例：任何一项证明不成立都只能安全暂停，零第二/终态 ACK。
for (const negative of [
  { name: "authority 整体为 null", drift: { suppressAuthority: true } as AuthorityDrift },
  { name: "exact 重放未投影命令", drift: { projected: null } },
  { name: "ACK 类型不是 record_started", drift: { ackType: "record_stopped" } },
  { name: "ACK 幂等键对不上", drift: { ackIdempotencyKey: "k:forged:9" } },
  { name: "命令键对不上", drift: { commandKey: "cmd-record-controller-9999" } },
  { name: "缺 revision", drift: { omitRevision: true } },
  { name: "revision 与投影不一致", drift: { commandRevision: 7 } },
  {
    name: "投影 state 不是 started",
    drift: { projected: recordCommand("pending") },
  },
  {
    name: "投影 kind 不是 record",
    drift: { projected: questionCommand("started") },
  },
  { name: "返回 ACK 的 MIME 与本机观察不符", drift: { returnedMimeType: "audio/mp4" } },
] as Array<{ name: string; drift: AuthorityDrift }>) {
  test(`权威不足（${negative.name}）：安全暂停，零终态 ACK、零本地 +1`, async () => {
    const events: string[] = [];
    const acks: AutopilotAck[] = [];
    const authority = durableAuthorityDelivery(events, acks, negative.drift);
    let interrupts = 0;
    const controller = new PatientAutopilotController({
      sessionId: "S-AUTHORITY-NEG",
      transport: {
        next: async () => recordCommand(),
        ack: async () => { throw new Error("不应直连 transport.ack"); },
      },
      speech: { start: () => { throw new Error("不应播放"); } },
      recording: {
        start: () => ({
          ...settledCapture(events),
          interrupt: () => { interrupts += 1; return "after_start" as const; },
        }),
      },
      ackDelivery: authority.delivery,
      idempotencyKey: fixedAckKey,
    });

    const state = await controller.pollOnce();

    assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);
    assert.deepEqual(events.filter((row) => row.startsWith("delivery:")),
      ["delivery:record_started:r0"]);
    // 权威不足走的是物理丢弃，不是 cancel（真实开录后 cancel 会上传半段音频）。
    assert.equal(events.includes("record:cancel"), false);
    assert.equal(interrupts, 1);
    assert.equal(state.phase, "paused");
    // 只有那条已确认的 record_started 推进过序号，没有任何本地合成的 +1。
    assert.equal(state.last_device_event_seq, 3);
  });
}

test("不可变字段漂移：reducer 落 protocol_violation，零终态 ACK", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  // command_key 相同（所以走 acceptSameCommand），但 turn_ref 这个不可变载荷漂移。
  const drifted = recordCommand("started");
  const authority = durableAuthorityDelivery(events, acks, {
    projected: {
      ...drifted,
      payload: { ...drifted.payload, turn_ref: "itm-0001#9" },
    } as NextCommandProjection,
  });
  const controller = new PatientAutopilotController({
    sessionId: "S-AUTHORITY-DRIFT",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: {
      start: () => ({ ...settledCapture(events), interrupt: () => "after_start" as const }),
    },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "protocol_violation");
  assert.equal(events.includes("record:cancel"), false);
});

test("before_start 生命周期：零 cancel、零 ACK，服务器命令仍留给重新激活的页面", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  let rejectStarted!: (error: unknown) => void;
  const started = new Promise<{ mime_type: "audio/webm" }>((_r, reject) => {
    rejectStarted = reject;
  });
  let rejectStopped!: (error: unknown) => void;
  const stopped = new Promise<never>((_r, reject) => { rejectStopped = reject; });
  const capture = {
    started,
    stopped,
    closed,
    locallyStarted: false,
    interrupt: () => {
      events.push("record:mic-physically-stopped");
      const error = new AutopilotMediaError(
        "device_runtime_failed", "页面已离开前台，本次录音已被丢弃");
      rejectStarted(error);
      // stopped 也必须 settle：controller 为它挂了一个有界观察，永不 settle 会
      // 把那个观察定时器一直吊着。
      rejectStopped(error);
      resolveClosed();
      return "before_start" as const;
    },
    cancel: () => { events.push("record:cancel"); },
  };
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-LIFECYCLE-BEFORE",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => { events.push("record:start"); return capture; } },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  // 推进到采集已经造出来、但真实 onstart 还没发生(started 只会被 interrupt 拒绝)。
  for (let turn = 0; turn < 40 && !events.includes("record:start"); turn += 1) {
    await Promise.resolve();
  }
  assert.ok(events.includes("record:start"));
  const shutdown = controller.interruptRecordingForLifecycleAndWait();
  await polling;
  await shutdown;

  assert.deepEqual(acks, []);
  assert.equal(events.includes("record:cancel"), false);
  assert.ok(events.includes("record:mic-physically-stopped"));
});

test("too_late 成功：零 cancel，照常发出真实的 record_stopped", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-TOO-LATE-OK",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: {
      start: () => ({
        ...settledCapture(events),
        // 成功停止已经同步 claim 了这条捕获：生命周期只能 join。
        interrupt: () => "too_late" as const,
      }),
    },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  for (let turn = 0; turn < 50 && acks.length === 0; turn += 1) await Promise.resolve();
  const shutdown = controller.interruptRecordingForLifecycleAndWait();
  const state = await polling;
  await shutdown;

  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_stopped"]);
  assert.equal(events.includes("record:cancel"), false);
  assert.equal(state.phase, "waiting_server_after_record");
});

test("too_late 持久化失败：零 cancel，保留真实失败码，绝不改标 device_runtime_failed", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-TOO-LATE-FAIL",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: {
      start: () => ({
        ...settledCapture(events, {
          stopped: Promise.reject(new AutopilotMediaError(
            "recording_upload_failed", "录音上传或采集收据未完成")) as Promise<never>,
        }),
        interrupt: () => "too_late" as const,
      }),
    },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  for (let turn = 0; turn < 50 && acks.length === 0; turn += 1) await Promise.resolve();
  const shutdown = controller.interruptRecordingForLifecycleAndWait();
  await polling;
  await shutdown;

  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  const failed = acks[1];
  if (failed?.ack_type === "record_failed") {
    // 一次真实的上传失败，不是生命周期失败。
    assert.equal(failed.error_code, "recording_upload_failed");
    assert.equal(failed.command_revision, 1);
  }
  assert.equal(events.includes("record:cancel"), false);
});

// ---------------- stage 证明为空 → 唯一同 seq replacement ----------------

const REPLACEMENT_SESSION = "S-REPLACE";
const REPLACEMENT_CAPABILITY: DeviceCapabilityRecord = {
  capability: "r".repeat(43),
  sessionId: REPLACEMENT_SESSION,
  expiresAt: "2027-07-19T12:00:00Z",
};

function deepClone<T>(value: T): T {
  return value === null || value === undefined
    ? value : JSON.parse(JSON.stringify(value)) as T;
}

/** 可控 store：按 ACK 类型决定哪一次 stage 抛错，snapshot 永远交回深拷贝。 */
class ReplacementStore implements AutopilotAckStore {
  pending: AutopilotAckEnvelope | null = null;
  checkpoint: AutopilotAckCheckpoint | null = null;
  staged: AutopilotAckEnvelope[] = [];
  events: string[] = [];
  failStageFor: Array<"record_started" | "record_failed"> = ["record_started"];
  /** 事务其实提交了、随后才抛错：snapshot 会读到逐字相同的 pending。 */
  commitThenThrowFor: Array<"record_started" | "record_failed"> = [];
  snapshotThrows = false;
  onStage: ((entry: AutopilotAckEnvelope) => void) | null = null;
  /**
   * 拿到 stage **活引用**、且排在既有失败路径抛错之前的钩子。
   *
   * 与 `onStage` 分开是故意的：`onStage` 那条给生命周期用，这一条给"在真事务里
   * 只改一个字段"用，混成一件事就看不清究竟是哪一项让替换失去授权。
   */
  onStageMutate: ((entry: AutopilotAckEnvelope) => void) | null = null;
  /** 让用例自持一个确切的哨兵，而不是每次都拿一个新的匿名 Error。 */
  stageError: unknown = null;

  async snapshot(): Promise<{
    pending: AutopilotAckEnvelope | null; checkpoint: AutopilotAckCheckpoint | null;
  }> {
    this.events.push("snapshot");
    if (this.snapshotThrows) throw new Error("本机 ACK 存储不可读");
    return { pending: deepClone(this.pending), checkpoint: deepClone(this.checkpoint) };
  }

  /** 单 owner 替身：没有别的凭据可接续，seed 恒为只读、不记账。 */
  async seed(): Promise<{
    pending: AutopilotAckEnvelope | null; checkpoint: AutopilotAckCheckpoint | null;
  }> {
    return { pending: deepClone(this.pending), checkpoint: deepClone(this.checkpoint) };
  }

  async stage(entry: AutopilotAckEnvelope): Promise<void> {
    this.events.push(`stage:${entry.ack.ack_type}`);
    this.staged.push(deepClone(entry));
    this.onStage?.(entry);
    this.onStageMutate?.(entry);
    if ((this.failStageFor as string[]).includes(entry.ack.ack_type)) {
      // 事务未提交：pending 一个字节都没落下。
      throw this.stageError ?? new Error("暂存事务中止");
    }
    this.pending = deepClone(entry);
    if ((this.commitThenThrowFor as string[]).includes(entry.ack.ack_type)) {
      throw new Error("暂存已提交但随后中止");
    }
  }

  async stageRecordStoppedAndCompleteAudio(entry: AutopilotAckEnvelope): Promise<void> {
    this.events.push("stage-record");
    this.staged.push(deepClone(entry));
    this.pending = deepClone(entry);
  }

  async complete(entry: AutopilotAckEnvelope): Promise<void> {
    this.events.push("complete");
    this.checkpoint = deepClone(nextAutopilotAckCheckpoint(entry, 1));
    this.pending = null;
  }
}

/**
 * 已真实开录、随后被生命周期同步丢弃的 capture。
 *
 * `preSettled` 用于"根本没有生命周期中断"那一类用例：那里没有人会去 settle
 * stopped/closed，留着会让 runRecording 的 finally 永远等下去。
 */
function interruptibleCapture(
  events: string[],
  disposition: "before_start" | "after_start" | "too_late" | "already_interrupted"
    = "after_start",
  preSettled = false,
  options: { startedFacts?: ObservedStartFacts; manualClosed?: boolean } = {},
) {
  let rejectStopped: ((error: unknown) => void) | null = null;
  let resolveClosed: (() => void) | null = null;
  const discarded = new AutopilotMediaError(
    "device_runtime_failed", "页面已离开前台，本次录音已被丢弃");
  const counters = { interrupts: 0, cancels: 0 };
  const startedFacts: ObservedStartFacts = options.startedFacts ?? { mime_type: "audio/webm" };
  const capture = {
    started: Promise.resolve(startedFacts),
    stopped: preSettled
      ? Promise.reject(discarded) as Promise<never>
      : new Promise<never>((_resolve, reject) => { rejectStopped = reject; }),
    closed: preSettled
      ? Promise.resolve()
      : new Promise<void>((resolve) => { resolveClosed = resolve; }),
    locallyStarted: true,
    interrupt: () => {
      counters.interrupts += 1;
      events.push("record:mic-physically-stopped");
      rejectStopped?.(discarded);
      // manualClosed：物理丢弃已经认领，但 closed 的 resolve 权留在测试手里，
      // 用来钉住"替换必须排在 await capture.closed 之后"。
      if (!options.manualClosed) resolveClosed?.();
      return disposition;
    },
    cancel: () => {
      counters.cancels += 1;
      events.push("record:cancel");
      // 普通失败链也要让 closed 收口，否则 runRecording 的 finally 永远等在那里。
      rejectStopped?.(new AutopilotMediaError(
        "recording_runtime_failed", "录音过程未正常结束"));
      resolveClosed?.();
    },
  };
  capture.stopped.catch(() => {});
  return { capture, counters, releaseClosed: () => { resolveClosed?.(); } };
}

/** 本机真实观察到的开录事实；可选两项的"在场与否"本身就是授权判据的一部分。 */
type ObservedStartFacts = {
  mime_type: AutopilotMimeType;
  sample_rate_hz?: number;
  channels?: 1 | 2;
};

function recordStartedReceipt(ack: AutopilotAck): unknown {
  return {
    scope_key: "p0a_sim_first_single_v1",
    ack_idempotency_key: ack.idempotency_key,
    ack_type: ack.ack_type,
    replayed: false,
    command_state: "started",
    command_revision: 1,
    status: "waiting_recording",
    state_revision: 2,
    command: recordCommand("started"),
  };
}

function terminalReceipt(ack: AutopilotAck): unknown {
  return {
    scope_key: "p0a_sim_first_single_v1",
    ack_idempotency_key: ack.idempotency_key,
    ack_type: ack.ack_type,
    replayed: false,
    command_state: "failed",
    command_revision: ack.command_revision + 1,
    status: "paused",
    state_revision: 3,
    command: null,
  };
}

test("after_start + stage 证明为空：唯一同 seq 的 record_failed replacement，候选 transport 0", async () => {
  const events: string[] = [];
  const acked: AutopilotAck[] = [];
  const store = new ReplacementStore();
  const seqs: number[] = [];
  const delivery = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async (_sid, _key, ack) => {
        acked.push(ack);
        return terminalReceipt(ack);
      },
    },
  });
  const media = interruptibleCapture(events);
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: delivery,
    onDeviceEventSeq: (seq) => { seqs.push(seq); },
    idempotencyKey: fixedAckKey,
  });
  // pagehide 正好落在 record_started 的 durable stage 上：同步物理关麦，
  // 判据是 after_start，而那条候选此刻还没上过网。
  store.onStage = (entry) => {
    if (entry.ack.ack_type === "record_started") {
      controller.handleRecordingLifecycleInterruption();
    }
  };

  const state = await controller.pollOnce();

  // 候选与替换：同一个 device event seq，不同幂等键，只有替换成为事件。
  assert.deepEqual(store.staged.map((entry) => entry.ack.ack_type),
    ["record_started", "record_failed"]);
  assert.deepEqual(store.staged.map((entry) => entry.ack.device_event_seq), [1, 1]);
  assert.notEqual(store.staged[0]?.ack.idempotency_key, store.staged[1]?.ack.idempotency_key);
  // 被丢弃的 started 候选一次都没有 transport；网络上只有那一条 record_failed。
  assert.deepEqual(acked.map((ack) => ack.ack_type), ["record_failed"]);
  const failed = acked[0];
  if (failed?.ack_type === "record_failed") {
    assert.equal(failed.error_code, "device_runtime_failed");
    assert.equal(failed.device_event_seq, 1);
  }
  // 序号只推进一次；interrupt 一次；cancel 与音频原子接管都为 0。
  assert.deepEqual(seqs, [1]);
  assert.equal(state.last_device_event_seq, 1);
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(store.events.includes("stage-record"), false);
  await media.capture.closed;
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "record_failed");

  // 用同一个 store 新建 delivery：那条 exact 失败 latch 跨重载仍在。
  const reloaded = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async () => { throw new Error("重载后不应再发送"); },
    },
  });
  assert.equal(reloaded.terminalFailureLatch?.ack.ack_type, "record_failed");
  assert.equal(reloaded.terminalFailureLatch?.commandKey, recordCommand().command_key);
  assert.equal(reloaded.initialDeviceEventSeq, 1);
});

test("replacement 自己也持久化失败：不产生第三条 envelope", async () => {
  const events: string[] = [];
  const store = new ReplacementStore();
  store.failStageFor = ["record_started", "record_failed"];
  let httpCalls = 0;
  const delivery = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async (_sid, _key, ack) => { httpCalls += 1; return terminalReceipt(ack); },
    },
  });
  const media = interruptibleCapture(events);
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: delivery,
    idempotencyKey: fixedAckKey,
  });
  store.onStage = (entry) => {
    if (entry.ack.ack_type === "record_started") {
      controller.handleRecordingLifecycleInterruption();
    }
  };

  const state = await controller.pollOnce();

  // 恰好两条：被丢弃的候选与那条替换。绝不递归造第三条。
  assert.deepEqual(store.staged.map((entry) => entry.ack.ack_type),
    ["record_started", "record_failed"]);
  assert.equal(httpCalls, 0);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.phase, "paused");
});

test("stage matching：继续原 started ACK，零同 seq 替换；已确认 N 之后仍允许既有 N+1 生命周期失败", async () => {
  const events: string[] = [];
  const acked: AutopilotAck[] = [];
  const store = new ReplacementStore();
  // 事务其实提交了、随后才抛错：snapshot 读回逐字相同的 pending，走 matching。
  store.failStageFor = [];
  store.commitThenThrowFor = ["record_started"];
  const delivery = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async (_sid, _key, ack) => {
        acked.push(ack);
        return ack.ack_type === "record_started"
          ? recordStartedReceipt(ack) : terminalReceipt(ack);
      },
    },
  });
  const media = interruptibleCapture(events);
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: delivery,
    idempotencyKey: fixedAckKey,
  });
  const polling = controller.pollOnce();
  for (let turn = 0; turn < 50 && acked.length === 0; turn += 1) await Promise.resolve();
  controller.handleRecordingLifecycleInterruption();
  const state = await polling;

  // started 在 N 确认，生命周期失败落在 N+1：这不是被丢弃候选的同 seq 替换。
  assert.deepEqual(acked.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  assert.deepEqual(acked.map((ack) => ack.device_event_seq), [1, 2]);
  assert.equal(store.staged.filter((entry) => entry.ack.device_event_seq === 1).length, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.pause_reason, "record_failed");
});

test("stage unknown：零替换、零网络，安全暂停", async () => {
  const events: string[] = [];
  const store = new ReplacementStore();
  let httpCalls = 0;
  // 真构造器必须先读到一份正常的深拷贝初始 snapshot；`snapshotThrows` 提前置位
  // 会让 create() 当场 reject，控制器那条 stage-unknown 分支一次都走不到。
  const delivery = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async (_sid, _key, ack) => { httpCalls += 1; return terminalReceipt(ack); },
    },
  });
  const media = interruptibleCapture(events);
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: delivery,
    idempotencyKey: fixedAckKey,
  });
  store.onStage = (entry) => {
    if (entry.ack.ack_type === "record_started") {
      controller.handleRecordingLifecycleInterruption();
    }
  };
  // stage 抛错之后 readOwnerSnapshot 才失败，正好落进 retainUnresolved 的
  // unknown 分支——即本用例本来要证的那条路径。不加 try/catch、不换假 delivery。
  store.snapshotThrows = true;

  const state = await controller.pollOnce();

  assert.deepEqual(store.staged.map((entry) => entry.ack.ack_type), ["record_started"]);
  assert.equal(httpCalls, 0);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.phase, "paused");
  assert.equal(state.last_device_event_seq, 0);
});

/**
 * 替换判定的共享账本。
 *
 * `delivery.send` 的调用次数与实际被构造/暂存的幂等键是两件不同的事实，必须分开
 * 记：只断言"零 HTTP"、或者拿 send 次数冒充 key 观察，都会在这里被单独抓住。
 */
interface ReplacementLedger {
  /** 每一次 delivery.send 调用，只记请求的 ACK 类型。 */
  sendCalls: Array<{ ackType: string }>;
  /** 实际被构造/暂存的 envelope 所携带的幂等键。 */
  keys: string[];
  envelopes: Array<{ ackType: string; deviceEventSeq: number; idempotencyKey: string }>;
  stage: string[];
  transport: string[];
  complete: string[];
  seqAdvances: number[];
  ownershipChecks: Array<{ error: unknown; result: boolean }>;
  /** delegate 捕获并原样重抛的那个对象。 */
  failure: unknown;
}

function newReplacementLedger(): ReplacementLedger {
  return {
    sendCalls: [], keys: [], envelopes: [], stage: [], transport: [],
    complete: [], seqAdvances: [], ownershipChecks: [], failure: null,
  };
}

/** 候选 record_started 的 ACK：identity 夹具与各组变异都从这一处取基线。 */
function candidateStartedAck(facts: ObservedStartFacts): AutopilotAck {
  return buildAutopilotAck(recordCommand(), 0, "k:record_started:1", {
    ack_type: "record_started", ...facts,
  });
}

/**
 * 契约忠实的 delivery 替身：只用来精确破坏 typed 拒绝的某一项，证明控制器逐项
 * 核对。归属由 `ownsPersistenceError` 单独裁决，不是拿错误自己的字段互证。
 *
 * 相对旧的 `rejectingDelivery`，失败语义一字不变（同一条预建的
 * `AutopilotAckPersistenceError`、同一个归属裁决），只是每次调用都把 send 调用、
 * 实际构造出来的 envelope 与幂等键分开记进共享账本。
 */
function instrumentedRejectingDelivery(input: {
  ledger: ReplacementLedger;
  sends: AutopilotAck[];
  identity?: Partial<AutopilotAckPersistenceIdentity>;
  phase?: "stage" | "complete";
  outcome?: "confirmed_empty" | "matching_pending" | "unknown";
  owns?: boolean;
  /** 在 record_started 的 durable stage 那一刻触发页面生命周期中断。 */
  onSend?: () => void;
}): AutopilotAckDelivery {
  const command = recordCommand();
  const base: AutopilotAckPersistenceIdentity = {
    ownerKey: "d".repeat(64),
    sessionId: REPLACEMENT_SESSION,
    commandKey: command.command_key,
    command,
    ack: candidateStartedAck({ mime_type: "audio/webm" }),
    ackType: "record_started",
    idempotencyKey: "k:record_started:1",
    deviceEventSeq: 1,
    commandRevision: command.command_revision,
    controlGeneration: command.control_generation,
    runnerGeneration: command.runner_generation,
    mimeType: "audio/webm",
  };
  const failure = new AutopilotAckPersistenceError({
    phase: input.phase ?? "stage",
    outcome: input.outcome ?? "confirmed_empty",
    identity: { ...base, ...input.identity },
    message: "暂存事务未提交",
  });
  const ledger = input.ledger;
  return {
    initialDeviceEventSeq: 0,
    lastReceiptAuthority: null,
    ownsPersistenceError: (error): error is AutopilotAckPersistenceError => {
      const result = (input.owns ?? true) && error === failure;
      ledger.ownershipChecks.push({ error, result });
      return result;
    },
    send: async (sentCommand, seq, facts) => {
      // 调用前恰好记一行，之后不再补。
      ledger.sendCalls.push({ ackType: facts.ack_type });
      const ack = buildAutopilotAck(sentCommand, seq, `k:${facts.ack_type}:${seq}`, facts);
      ledger.envelopes.push({
        ackType: ack.ack_type,
        deviceEventSeq: ack.device_event_seq,
        idempotencyKey: ack.idempotency_key,
      });
      ledger.keys.push(ack.idempotency_key);
      ledger.stage.push(`stage:${ack.ack_type}`);
      if (facts.ack_type === "record_started") {
        // 生产里 stage 先于 transport：候选卡在 stage 上，transport / complete
        // 因此必须保持为空。
        input.onSend?.();
        ledger.failure = failure;
        throw failure;
      }
      ledger.transport.push(`http:${ack.ack_type}`);
      ledger.complete.push(`complete:${ack.ack_type}`);
      input.sends.push(ack);
      return ack;
    },
  };
}

/**
 * 只做记账的透传委托，给真 `DurableAutopilotAckDelivery` 用。
 *
 * 两个只读属性都是 getter，每次读都从 `real` 上取当下值；`ownsPersistenceError`
 * 与 `send` 都以 `real.method(...)` 的形式调用，接收者就是 `real`，所以
 * `this.ownedFailures` / `this.ownerKey` / `this.sessionId` 全部指向真实例。
 * 它一个类方法都不复制、不解绑，也不合成、包装或替换任何 Error。
 */
function recordingDurableDelegate(
  real: DurableAutopilotAckDelivery,
  ledger: ReplacementLedger,
): AutopilotAckDelivery {
  return {
    get initialDeviceEventSeq() { return real.initialDeviceEventSeq; },
    get lastReceiptAuthority() { return real.lastReceiptAuthority; },
    ownsPersistenceError: (error): error is AutopilotAckPersistenceError => {
      const result = real.ownsPersistenceError(error);
      ledger.ownershipChecks.push({ error, result });
      return result;
    },
    send: async (command, lastSeq, facts) => {
      ledger.sendCalls.push({ ackType: facts.ack_type });
      try {
        return await real.send(command, lastSeq, facts);
      } catch (error) {
        ledger.failure = error;      // 存下那个确切对象
        throw error;                 // 原样重抛同一个对象
      }
    },
  };
}

type ReplacementMedia = { counters: { interrupts: number; cancels: number } };

/**
 * 负例的唯一断言入口，每一行独立执行、逐项分开取证。
 *
 * 零 HTTP 只是其中一项，绝不替代 sendCalls / key / envelope / stage / complete
 * 任何一项的取证。
 */
function assertZeroSameSeqReplacement(
  ledger: ReplacementLedger,
  media: ReplacementMedia,
  state: AutopilotRuntimeState,
  expected: { cancels: number },
): void {
  assert.equal(ledger.sendCalls.length, 1);
  assert.equal(ledger.sendCalls[0]?.ackType, "record_started");
  assert.equal(ledger.envelopes.length, 1);
  assert.equal(ledger.keys.length, 1);
  assert.equal(ledger.stage.filter((row) => row.endsWith("record_failed")).length, 0);
  assert.equal(ledger.transport.length, 0);
  assert.equal(ledger.complete.length, 0);
  assert.deepEqual(ledger.seqAdvances, []);
  assert.equal(state.last_device_event_seq, 0);
  assert.equal(state.phase, "paused");
  assert.equal(media.counters.cancels, expected.cancels);
}

/** 镜像正例入口：恰好一条同 seq、不同幂等键的 record_failed 走完 stage/HTTP/complete。 */
function assertSingleSameSeqReplacement(
  ledger: ReplacementLedger,
  media: ReplacementMedia,
  state: AutopilotRuntimeState,
): void {
  assert.equal(ledger.sendCalls.length, 2);
  assert.equal(ledger.sendCalls[0]?.ackType, "record_started");
  assert.equal(ledger.sendCalls[1]?.ackType, "record_failed");
  assert.equal(ledger.envelopes.length, 2);
  assert.deepEqual(ledger.envelopes.map((row) => row.deviceEventSeq), [1, 1]);
  assert.notEqual(ledger.envelopes[0]?.idempotencyKey, ledger.envelopes[1]?.idempotencyKey);
  assert.equal(ledger.keys.length, 2);
  assert.notEqual(ledger.keys[0], ledger.keys[1]);
  assert.equal(ledger.stage.filter((row) => row.endsWith("record_failed")).length, 1);
  assert.equal(ledger.transport.length, 1);
  assert.equal(ledger.complete.length, 1);
  assert.deepEqual(ledger.seqAdvances, [1]);
  assert.equal(state.last_device_event_seq, 1);
  assert.equal(state.phase, "paused");
  assert.equal(media.counters.cancels, 0);
}

/**
 * G0-G5、G7 与具名负例 2/3 共用的一次替换判定编排。
 *
 * 每一行只破坏一件预期的授权事实，其余全部事实保持精确；`onSend` 让 pagehide
 * 正好落在 durable stage 那一刻，于是同一条 capture 保留下来的 `after_start`
 * 拥有物理丢弃。
 */
async function runReplacementAuthorityCase(input: {
  identity?: Partial<AutopilotAckPersistenceIdentity>;
  phase?: "stage" | "complete";
  outcome?: "confirmed_empty" | "matching_pending" | "unknown";
  owns?: boolean;
  disposition?: "before_start" | "after_start" | "too_late" | "already_interrupted";
  startedFacts?: ObservedStartFacts;
  interrupted?: boolean;
  preSettled?: boolean;
}): Promise<{
  events: string[];
  sends: AutopilotAck[];
  ledger: ReplacementLedger;
  media: ReturnType<typeof interruptibleCapture>;
  state: AutopilotRuntimeState;
}> {
  const events: string[] = [];
  const sends: AutopilotAck[] = [];
  const ledger = newReplacementLedger();
  const media = interruptibleCapture(
    events,
    input.disposition ?? "after_start",
    input.preSettled ?? false,
    { startedFacts: input.startedFacts },
  );
  const holder: { controller: PatientAutopilotController | null } = { controller: null };
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: instrumentedRejectingDelivery({
      ledger,
      sends,
      identity: input.identity,
      phase: input.phase,
      outcome: input.outcome,
      owns: input.owns,
      onSend: (input.interrupted ?? true)
        ? () => holder.controller?.handleRecordingLifecycleInterruption()
        : undefined,
    }),
    onDeviceEventSeq: (seq) => { ledger.seqAdvances.push(seq); },
    idempotencyKey: fixedAckKey,
  });
  holder.controller = controller;

  const state = await controller.pollOnce();
  return { events, sends, ledger, media, state };
}

for (const negative of [
  { name: "归属认领不通过（字段全等、只是别人造的）", input: { owns: false } },
  { name: "阶段是 complete", input: { phase: "complete" as const } },
  { name: "结果是 matching_pending", input: { outcome: "matching_pending" as const } },
  { name: "结果是 unknown", input: { outcome: "unknown" as const } },
  { name: "session 不是本控制器的", input: { identity: { sessionId: "S-OTHER" } } },
  { name: "ACK 类型不是 record_started", input: { identity: { ackType: "record_stopped" as const } } },
  { name: "命令键漂移", input: { identity: { commandKey: "cmd-record-controller-9999" } } },
  { name: "device event seq 不是下一个", input: { identity: { deviceEventSeq: 5 } } },
  { name: "command revision 漂移", input: { identity: { commandRevision: 3 } } },
  { name: "control generation 漂移", input: { identity: { controlGeneration: 9 } } },
  { name: "runner generation 漂移", input: { identity: { runnerGeneration: 9 } } },
  { name: "MIME 与本机观察不符", input: { identity: { mimeType: "audio/mp4" as const } } },
  {
    name: "投影 payload 漂移",
    input: {
      identity: {
        command: {
          ...recordCommand(),
          payload: { ...recordCommand().payload, turn_ref: "itm-0001#9" },
        } as NextCommandProjection,
      },
    },
  },
  {
    name: "投影 kind 不是 record",
    input: { identity: { command: questionCommand("pending") } },
  },
  {
    name: "外层 idempotencyKey 与内层 ACK 不一致",
    input: { identity: { idempotencyKey: "k:record_started:9" } },
  },
] as Array<{ name: string; input: Parameters<typeof runReplacementAuthorityCase>[0] }>) {
  test(`零替换（${negative.name}）：不发 record_failed，落回既有 fail-closed`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase(negative.input);

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

for (const disposition of ["too_late", "before_start", "already_interrupted"] as const) {
  test(`零替换（生命周期判据是 ${disposition}）：不发 record_failed`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({ disposition });

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

test("零替换（根本没有生命周期中断）：stage 证明为空也不许替换", async () => {
  const { events, sends, ledger, media, state } = await runReplacementAuthorityCase({
    preSettled: true, interrupted: false,
  });

  assert.deepEqual(sends, []);
  // 113A 修订：替换拒绝后不再原样重抛（活跃捕获会死在 finally 的
  // `await capture.closed` 上），物理收口就在拒绝节点做，且只能 interrupt。
  // 没有生命周期判据的捕获在这里恰好收口一次；已收口的捕获上 interrupt
  // 是无副作用探询。cancel 永远不出现——真实开录之后它会把半段音频
  // stage 成一次有效作答。「普通 fail-closed 恰好一次 cancel」由未被改动的
  // 「普通非生命周期失败：物理 cancel 恰好一次，失败码照实上报」独立证明——
  // 那条路是 observedStop 失败分支里的 capture.cancel()，不是这一条。
  assert.equal(media.counters.interrupts, 1);
  assert.equal(events.includes("record:cancel"), false);
  assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
});

test("普通非生命周期失败：物理 cancel 恰好一次，失败码照实上报", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-ORDINARY-FAIL",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: {
      start: () => settledCapture(events, {
        stopped: Promise.reject(new AutopilotMediaError(
          "recording_upload_failed", "录音上传或采集收据未完成")) as Promise<never>,
      }),
    },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  // 没有生命周期判据时才允许 cancel，而且只此一次。
  assert.deepEqual(events.filter((row) => row === "record:cancel"), ["record:cancel"]);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  const failed = acks[1];
  if (failed?.ack_type === "record_failed") {
    assert.equal(failed.error_code, "recording_upload_failed");
  }
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "record_failed");
});

// ---------------- 活跃捕获的物理收口（113A 修订：cancel 恰好一次 → interrupt 恰好一次） ----------------
//
// preSettled 夹具只证明"已收口的捕获不被 cancel"。这四条钉的是**活跃**捕获：
// started 已成、stopped/closed 悬着、没有任何生命周期判据。异常若原样抛出，
// 会先撞上 runRecording finally 的 `await capture.closed`——活跃捕获没人 settle
// closed，pollOnce 永不落定，麦克风保持物理打开，屏幕停在训练态。神谕：
// pollOnce 必须落定、恰好一次 interrupt、零 cancel（真实开录之后 cancel 会
// signal stream_end，把半段音频 stage 成一次有效作答）、零终态/失败 ACK、安全暂停。

/** 挂死回归表现为 5 秒后清晰的断言失败，而不是把整个测试进程吊住。 */
async function settleOrWedge(
  poll: Promise<AutopilotRuntimeState>,
): Promise<AutopilotRuntimeState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      poll,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(
          new Error("pollOnce 挂死：物理收口从未发生，麦克风还开着")), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("活跃捕获 + record_started 发送抛错（legacy 直连）：恰好一次 interrupt、零 cancel、安全暂停", async () => {
  const events: string[] = [];
  const media = interruptibleCapture(events);
  let ackAttempts = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-ACTIVE-ACK-THROW",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { ackAttempts += 1; throw new Error("网络断了"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    idempotencyKey: fixedAckKey,
  });

  const state = await settleOrWedge(controller.pollOnce());

  assert.equal(ackAttempts, 1);
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

test("活跃捕获 + 持久 delivery send 抛非持久化错：替换归属不成立，恰好一次 interrupt、零 cancel、安全暂停", async () => {
  const events: string[] = [];
  const media = interruptibleCapture(events);
  let sendAttempts = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-ACTIVE-DELIVERY-THROW",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: {
      initialDeviceEventSeq: 0,
      lastReceiptAuthority: null,
      // 序号断言、待恢复 ACK、终态闩、stage/complete 持久化失败都走这一类
      // 非 AutopilotAckPersistenceError 的普通抛错。
      send: async () => { sendAttempts += 1; throw new Error("待恢复 ACK 尚未排干"); },
    },
    idempotencyKey: fixedAckKey,
  });

  const state = await settleOrWedge(controller.pollOnce());

  assert.equal(sendAttempts, 1);
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

test("活跃捕获 + started 已确认后 legacy /next 刷新抛错：恰好一次 interrupt、零 cancel、零终态 ACK、安全暂停", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = interruptibleCapture(events);
  let nextCalls = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-ACTIVE-REFRESH-THROW",
    transport: {
      next: async () => {
        nextCalls += 1;
        if (nextCalls === 1) return recordCommand();
        throw new Error("刷新失败");
      },
      ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return { accepted: true }; },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    idempotencyKey: fixedAckKey,
  });

  const state = await settleOrWedge(controller.pollOnce());

  // record_started 已被接受；刷新失败绝不能补发终态/失败 ACK，也绝不能挂死。
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.phase, "paused");
});

test("活跃捕获 + legacy 刷新只回 pending 命令（started revision 未确认）：恰好一次 interrupt、零 cancel、安全暂停", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = interruptibleCapture(events);
  const controller = new PatientAutopilotController({
    sessionId: "S-ACTIVE-REVISION-UNCONFIRMED",
    transport: {
      // 两次都回同一条 pending 投影：startedRecordCommand 拿不到 started
      // revision，只能抛「录音 started revision 未确认」。
      next: async () => recordCommand(),
      ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return { accepted: true }; },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    idempotencyKey: fixedAckKey,
  });

  const state = await settleOrWedge(controller.pollOnce());

  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.phase, "paused");
});

// ---------------- runtime_inactive 409：安静暂停，绝不替 live 通道抢答结局 ----------------
//
// 走查实测(收据 139 §5)+对抗复审(收据 141):/next 的 autopilot_runtime_inactive
// 分不清收尾完成、研究者暂停、中止、判分故障——服务端四处共用同码同文案。
// 折算成 null 会在暂停/中止场景谎报「这一段完成了」,在等待相位造成无限 409
// 轮询。修订后神谕:这枚 409 在任何"还在跑"的相位上一律 pause(runtime_released)
// ——停止轮询、平静文案、结局由 live 会话通道呈现;已 paused/scope_completed
// 不被它覆盖;任何其他错误码维持原判,一条都不放宽。

function runtimeInactiveError(): ApiError {
  return new ApiError(409, "P0a 要求显式 active 的场次运行状态", {
    code: "autopilot_runtime_inactive",
    message: "P0a 要求显式 active 的场次运行状态",
  }, "nested-detail");
}

function feedbackCommand(state: "pending" | "started" = "pending"): NextCommandProjection {
  return {
    ...questionCommand(state),
    command_key: "cmd-feedback-controller-0001",
    payload: {
      speech_key: "wk2.01.success",
      speech_text: "说得真好，这就是胡萝卜。",
      purpose: "feedback",
    },
  };
}

function instantSpeech(events: string[]): AutopilotSpeechExecutor {
  return {
    start: () => ({
      started: Promise.resolve({ media_duration_ms: 600 }),
      ended: Promise.resolve({ media_duration_ms: 600 }),
      closed: Promise.resolve(),
      cancel: () => { events.push("speech:cancel"); },
    }),
  };
}

function scriptedTransport(
  responses: Array<() => unknown>,
  acks: AutopilotAck[],
): AutopilotTransport {
  return {
    next: async () => {
      const step = responses.shift();
      if (!step) throw new Error("测试命令队列已空");
      return step();
    },
    ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return { accepted: true }; },
  };
}

test("反馈 tts_ended 已接受后 /next 撞 runtime_inactive：安静暂停 runtime_released，零 cancel", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-CLOSEOUT-RACE",
    transport: scriptedTransport([
      () => feedbackCommand(),
      () => feedbackCommand("started"),
      () => { throw runtimeInactiveError(); },
    ], acks),
    speech: instantSpeech(events),
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  // 不许谎报完成:同一枚 409 也可能是研究者暂停或中止,结局归 live 通道。
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["tts_started", "tts_ended"]);
  assert.equal(events.includes("speech:cancel"), false);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "runtime_released");
});

test("同一竞态但错误码不是 runtime_inactive：维持原判 technical_failure", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-CLOSEOUT-OTHER-CODE",
    transport: scriptedTransport([
      () => feedbackCommand(),
      () => feedbackCommand("started"),
      () => {
        throw new ApiError(409, "当前场次没有运行中的 P0a", {
          code: "autopilot_not_active", message: "当前场次没有运行中的 P0a",
        }, "nested-detail");
      },
    ], acks),
    speech: instantSpeech(events),
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

test("问题 tts 后撞 runtime_inactive：同样安静暂停 runtime_released", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-CLOSEOUT-QUESTION",
    transport: scriptedTransport([
      () => questionCommand(),
      () => questionCommand("started"),
      () => { throw runtimeInactiveError(); },
    ], acks),
    speech: instantSpeech(events),
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "runtime_released");
});

test("record_stopped 已接受后 legacy 刷新撞 runtime_inactive：安静暂停，零 cancel，作答已保存", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-CLOSEOUT-AFTER-RECORD",
    transport: scriptedTransport([
      () => recordCommand(),
      () => recordCommand("started"),
      () => { throw runtimeInactiveError(); },
    ], acks),
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => settledCapture(events) },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  // 终态 ACK 已被接受(作答保存不受影响);随后一律安静暂停——停止轮询,
  // 不做无限 409 持稳,也不谎报完成。
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_stopped"]);
  assert.equal(events.includes("record:cancel"), false);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "runtime_released");
});

test("tts started 刷新(中段)撞 runtime_inactive：先停止播放再收口，暂停原因保持 runtime_released", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-MID-TTS-RELEASED",
    transport: scriptedTransport([
      () => feedbackCommand(),
      () => { throw runtimeInactiveError(); },
    ], acks),
    speech: instantSpeech(events),
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  // started 权威未确认→先取消再等 closed，不能等着仍在播放的音频自行结束。
  // pause_reason 不得被外层 catch 改写成 technical_failure，终态 ACK 一条不发。
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["tts_started"]);
  assert.equal(events.filter((event) => event === "speech:cancel").length, 1);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "runtime_released");
});

test("legacy 采纳刷新撞 runtime_inactive 且捕获活跃：恰好一次 interrupt、零 cancel、runtime_released", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = interruptibleCapture(events);
  const controller = new PatientAutopilotController({
    sessionId: "S-MID-RECORD-RELEASED",
    transport: scriptedTransport([
      () => recordCommand(),
      () => { throw runtimeInactiveError(); },
    ], acks),
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    idempotencyKey: fixedAckKey,
  });

  const state = await settleOrWedge(controller.pollOnce());

  // 热麦克风收口不许因这枚 409 的新分类而失守:物理丢弃恰好一次、绝不 cancel
  // (真实开录后 cancel 会把半段音频 stage 成有效作答)、零终态 ACK。
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "runtime_released");
});

test("首拍 /next 就撞 runtime_inactive(waiting_command)：安静暂停，不做无限 409 轮询", async () => {
  const acks: AutopilotAck[] = [];
  const controller = new PatientAutopilotController({
    sessionId: "S-WAITING-RELEASED",
    transport: scriptedTransport([
      () => { throw runtimeInactiveError(); },
    ], acks),
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
  });

  const state = await controller.pollOnce();

  assert.deepEqual(acks, []);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "runtime_released");
});

// ---------------- G1：command 顶层字段逐个一字段变异 ----------------

const COMMAND_FIELD_DRIFT: Record<string, unknown> = {
  schema_version: 2,
  kind: "tts",
  command_key: "cmd-record-controller-8888",
  command_seq: 99,
  state: "started",
  command_revision: 5,
  control_generation: 9,
  runner_generation: 11,
  item_ref: "itm-0009",
  turn_seq: 4,
  attempt_seq: 2,
  prompt_level: 1,
};

function driftedCommandField(field: string): NextCommandProjection {
  const command = recordCommand() as unknown as Record<string, unknown>;
  command[field] = COMMAND_FIELD_DRIFT[field];
  return command as unknown as NextCommandProjection;
}

for (const field of [
  "schema_version", "kind", "command_key", "command_seq", "state", "command_revision",
  "control_generation", "runner_generation", "item_ref", "turn_seq", "attempt_seq",
  "prompt_level",
] as const) {
  test(`零替换（command 顶层字段 ${field} 漂移）：不发 record_failed，落回既有 fail-closed`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({
      identity: { command: driftedCommandField(field) },
    });

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

// ---------------- G2：record payload 字段逐个一字段变异 ----------------

const PAYLOAD_FIELD_DRIFT: Record<string, unknown> = {
  raw_audio_id: "raw-controller-issued-9999",
  turn_ref: "itm-0001#9",
  max_duration_seconds: 20,
  contains_direct_identifier: true,
  presentation_speech_key: "controller.other",
  presentation_speech_text: "另一段话术。",
  presentation_purpose: "cue",
};

function driftedPayloadField(field: string): NextCommandProjection {
  const command = recordCommand() as unknown as Record<string, unknown>;
  const payload = command.payload as Record<string, unknown>;
  payload[field] = PAYLOAD_FIELD_DRIFT[field];
  return command as unknown as NextCommandProjection;
}

for (const field of [
  "raw_audio_id", "turn_ref", "max_duration_seconds", "contains_direct_identifier",
  "presentation_speech_key", "presentation_speech_text", "presentation_purpose",
] as const) {
  test(`零替换（record payload 字段 ${field} 漂移）：不发 record_failed，落回既有 fail-closed`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({
      identity: { command: driftedPayloadField(field) },
    });

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

// ---------------- G3：键形（缺键 / 自有 undefined 键 / 额外键） ----------------

/**
 * 缺键、自有 `undefined` 键、额外键是三件互相独立的事实。
 *
 * canonical record 命令目前没有任何可选 command/payload 字段，所以这里不臆造
 * 可选项：额外键在这一组里始终是 fail-closed 负例。
 */
function mutableRecordCommand(): Record<string, unknown> {
  return recordCommand() as unknown as Record<string, unknown>;
}

for (const shape of [
  {
    name: "command 缺键 turn_seq",
    build: () => {
      const command = mutableRecordCommand();
      delete command.turn_seq;
      return command;
    },
  },
  {
    name: "command 自有 undefined 键 turn_seq",
    build: () => {
      const command = mutableRecordCommand();
      Object.defineProperty(command, "turn_seq", {
        value: undefined, writable: true, enumerable: true, configurable: true,
      });
      return command;
    },
  },
  {
    name: "command 额外键 __extra__",
    build: () => {
      const command = mutableRecordCommand();
      Object.defineProperty(command, "__extra__", {
        value: 1, writable: true, enumerable: true, configurable: true,
      });
      return command;
    },
  },
  {
    name: "payload 缺键 turn_ref",
    build: () => {
      const command = mutableRecordCommand();
      delete (command.payload as Record<string, unknown>).turn_ref;
      return command;
    },
  },
  {
    name: "payload 自有 undefined 键 turn_ref",
    build: () => {
      const command = mutableRecordCommand();
      Object.defineProperty(command.payload as Record<string, unknown>, "turn_ref", {
        value: undefined, writable: true, enumerable: true, configurable: true,
      });
      return command;
    },
  },
  {
    name: "payload 额外键 __extra__",
    build: () => {
      const command = mutableRecordCommand();
      Object.defineProperty(command.payload as Record<string, unknown>, "__extra__", {
        value: 1, writable: true, enumerable: true, configurable: true,
      });
      return command;
    },
  },
]) {
  test(`零替换（键形 ${shape.name}）：不发 record_failed，落回既有 fail-closed`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({
      identity: { command: shape.build() as unknown as NextCommandProjection },
    });

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

// ---------------- G4：内层 ACK 字段逐个一字段变异 ----------------

function driftedCandidateAck(apply: (ack: Record<string, unknown>) => void): AutopilotAck {
  const ack = {
    ...candidateStartedAck({ mime_type: "audio/webm" }),
  } as unknown as Record<string, unknown>;
  apply(ack);
  return ack as unknown as AutopilotAck;
}

for (const drift of [
  { field: "ack_type", apply: (ack: Record<string, unknown>) => { ack.ack_type = "record_stopped"; } },
  { field: "idempotency_key", apply: (ack: Record<string, unknown>) => { ack.idempotency_key = "k:record_started:2"; } },
  { field: "device_event_seq", apply: (ack: Record<string, unknown>) => { ack.device_event_seq = 5; } },
  { field: "command_revision", apply: (ack: Record<string, unknown>) => { ack.command_revision = 4; } },
  { field: "control_generation", apply: (ack: Record<string, unknown>) => { ack.control_generation = 8; } },
  { field: "runner_generation", apply: (ack: Record<string, unknown>) => { ack.runner_generation = 12; } },
  { field: "mime_type", apply: (ack: Record<string, unknown>) => { ack.mime_type = "audio/mp4"; } },
  {
    field: "额外键 __extra__",
    apply: (ack: Record<string, unknown>) => {
      Object.defineProperty(ack, "__extra__", {
        value: 1, writable: true, enumerable: true, configurable: true,
      });
    },
  },
]) {
  test(`零替换（内层 ACK 字段 ${drift.field} 漂移）：不发 record_failed，落回既有 fail-closed`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({
      identity: { ack: driftedCandidateAck(drift.apply) },
    });

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

// ---------------- G5a/G5b/G5c：可选事实的在场与否本身就是判据 ----------------

const OPTIONAL_PRESENT_FACTS: ObservedStartFacts = {
  mime_type: "audio/webm", sample_rate_hz: 48_000, channels: 1,
};

function ackWithOwnUndefined(key: string): AutopilotAck {
  return driftedCandidateAck((ack) => {
    Object.defineProperty(ack, key, {
      value: undefined, writable: true, enumerable: true, configurable: true,
    });
  });
}

for (const row of [
  {
    name: "完全一致时替换成立",
    ack: () => candidateStartedAck(OPTIONAL_PRESENT_FACTS),
    expect: "single" as const,
  },
  {
    name: "ACK 缺 sample_rate_hz 判负",
    ack: () => candidateStartedAck({ mime_type: "audio/webm", channels: 1 }),
    expect: "zero" as const,
  },
  {
    name: "ACK 缺 channels 判负",
    ack: () => candidateStartedAck({ mime_type: "audio/webm", sample_rate_hz: 48_000 }),
    expect: "zero" as const,
  },
  {
    name: "ACK sample_rate_hz 换成另一个合法值判负",
    ack: () => candidateStartedAck({
      mime_type: "audio/webm", sample_rate_hz: 44_100, channels: 1,
    }),
    expect: "zero" as const,
  },
  {
    name: "ACK channels 换成另一个合法值判负",
    ack: () => candidateStartedAck({
      mime_type: "audio/webm", sample_rate_hz: 48_000, channels: 2,
    }),
    expect: "zero" as const,
  },
]) {
  test(`可选事实（观察到 sample_rate_hz+channels）：${row.name}`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({
      identity: { ack: row.ack() },
      startedFacts: OPTIONAL_PRESENT_FACTS,
    });

    assert.equal(media.counters.interrupts, 1);
    if (row.expect === "single") {
      assert.deepEqual(sends.map((ack) => ack.ack_type), ["record_failed"]);
      assertSingleSameSeqReplacement(ledger, media, state);
      assert.equal(state.pause_reason, "record_failed");
      return;
    }
    assert.deepEqual(sends, []);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

for (const row of [
  {
    name: "ACK 多出合法 sample_rate_hz 判负",
    ack: () => candidateStartedAck({ mime_type: "audio/webm", sample_rate_hz: 48_000 }),
  },
  {
    name: "ACK 多出合法 channels 判负",
    ack: () => candidateStartedAck({ mime_type: "audio/webm", channels: 1 }),
  },
  {
    name: "ACK 多出自有 undefined 的 sample_rate_hz 判负",
    ack: () => ackWithOwnUndefined("sample_rate_hz"),
  },
  {
    name: "ACK 多出自有 undefined 的 channels 判负",
    ack: () => ackWithOwnUndefined("channels"),
  },
]) {
  test(`可选事实（观察到的开录不带可选字段）：${row.name}`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({
      identity: { ack: row.ack() },
    });

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

for (const row of [
  {
    name: "ACK 多出合法 client_observed_ms 判负",
    ack: () => driftedCandidateAck((ack) => { ack.client_observed_ms = 1_234; }),
  },
  {
    name: "ACK 多出自有 undefined 的 client_observed_ms 判负",
    ack: () => ackWithOwnUndefined("client_observed_ms"),
  },
]) {
  test(`可选事实（生产候选不传 clientObservedMs）：${row.name}`, async () => {
    const { sends, ledger, media, state } = await runReplacementAuthorityCase({
      identity: { ack: row.ack() },
    });

    assert.deepEqual(sends, []);
    assert.equal(media.counters.interrupts, 1);
    assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
  });
}

// ---------------- G6：生产比较器的数组变异 oracle（唯一的纯比较器例外） ----------------

function sparseHoleArray(): unknown[] {
  const value = new Array(3) as unknown[];
  value[0] = 1;
  value[2] = 3;                       // index 1 从不被赋值，恒为洞
  return value;
}

function ownUndefinedIndexArray(): unknown[] {
  const value = new Array(3) as unknown[];
  value[0] = 1;
  value[2] = 3;
  Object.defineProperty(value, "1", {
    value: undefined, writable: true, enumerable: true, configurable: true,
  });
  return value;
}

function enumerableExtraKeyArray(): unknown[] {
  const value = [1, 2, 3] as unknown[];
  Object.defineProperty(value, "extra", {
    value: 9, writable: true, enumerable: true, configurable: true,
  });
  return value;
}

for (const row of [
  {
    name: "两侧逐字相同返回 true",
    left: (): unknown => [1, { a: 2 }, 3],
    right: (): unknown => [1, { a: 2 }, 3],
    expected: true,
  },
  {
    name: "长度不同返回 false",
    left: (): unknown => [1, 2, 3],
    right: (): unknown => [1, 2],
    expected: false,
  },
  {
    name: "左侧稀疏洞对右侧自有 undefined 索引返回 false",
    left: (): unknown => sparseHoleArray(),
    right: (): unknown => ownUndefinedIndexArray(),
    expected: false,
  },
  {
    name: "左侧自有 undefined 索引对右侧稀疏洞返回 false",
    left: (): unknown => ownUndefinedIndexArray(),
    right: (): unknown => sparseHoleArray(),
    expected: false,
  },
  {
    name: "一侧多出可枚举数组额外键返回 false",
    left: (): unknown => enumerableExtraKeyArray(),
    right: (): unknown => [1, 2, 3],
    expected: false,
  },
]) {
  test(`生产比较器数组规则：${row.name}`, () => {
    // 直接调冻结生产里那一个函数：测试不重写比较器、不导出第二份实现，也不调
    // 私有的 replaceDiscardedStartedCandidate。今天的生产授权图里没有数组字段，
    // 数组分支只能这样被直接钉死。
    assert.equal(
      AUTOPILOT_CONTROLLER_AUTHORITY_TEST_ONLY.sameExactAuthorityGraph(row.left(), row.right()),
      row.expected,
    );
  });
}

// ---------------- 具名用例：可控闸正例、基线正例、-0 负例、真 owner 变异负例 ----------------

test("after_start + stage 证明为空（closed 由测试手动释放）：释放前替换 stage/HTTP/complete/seq 全 0 且 pollOnce 未定，释放后恰好一条同 seq record_failed", async () => {
  const events: string[] = [];
  const ledger = newReplacementLedger();
  const store = new ReplacementStore();
  const real = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async (_sid, _key, ack) => {
        ledger.transport.push(`http:${ack.ack_type}`);
        return terminalReceipt(ack);
      },
    },
  });
  // interrupt() 记录 after_start、物理关麦、reject stopped，但**不** resolve
  // closed —— resolve 权由测试自己持有。
  const media = interruptibleCapture(events, "after_start", false, { manualClosed: true });
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: recordingDurableDelegate(real, ledger),
    onDeviceEventSeq: (seq) => { ledger.seqAdvances.push(seq); },
    idempotencyKey: fixedAckKey,
  });
  // 真 envelope 与真 key 由真 store 的 stage 钩子观察；delegate 自己不写这两项。
  store.onStageMutate = (entry) => {
    ledger.envelopes.push({
      ackType: entry.ack.ack_type,
      deviceEventSeq: entry.ack.device_event_seq,
      idempotencyKey: entry.ack.idempotency_key,
    });
    ledger.keys.push(entry.ack.idempotency_key);
  };
  store.onStage = (entry) => {
    if (entry.ack.ack_type === "record_started") {
      controller.handleRecordingLifecycleInterruption();
    }
  };

  let settled = false;
  const polling = controller.pollOnce().then((value) => { settled = true; return value; });
  for (let turn = 0; turn < 60; turn += 1) await Promise.resolve();

  // 释放 closed 之前：替换的 stage / HTTP / complete / seq 一步都不许走。
  assert.equal(settled, false);
  assert.deepEqual(store.staged.map((entry) => entry.ack.ack_type), ["record_started"]);
  assert.equal(store.events.filter((row) => row === "stage:record_failed").length, 0);
  assert.equal(store.events.filter((row) => row === "complete").length, 0);
  assert.deepEqual(ledger.transport, []);
  assert.deepEqual(ledger.seqAdvances, []);
  assert.equal(controller.state.last_device_event_seq, 0);
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.equal(store.events.includes("stage-record"), false);
  // 归属由真 recognizer 以真接收者裁决；未变异的同形态对照必须返回 true。
  assert.equal(ledger.ownershipChecks.length, 1);
  assert.equal(ledger.ownershipChecks[0]?.result, true);
  assert.equal(ledger.ownershipChecks[0]?.error, ledger.failure);

  media.releaseClosed();
  const state = await polling;

  ledger.stage.push(...store.events.filter((row) => row.startsWith("stage:")));
  ledger.complete.push(...store.events.filter((row) => row === "complete"));

  assert.equal(settled, true);
  assert.deepEqual(store.staged.map((entry) => entry.ack.ack_type),
    ["record_started", "record_failed"]);
  assert.deepEqual(store.staged.map((entry) => entry.ack.device_event_seq), [1, 1]);
  assert.notEqual(store.staged[0]?.ack.idempotency_key, store.staged[1]?.ack.idempotency_key);
  assert.equal(store.staged.length, 2);            // 没有第三条 envelope
  assert.equal(store.events.includes("stage-record"), false);
  assertSingleSameSeqReplacement(ledger, media, state);
  assert.equal(state.pause_reason, "record_failed");
});

test("替换授权成立（instrumentedRejectingDelivery 基线未变异）：恰好发出一条同 seq record_failed，正例对照", async () => {
  const { sends, ledger, media, state } = await runReplacementAuthorityCase({});

  assert.deepEqual(sends.map((ack) => ack.ack_type), ["record_failed"]);
  const replacement = sends[0];
  if (replacement?.ack_type !== "record_failed") throw new Error("正例必须发出 record_failed");
  assert.equal(replacement.error_code, "device_runtime_failed");
  assert.equal(replacement.device_event_seq, 1);
  assert.equal(media.counters.interrupts, 1);
  assertSingleSameSeqReplacement(ledger, media, state);
  assert.equal(state.pause_reason, "record_failed");
});

test("零替换（prompt_level 由 +0 漂移成 -0）：Object.is 拒绝，=== 的比较器会漏判", async () => {
  const drifted = mutableRecordCommand();
  drifted.prompt_level = -0;
  // 夹具自证：pending 侧仍是走过 reducer 的 +0，候选这一侧是 -0。
  assert.equal(Object.is(drifted.prompt_level, -0), true);
  assert.equal(Object.is(recordCommand().prompt_level, 0), true);

  const { sends, ledger, media, state } = await runReplacementAuthorityCase({
    identity: { command: drifted as unknown as NextCommandProjection },
  });

  assert.deepEqual(sends, []);
  assert.equal(media.counters.interrupts, 1);
  assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
});

test("零替换（真 delivery 的 WeakSet 认领成立、但候选 entry.ownerKey 被单独篡改）：delivery 自持 owner 独立于 error.identity.ownerKey，替换为 0", async () => {
  const events: string[] = [];
  const ledger = newReplacementLedger();
  const store = new ReplacementStore();
  const stageFailure = new Error("暂存事务中止（具名负例 4 哨兵）");
  const MUTATED_OWNER = "e".repeat(64);
  store.stageError = stageFailure;
  store.failStageFor = ["record_started"];
  const real = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async (_sid, _key, ack) => {
        ledger.transport.push(`http:${ack.ack_type}`);
        return terminalReceipt(ack);
      },
    },
  });
  const media = interruptibleCapture(events);
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: recordingDurableDelegate(real, ledger),
    onDeviceEventSeq: (seq) => { ledger.seqAdvances.push(seq); },
    idempotencyKey: fixedAckKey,
  });
  let capturedEntry: AutopilotAckEnvelope | null = null;
  store.onStageMutate = (entry) => {
    if (entry.ack.ack_type !== "record_started") return;
    // 1. 变异前的精确候选快照，同时把真 envelope 与真 key 各记恰好一次。
    const before = deepClone(entry);
    capturedEntry = before;
    ledger.envelopes.push({
      ackType: before.ack.ack_type,
      deviceEventSeq: before.ack.device_event_seq,
      idempotencyKey: before.ack.idempotency_key,
    });
    ledger.keys.push(before.ack.idempotency_key);
    // 2. 只改这一个字段：session / command / ACK 与其余字段一律不动。
    entry.ownerKey = MUTATED_OWNER;
    // 3. 让同一条 capture 保留下来的 after_start 拥有物理丢弃。
    controller.handleRecordingLifecycleInterruption();
    // 4. 交回既有 stage 路径抛出那个确切的哨兵；事务未提交，snapshot 仍证明为空。
  };

  const state = await controller.pollOnce();
  ledger.stage.push(...store.events.filter((row) => row.startsWith("stage:")));
  ledger.complete.push(...store.events.filter((row) => row === "complete"));

  const before = capturedEntry as AutopilotAckEnvelope | null;
  assert.ok(before);
  const beforeAck = before.ack;
  if (beforeAck.ack_type !== "record_started") throw new Error("候选必须是 record_started");
  const failure = ledger.failure;
  if (!(failure instanceof AutopilotAckPersistenceError)) {
    throw new Error("delegate 必须原样重抛真 delivery 造的 typed 拒绝");
  }
  assert.ok(failure instanceof Error);
  assert.equal(failure.phase, "stage");
  assert.equal(failure.outcome, "confirmed_empty");
  assert.equal(failure.cause, stageFailure);          // 同一个哨兵对象，不是同形态副本
  // 控制器把同一个对象交给了恰好一次归属检查，结果为 false。
  assert.equal(ledger.ownershipChecks.length, 1);
  assert.equal(ledger.ownershipChecks[0]?.error, failure);
  assert.equal(ledger.ownershipChecks[0]?.result, false);
  assert.notEqual(MUTATED_OWNER, before.ownerKey);
  // 除那一个确定性改动的 owner 外，identity 逐字等于变异前的候选事实。
  assert.deepEqual(failure.identity, {
    ownerKey: MUTATED_OWNER,
    sessionId: before.sessionId,
    commandKey: before.commandKey,
    command: before.command,
    ack: before.ack,
    ackType: beforeAck.ack_type,
    idempotencyKey: beforeAck.idempotency_key,
    deviceEventSeq: beforeAck.device_event_seq,
    commandRevision: beforeAck.command_revision,
    controlGeneration: beforeAck.control_generation,
    runnerGeneration: beforeAck.runner_generation,
    mimeType: beforeAck.mime_type,
  });
  assert.equal(media.counters.interrupts, 1);
  assertZeroSameSeqReplacement(ledger, media, state, { cancels: 0 });
});

// ---------------- 普通安全收尾：断线 / 关闭 TTS / 暂停 / 床旁安全停 / 媒体 gate ----------------
//
// 154 §4 A1 的事实链：页面生命周期已经有专用的物理丢弃路径，但断线、关闭 TTS、
// 会话暂停、床旁 safetyStop、媒体 gate 撤销与普通 effect cleanup 仍走
// stopAndWait() → stop() → activeMedia.cancel()。真实开录之后 cancel() 会 signal
// stream_end：那条捕获照旧 stage、上传、拿到 audioSaved 收据，一次被强制中断的半段
// 话就成了有效作答；stop() 又先把 controller 标成 stopped，本该发出的那条失败回执
// 反而被吞掉。神谕：同一同步调用栈内物理关麦并丢弃字节，最多沿既有 exact-once
// 失败链收敛；user_done / max_duration 照旧保存。

/**
 * 生产 `cancel()` 的语义替身。
 *
 * 真实开录之后 cancel() 就是一次成功停止：signal stream_end → stage → upload →
 * audioSaved → stopped 带着完整收据落地。所以"半段音频没有被保存"这条断言看的是
 * `persisted` 这条字节链，而不是 ACK 计数——服务器那边的作答在 audioSaved 就已经
 * 存在，之后 controller 发不发 record_stopped 都晚了。字节链本身（cancel 真的持久化、
 * interrupt 真的一个字节都不上传）由 autopilotRecordingExecutor.test.ts 的两条
 * 对照测试证明，这里只钉控制器选哪一条路。
 */
function halfRecordingCapture(events: string[], options: {
  disposition?: "before_start" | "after_start";
  startedReal?: boolean;
  manualClosed?: boolean;
} = {}) {
  const disposition = options.disposition ?? "after_start";
  const startedReal = options.startedReal ?? true;
  const persisted: string[] = [];
  const counters = { interrupts: 0, cancels: 0 };
  const discarded = new AutopilotMediaError(
    "device_runtime_failed", "页面已离开前台，本次录音已被丢弃");
  let resolveStarted!: (value: { mime_type: AutopilotMimeType }) => void;
  let rejectStarted!: (error: unknown) => void;
  let settleStopped!: (facts: Awaited<AutopilotRecordingCaptureStopped>) => void;
  let rejectStopped!: (error: unknown) => void;
  let resolveClosed!: () => void;
  const started = new Promise<{ mime_type: AutopilotMimeType }>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  const stopped = new Promise<Awaited<AutopilotRecordingCaptureStopped>>(
    (resolve, reject) => {
      settleStopped = resolve;
      rejectStopped = reject;
    });
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  stopped.catch(() => {});
  if (startedReal) resolveStarted({ mime_type: "audio/webm" });
  const settleClosed = () => { if (!options.manualClosed) resolveClosed(); };
  return {
    persisted,
    counters,
    releaseClosed: () => { resolveClosed(); },
    capture: {
      started,
      stopped,
      closed,
      locallyStarted: startedReal,
      interrupt: () => {
        counters.interrupts += 1;
        events.push("record:mic-physically-stopped");
        if (!startedReal) rejectStarted(discarded);
        rejectStopped(discarded);
        settleClosed();
        return disposition;
      },
      cancel: () => {
        counters.cancels += 1;
        events.push("record:cancel");
        if (!startedReal) {
          rejectStarted(new DOMException("录音命令已取消", "AbortError"));
          rejectStopped(new DOMException("录音命令已取消", "AbortError"));
          settleClosed();
          return;
        }
        // 真实开录之后的 cancel = signal stream_end：半段字节走完整持久化链。
        persisted.push("stage", "upload", "audio_saved");
        settleStopped({
          stop_reason: "stream_end",
          raw_audio_id: "raw-controller-issued-0001",
          receipt_server_seq: 12,
          checksum: CHECKSUM,
          byte_count: 1_024,
          duration_seconds: 1.2,
        });
        settleClosed();
      },
    },
  };
}

/**
 * 推进到"真实开录已成、record_started 已被服务器确认并采纳"的那一瞬间。
 *
 * 只等 `acks.length` 是不够的：那条 ACK 被 push 进数组时 sendAck 的 reducer 还没跑，
 * 中断落在那条缝里测的就不是"已有权威 started 之后"这个前提了。判据取控制器自己
 * 推进过的序号，再多空转几拍让采纳落定。
 */
async function pumpToConfirmedStart(
  controller: PatientAutopilotController,
  acks: AutopilotAck[],
  startSeq = 2,
): Promise<void> {
  for (let turn = 0; turn < 80
    && !(acks.length > 0 && controller.state.last_device_event_seq > startSeq);
    turn += 1) {
    await Promise.resolve();
  }
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);
  assert.notEqual(controller.state.phase, "paused", "中断前必须停在真实录音中");
}

test("真实开录后普通清理(stopAndWait)：物理丢弃恰好一次、零 cancel、零字节持久化，只补唯一那条失败回执", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = halfRecordingCapture(events);
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-SAFE-CLEANUP",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await pumpToConfirmedStart(controller, acks);
  const shutdown = controller.stopAndWait();
  const state = await settleOrWedge(polling);
  await shutdown;

  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.deepEqual(media.persisted, []);          // 半段字节零 stage / 零上传 / 零 audioSaved
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  const failed = acks[1];
  if (failed?.ack_type === "record_failed") {
    assert.equal(failed.error_code, "device_runtime_failed");
    // 失败绑在服务器自己签发的 started revision 上，客户端不合成。
    assert.equal(failed.command_revision, 1);
  }
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "record_failed");
});

test("暂停收尾：麦克风同步关掉，失败回执排在 closed 之后；shutdown 未收口前不得放行 drain", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = halfRecordingCapture(events, { manualClosed: true });
  const authority = durableAuthorityDelivery(events, acks);
  let nextCalls = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-SAFE-PAUSE",
    transport: {
      next: async () => { nextCalls += 1; return recordCommand(); },
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await pumpToConfirmedStart(controller, acks);
  let shutdownSettled = false;
  const shutdown = controller.stopAndWait().then(() => { shutdownSettled = true; });
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();

  // 物理关麦已经发生，但这条捕获的 closed 还没收口：drain 依赖的这条 shutdown 绝不
  // 能提前放行，失败回执也还没发。
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.deepEqual(media.persisted, []);
  assert.equal(shutdownSettled, false);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);

  media.releaseClosed();
  const state = await settleOrWedge(polling);
  await shutdown;

  assert.equal(shutdownSettled, true);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  assert.deepEqual(media.persisted, []);
  assert.equal(state.phase, "paused");

  // drain 就是在这条 shutdown 收口之后才放行的：那一刻控制器必须真的已经停住，
  // 而不是"差一个微任务"。再 poll 一次不许碰 transport，也不许出现第二条 ACK。
  const settledNextCalls = nextCalls;
  await controller.pollOnce();
  assert.equal(nextCalls, settledNextCalls);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
});

test("床旁安全停(stop / stopMediaNow)：同一同步调用栈内物理关麦，半段字节零 stage、零上传", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = halfRecordingCapture(events);
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-SAFETY-STOP",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await pumpToConfirmedStart(controller, acks);
  controller.stop();
  // 这三条断言与 stop() 之间没有任何 await：物理收口必须发生在同一个同步调用栈里，
  // 不许等 React 下一帧、不许等网络。
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.deepEqual(media.persisted, []);

  const state = await settleOrWedge(polling);
  await controller.stopAndWait();

  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  assert.deepEqual(media.persisted, []);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "record_failed");
});

test("老人主动暂停：同步丢弃半段字节，不伪造 record_failed 技术故障", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = halfRecordingCapture(events);
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-PATIENT-PAUSE",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await pumpToConfirmedStart(controller, acks);
  controller.stopForPatientPause();
  // pointerdown 同步栈的红线断言。
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.deepEqual(media.persisted, []);

  const state = await settleOrWedge(polling);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started"]);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "runtime_released");
});

test("开录前普通清理：零 started/stopped/failed，零字节，服务器命令仍留给重新激活的页面", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = halfRecordingCapture(events, {
    disposition: "before_start", startedReal: false,
  });
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-SAFE-BEFORE-START",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: {
      start: () => {
        events.push("record:start");
        return media.capture;
      },
    },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  for (let turn = 0; turn < 50 && !events.includes("record:start"); turn += 1) {
    await Promise.resolve();
  }
  assert.ok(events.includes("record:start"), "capture 必须已经交给控制器");
  const shutdown = controller.stopAndWait();
  const state = await settleOrWedge(polling);
  await shutdown;

  assert.deepEqual(acks, []);                     // 零 started、零 stopped、零 failed
  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.deepEqual(media.persisted, []);
  assert.equal(state.last_device_event_seq, 2);   // ackDelivery 的起点，一次都没推进
});

test("重复安全收尾(断线 + 安全停 + 暂停 + 生命周期)：exact-once 物理收口、零第二条 ACK", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const media = halfRecordingCapture(events);
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-SAFE-REPEAT",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await pumpToConfirmedStart(controller, acks);
  const first = controller.stopAndWait();
  controller.stop();
  const second = controller.stopAndWait();
  // 生命周期事件与普通安全收尾必须收敛到同一条 shutdown，不许各起一条。
  const lifecycle = controller.interruptRecordingForLifecycleAndWait();
  const state = await settleOrWedge(polling);
  await Promise.all([first, second, lifecycle]);
  controller.stop();

  assert.equal(media.counters.interrupts, 1);
  assert.equal(media.counters.cancels, 0);
  assert.deepEqual(media.persisted, []);
  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_failed"]);
  assert.equal(state.phase, "paused");
});

test("普通安全收尾撞上已经 claim 的成功停止：join 原成功链，照常 record_stopped，零 cancel", async () => {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  let interrupts = 0;
  // 成功停止已经同步 claim 了这条捕获（物理收麦在跑、持久化还没回来），此刻才来的
  // 安全收尾只能 join：既不回滚已经保存的作答，也不改判成失败。
  let settleStopped!: (facts: Awaited<AutopilotRecordingCaptureStopped>) => void;
  let resolveClosed!: () => void;
  const capture = {
    started: Promise.resolve({ mime_type: "audio/webm" as const }),
    stopped: new Promise<Awaited<AutopilotRecordingCaptureStopped>>((resolve) => {
      settleStopped = resolve;
    }),
    closed: new Promise<void>((resolve) => { resolveClosed = resolve; }),
    locallyStarted: true,
    interrupt: () => { interrupts += 1; return "too_late" as const; },
    cancel: () => { events.push("record:cancel"); },
  };
  const authority = durableAuthorityDelivery(events, acks);
  const controller = new PatientAutopilotController({
    sessionId: "S-SAFE-TOO-LATE",
    transport: {
      next: async () => recordCommand(),
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => capture },
    ackDelivery: authority.delivery,
    idempotencyKey: fixedAckKey,
  });

  const polling = controller.pollOnce();
  await pumpToConfirmedStart(controller, acks);
  const shutdown = controller.stopAndWait();
  assert.equal(interrupts, 1);
  // 中断之后那条持久化链才回来：它必须照旧走完。
  settleStopped({
    stop_reason: "user_done",
    raw_audio_id: "raw-controller-issued-0001",
    receipt_server_seq: 12,
    checksum: CHECKSUM,
    byte_count: 1_024,
    duration_seconds: 2.5,
  });
  resolveClosed();
  const state = await settleOrWedge(polling);
  await shutdown;

  assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_stopped"]);
  assert.equal(interrupts, 1);
  assert.equal(events.includes("record:cancel"), false);
  assert.equal(state.phase, "waiting_server_after_record");
});

for (const success of [
  { name: "user_done", stopReason: "user_done" as const },
  { name: "max_duration", stopReason: "max_duration" as const },
]) {
  test(`${success.name} 正常收口：零中断、零 cancel，照常 record_stopped 保存作答`, async () => {
    const events: string[] = [];
    const acks: AutopilotAck[] = [];
    let interrupts = 0;
    const authority = durableAuthorityDelivery(events, acks);
    const controller = new PatientAutopilotController({
      sessionId: `S-SUCCESS-${success.name}`,
      transport: {
        next: async () => recordCommand(),
        ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
      },
      speech: { start: () => { throw new Error("不应播放"); } },
      recording: {
        start: () => ({
          ...settledCapture(events, {
            stopped: Promise.resolve({
              stop_reason: success.stopReason,
              raw_audio_id: "raw-controller-issued-0001",
              receipt_server_seq: 12,
              checksum: CHECKSUM,
              byte_count: 1_024,
              duration_seconds: 2.5,
            }) as unknown as Promise<never>,
          }),
          interrupt: () => { interrupts += 1; return "after_start" as const; },
        }),
      },
      ackDelivery: authority.delivery,
      idempotencyKey: fixedAckKey,
    });

    const state = await settleOrWedge(controller.pollOnce());

    assert.equal(interrupts, 0);
    assert.equal(events.includes("record:cancel"), false);
    assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_stopped"]);
    const terminal = acks[1];
    if (terminal?.ack_type === "record_stopped") {
      assert.equal(terminal.stop_reason, success.stopReason);
      assert.equal(terminal.byte_count, 1_024);
      assert.equal(terminal.command_revision, 1);
    }
    assert.equal(state.phase, "waiting_server_after_record");
  });
}

// ---------------- 活跃 runner 的瞬时网络失败：有界退避重试，零新 key ----------------

/** 可控退避：每次等待只记账、拨快时钟，不真的睡；signal 中止时照生产一样立即拒绝。 */
function retryHarness() {
  let nowMs = 0;
  const waits: number[] = [];
  const observed: Array<() => void> = [];
  return {
    waits,
    get nowMs() { return nowMs; },
    set nowMs(value: number) { nowMs = value; },
    /** 每次进入等待时先跑一遍这些观察(用来钉"重试期间相位不变、零媒体")。 */
    onWait(observer: () => void) { observed.push(observer); },
    ports: {
      now: () => nowMs,
      wait: (delayMs: number, signal: AbortSignal) => {
        for (const observer of observed) observer();
        waits.push(delayMs);
        nowMs += delayMs;
        return signal.aborted ? Promise.reject(signal.reason) : Promise.resolve();
      },
    } satisfies AutopilotTransientRetryPorts,
  };
}

function transientError(kind: "0" | "408" | "429" | "503" | "TypeError"): Error {
  if (kind === "TypeError") return new TypeError("Failed to fetch");
  return new ApiError(Number(kind), "瞬时失败");
}

for (const kind of ["0", "408", "429", "503", "TypeError"] as const) {
  test(`/next 瞬时失败(${kind})按 1.5/3 s 退避重试，期间不播不开麦、相位不变，成功后照常执行`, async () => {
    const events: string[] = [];
    const acks: AutopilotAck[] = [];
    const retry = retryHarness();
    let nextCalls = 0;
    const controller = new PatientAutopilotController({
      sessionId: "S-RETRY-NEXT",
      transport: {
        next: async () => {
          nextCalls += 1;
          events.push(`next:${nextCalls}`);
          if (nextCalls <= 2) throw transientError(kind);
          // legacy 路径:开麦命令 → started 投影 → 终态后再读一次(null)。
          return nextCalls === 3 ? recordCommand()
            : nextCalls === 4 ? recordCommand("started") : null;
        },
        ack: async (_sessionId, _commandKey, ack) => { acks.push(ack); return {}; },
      },
      speech: { start: () => { throw new Error("不应播放"); } },
      recording: {
        start: () => {
          events.push("record:getUserMedia");
          return settledCapture(events);
        },
      },
      idempotencyKey: fixedAckKey,
      transientRetry: retry.ports,
    });
    retry.onWait(() => {
      assert.equal(controller.state.phase, "waiting_command");
      assert.equal(events.includes("record:getUserMedia"), false);
    });

    const state = await controller.pollOnce();

    assert.deepEqual(retry.waits, [1_500, 3_000]);
    assert.deepEqual(events.slice(0, 4), ["next:1", "next:2", "next:3", "record:getUserMedia"]);
    assert.equal(state.pause_reason, null);
    assert.deepEqual(acks.map((ack) => ack.ack_type), ["record_started", "record_stopped"]);
  });
}

for (const permanent of [
  { name: "401", error: new ApiError(401, "凭据失效") },
  { name: "403", error: new ApiError(403, "禁止") },
  { name: "409 其他码", error: new ApiError(409, "冲突", { code: "autopilot_state_invalid", message: "x" }, "nested-detail") },
  { name: "422", error: new ApiError(422, "契约") },
  { name: "普通 Error", error: new Error("解析失败") },
]) {
  test(`/next 非瞬时失败(${permanent.name})零重试，照旧 technical_failure`, async () => {
    const retry = retryHarness();
    let nextCalls = 0;
    const controller = new PatientAutopilotController({
      sessionId: "S-RETRY-PERMANENT",
      transport: {
        next: async () => { nextCalls += 1; throw permanent.error; },
        ack: async () => ({}),
      },
      speech: { start: () => { throw new Error("不应播放"); } },
      recording: { start: () => { throw new Error("不应开麦"); } },
      idempotencyKey: fixedAckKey,
      transientRetry: retry.ports,
    });
    const state = await controller.pollOnce();
    assert.deepEqual(retry.waits, []);
    assert.equal(nextCalls, 1);
    assert.equal(state.phase, "paused");
    assert.equal(state.pause_reason, "technical_failure");
  });
}

test("/next 一直瞬时失败：退避 1.5/3/6 s 后再等 12 s 加一次最长 12 s 的请求会越过 30 s 预算，落到 technical_failure", async () => {
  const retry = retryHarness();
  let nextCalls = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-RETRY-BUDGET",
    transport: {
      next: async () => { nextCalls += 1; throw transientError("0"); },
      ack: async () => ({}),
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
    transientRetry: retry.ports,
  });
  const state = await controller.pollOnce();
  // 预算是总时长上限:已等 10.5 s,再等 12 s 加一次最长 12 s 的请求 = 34.5 s > 30 s,不再试。
  assert.deepEqual(retry.waits, [1_500, 3_000, 6_000]);
  assert.ok(retry.nowMs + AUTOPILOT_DEVICE_REQUEST_TIMEOUT_MS <= AUTOPILOT_TRANSIENT_RETRY_BUDGET_MS);
  assert.equal(nextCalls, 4);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

test("/next 每次都超时(408,各占满 12 s):预算把在途请求也算进去,两次就停,总时长不过 30 s", async () => {
  const retry = retryHarness();
  let nextCalls = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-RETRY-BUDGET-408",
    transport: {
      next: async () => {
        nextCalls += 1;
        retry.nowMs += AUTOPILOT_DEVICE_REQUEST_TIMEOUT_MS;
        throw transientError("408");
      },
      ack: async () => ({}),
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
    transientRetry: retry.ports,
  });
  const state = await controller.pollOnce();
  // 12 s 失败 → 等 1.5 s → 12 s 失败:再等 3 s 加一次 12 s 会到 40.5 s,停。
  assert.deepEqual(retry.waits, [1_500]);
  assert.equal(nextCalls, 2);
  assert.ok(retry.nowMs <= AUTOPILOT_TRANSIENT_RETRY_BUDGET_MS);
  assert.equal(state.pause_reason, "technical_failure");
});

test("退避等待中 stop()：立即收口，不再发下一次请求", async () => {
  let nextCalls = 0;
  let abortWait: (() => void) | null = null;
  const controller = new PatientAutopilotController({
    sessionId: "S-RETRY-STOP",
    transport: {
      next: async () => { nextCalls += 1; throw transientError("503"); },
      ack: async () => ({}),
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
    transientRetry: {
      now: () => 0,
      wait: (_delayMs, signal) => new Promise<void>((_resolve, reject) => {
        abortWait = () => reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    },
  });
  const polled = controller.pollOnce();
  for (let turn = 0; turn < 20 && abortWait === null; turn += 1) await Promise.resolve();
  assert.ok(abortWait);
  controller.stop();
  const state = await polled;
  assert.equal(nextCalls, 1);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

test("热麦时 record_started ACK 瞬时失败进入退避:stopAndWait 一关麦就中止等待,收口不等阶梯跑完", async () => {
  // 复核 2026-09-19:原来 safeShutdownAndWait 先 await inFlight 再 abort,退避等待只认
  // presentationAbort,麦克风早关了却要等 1.5/3/6/12 s 阶梯(最坏 30 s)才能放行页签所有权与收麦证明。
  const events: string[] = [];
  const ackAttempts: string[] = [];
  const media = halfRecordingCapture(events);
  let waitEntered: (() => void) | null = null;
  const waitEnteredOnce = new Promise<void>((resolve) => { waitEntered = resolve; });
  const controller = new PatientAutopilotController({
    sessionId: "S-RETRY-SHUTDOWN",
    transport: {
      next: async () => recordCommand(),
      ack: async (_sessionId, _key, ack) => {
        ackAttempts.push(ack.ack_type);
        throw transientError("503");
      },
    },
    speech: { start: () => { throw new Error("不应播放"); } },
    recording: { start: () => media.capture },
    idempotencyKey: fixedAckKey,
    transientRetry: {
      now: () => 0,
      wait: (_delayMs, signal) => new Promise<void>((_resolve, reject) => {
        waitEntered?.();
        if (signal.aborted) { reject(signal.reason); return; }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    },
  });
  const polling = controller.pollOnce();
  await waitEnteredOnce;
  assert.deepEqual(ackAttempts, ["record_started"]);
  assert.equal(media.counters.interrupts, 0);

  const shutdown = controller.stopAndWait();
  assert.equal(media.counters.interrupts, 1, "麦克风在同一同步调用栈内关掉");
  await shutdown;
  const state = await settleOrWedge(polling);
  // 等待被立即中止:没有第二次 record_started。服务器从没收到 started,所以也没有
  // record_failed 可发(命令仍是服务器手里的 pending,留给重新激活的页面),本地安全暂停。
  assert.deepEqual(ackAttempts, ["record_started"]);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

/** 严格 TTS 收据：与生产 parseAutopilotAckReceipt 的封闭契约逐项对齐。 */
function ttsReceipt(ack: AutopilotAck): unknown {
  return ack.ack_type === "tts_started"
    ? {
      scope_key: "p0a_sim_first_single_v1",
      ack_idempotency_key: ack.idempotency_key,
      ack_type: "tts_started",
      replayed: false,
      command_state: "started",
      command_revision: 1,
      status: "waiting_tts",
      state_revision: 2,
      command: questionCommand("started"),
    }
    : {
      scope_key: "p0a_sim_first_single_v1",
      ack_idempotency_key: ack.idempotency_key,
      ack_type: "tts_ended",
      replayed: false,
      command_state: "succeeded",
      command_revision: 2,
      status: "waiting_recording",
      state_revision: 3,
      command: recordCommand(),
    };
}

test("ACK 瞬时失败(持久 delivery)：重放同一条 durable envelope、同一个幂等键，零新 key、零重 stage", async () => {
  const store = new ReplacementStore();
  store.failStageFor = [];
  const acked: AutopilotAck[] = [];
  let ackCalls = 0;
  const delivery = await DurableAutopilotAckDelivery.create({
    capability: REPLACEMENT_CAPABILITY,
    store,
    transport: {
      next: async () => null,
      ack: async (_sid, _key, ack) => {
        ackCalls += 1;
        acked.push(ack);
        if (ackCalls === 1) throw transientError("503");
        return ttsReceipt(ack);
      },
    },
  });
  const retry = retryHarness();
  const events: string[] = [];
  const nextQueue: Array<NextCommandProjection | null> = [
    questionCommand(), questionCommand("started"),
  ];
  const controller = new PatientAutopilotController({
    sessionId: REPLACEMENT_SESSION,
    transport: {
      next: async () => {
        events.push("next");
        if (nextQueue.length === 0) throw new Error("多读了一次 /next");
        return nextQueue.shift() ?? null;
      },
      ack: async () => { throw new Error("持久 delivery 路径不应直连 transport.ack"); },
    },
    speech: {
      start: () => {
        events.push("speech:start");
        return {
          started: Promise.resolve({ media_duration_ms: 900 }),
          ended: Promise.resolve({ media_duration_ms: 900 }),
          closed: Promise.resolve(),
          cancel: () => { events.push("speech:cancel"); },
        };
      },
    },
    recording: { start: () => { throw new Error("本轮不应开麦"); } },
    ackDelivery: delivery,
    idempotencyKey: fixedAckKey,
    transientRetry: retry.ports,
  });
  retry.onWait(() => {
    // 重试期间：tts_started 还没被确认，相位仍是 tts_ready；delivery 握着同一条 pending。
    assert.equal(controller.state.phase, "tts_ready");
    assert.equal(store.pending?.ack.ack_type, "tts_started");
  });

  const state = await controller.pollOnce();

  assert.deepEqual(retry.waits, [1_500]);
  // 网络上两次都是同一条 tts_started：同 key、同 seq；随后 tts_ended 是第二个 key。
  assert.deepEqual(acked.map((ack) => `${ack.ack_type}:s${ack.device_event_seq}`),
    ["tts_started:s1", "tts_started:s1", "tts_ended:s2"]);
  assert.equal(acked[0]?.idempotency_key, acked[1]?.idempotency_key);
  assert.notEqual(acked[1]?.idempotency_key, acked[2]?.idempotency_key);
  assert.equal(delivery.generatedIdempotencyKeyCount, 2);
  // create() 读一次 snapshot；之后 tts_started 只 stage 一次，重放零 restage。
  assert.deepEqual(store.events,
    ["snapshot", "stage:tts_started", "complete", "stage:tts_ended", "complete"]);
  assert.equal(events.filter((row) => row === "speech:start").length, 1);
  assert.equal(events.includes("speech:cancel"), false);
  // 收据权威直接带回录音命令：tts_ended 之后零 /next。
  assert.deepEqual(events.filter((row) => row === "next").length, 2);
  assert.equal(state.phase, "record_ready");
  assert.equal(state.last_device_event_seq, 2);
});

test("ACK 瞬时失败(legacy 直连)：重发的是同一个 ack 对象、同一个幂等键", async () => {
  const retry = retryHarness();
  const acked: AutopilotAck[] = [];
  let ackCalls = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-RETRY-ACK-LEGACY",
    transport: {
      next: async () => questionCommand(),
      ack: async (_sessionId, _commandKey, ack) => {
        ackCalls += 1;
        acked.push(ack);
        if (ackCalls === 1) throw transientError("TypeError");
        return {};
      },
    },
    speech: {
      start: () => ({
        started: Promise.resolve({ media_duration_ms: 900 }),
        // 夹具已经 closed,必须同时结清 ended;否则只留下无关的 120 s 媒体期限。
        ended: Promise.resolve({ media_duration_ms: 900 }),
        closed: Promise.resolve(),
        cancel: () => {},
      }),
    },
    recording: { start: () => { throw new Error("不应开麦"); } },
    idempotencyKey: fixedAckKey,
    transientRetry: retry.ports,
  });
  const polled = controller.pollOnce();
  for (let turn = 0; turn < 40 && controller.state.phase !== "tts_playing"; turn += 1) {
    await Promise.resolve();
  }
  assert.deepEqual(retry.waits, [1_500]);
  assert.equal(acked.length, 2);
  assert.equal(acked[0], acked[1]);
  assert.equal(acked[0]?.idempotency_key, acked[1]?.idempotency_key);
  // 重发成功之后本地状态才推进：tts_started 落地一次，seq 恰好 +1。
  assert.equal(controller.state.phase, "tts_playing");
  assert.equal(controller.state.last_device_event_seq, 1);
  controller.stop();
  await polled;
});

test("delivery 没有重放能力：ACK 瞬时失败零重试，照旧 technical_failure", async () => {
  const retry = retryHarness();
  let sends = 0;
  const controller = new PatientAutopilotController({
    sessionId: "S-RETRY-NO-REPLAY",
    transport: {
      next: async () => questionCommand(),
      ack: async () => { throw new Error("不应直连 transport.ack"); },
    },
    speech: {
      start: () => ({
        started: Promise.resolve({ media_duration_ms: 900 }),
        ended: Promise.resolve({ media_duration_ms: 900 }),
        closed: Promise.resolve(),
        cancel: () => {},
      }),
    },
    recording: { start: () => { throw new Error("不应开麦"); } },
    ackDelivery: {
      initialDeviceEventSeq: 0,
      lastReceiptAuthority: null,
      send: async () => { sends += 1; throw transientError("503"); },
    },
    idempotencyKey: fixedAckKey,
    transientRetry: retry.ports,
  });
  const state = await controller.pollOnce();
  assert.deepEqual(retry.waits, []);
  assert.equal(sends, 1);
  assert.equal(state.phase, "paused");
  assert.equal(state.pause_reason, "technical_failure");
});

for (const pauseAfterClick of [false, true]) {
  test(`现在回答真实停止朗读后才回执,单次签发录音；点击后暂停=${pauseAfterClick}`, async () => {
    const events: string[] = [];
    const acks: AutopilotAck[] = [];
    let stopped = false;
    let finish!: (value: { interrupted: true; media_duration_ms: number }) => void;
    let close!: () => void;
    let ready!: () => void;
    const canInterrupt = new Promise<void>((resolve) => { ready = resolve; });
    const ended = new Promise<{ interrupted: true; media_duration_ms: number }>((resolve) => { finish = resolve; });
    const closed = new Promise<void>((resolve) => { close = resolve; });
    const queue = [questionCommand(), questionCommand("started"), recordCommand()];
    const controller = new PatientAutopilotController({
      sessionId: "S-ANSWER-NOW-CONTROLLER",
      transport: {
        next: async () => queue.shift() ?? null,
        ack: async (_sessionId, _key, ack) => {
          events.push(ack.ack_type);
          if (ack.ack_type === "tts_interrupted") assert.equal(stopped, true);
          acks.push(ack);
          return {};
        },
      },
      speech: { start: () => ({
        started: Promise.resolve({ media_duration_ms: 3_000 }), ended, closed,
        answerNow: () => {
          if (stopped) return false;
          stopped = true;
          events.push("physical:stopped");
          close();
          finish({ interrupted: true, media_duration_ms: 600 });
          return true;
        },
        cancel: () => { close(); },
      }) },
      recording: { start: () => { throw new Error("没有录音命令就不能开麦"); } },
      idempotencyKey: fixedAckKey,
      onState: (state) => {
        if (state.phase === "tts_playing" && state.command?.state === "started") ready();
      },
    });
    const polled = controller.pollOnce();
    await canInterrupt;
    assert.equal(controller.answerNow(), true);
    assert.equal(controller.answerNow(), false);
    if (pauseAfterClick) controller.stop();
    const state = await polled;
    assert.equal(acks.some((ack) => ack.ack_type === "tts_ended"), false);
    if (pauseAfterClick) {
      assert.deepEqual(events, ["tts_started", "physical:stopped"]);
    } else {
      assert.deepEqual(events, ["tts_started", "physical:stopped", "tts_interrupted"]);
      assert.equal(state.phase, "record_ready");
      assert.equal(state.command?.kind, "record");
      assert.equal(state.command?.prompt_level, 0);
    }
  });
}

// ---------------- 开口打断之后那一次录音不旁听(静音收麦) ----------------
//
// 老人在提问声里开口 → 朗读停住、tts_interrupted(voice_activity)→ 屏上请老人
// 从头说。紧接着这条录音里,老人重说之前的那段找词停顿会被 VAD 读成「说完」
// (模拟:700 ms 尾音 + 5 s 停顿,5248 ms 收麦,5760 ms 才开口)。控制器要把
// 「这条录音紧跟在一次开口打断之后」明确交给执行器;题位换了就不再算。

function cueCommand(state: "pending" | "started" = "pending"): NextCommandProjection {
  return {
    ...questionCommand(state),
    command_key: "cmd-cue-controller-0003",
    command_seq: 3,
    attempt_seq: 2,
    prompt_level: 1,
    payload: {
      speech_key: "wk2.01.cue1.unknown",
      speech_text: "它是钓鱼时用的。",
      purpose: "cue",
      response_path: "unknown",
    },
  } as NextCommandProjection;
}

function cueRecordCommand(state: "pending" | "started" = "pending"): NextCommandProjection {
  const base = recordCommand(state) as Extract<NextCommandProjection, { kind: "record" }>;
  return {
    ...base,
    command_key: "cmd-cue-record-controller-0004",
    command_seq: 4,
    attempt_seq: 2,
    prompt_level: 1,
    payload: {
      ...base.payload,
      raw_audio_id: "raw-controller-issued-0002",
      presentation_speech_key: "controller.cue",
      presentation_speech_text: "它是钓鱼时用的。",
      presentation_purpose: "cue",
    },
  };
}

type EndedFact = Awaited<ReturnType<AutopilotSpeechExecutor["start"]>["ended"]>;

/** 每段朗读按给定结局收口;每次开麦记下控制器交给执行器的选项。 */
function interruptionHarness(endings: EndedFact[], queue: Array<NextCommandProjection | null>) {
  const events: string[] = [];
  const acks: AutopilotAck[] = [];
  const startOptions: Array<{ rawAudioId: string; options: unknown }> = [];
  const speech: AutopilotSpeechExecutor = {
    start: () => {
      const ended = endings.shift();
      if (!ended) throw new Error("朗读次数超出预期");
      return {
        started: Promise.resolve({ media_duration_ms: 3_000 }),
        ended: Promise.resolve(ended),
        closed: Promise.resolve(),
        cancel: () => {},
      };
    },
  };
  const recording: AutopilotRecordingExecutor = {
    start: (command, options) => {
      startOptions.push({ rawAudioId: command.payload.raw_audio_id, options });
      return {
        started: Promise.resolve({ mime_type: "audio/webm", channels: 1 }),
        stopped: Promise.resolve({
          stop_reason: "user_done",
          raw_audio_id: command.payload.raw_audio_id,
          receipt_server_seq: 51,
          checksum: CHECKSUM,
          byte_count: 4_096,
          duration_seconds: 6.5,
        }),
        closed: Promise.resolve(),
        cancel: () => {},
      };
    },
  };
  const controller = new PatientAutopilotController({
    sessionId: "S-VOICE-INTERRUPT",
    transport: transportQueue(queue, events, acks),
    speech,
    recording,
    idempotencyKey: fixedAckKey,
  });
  return { controller, acks, startOptions };
}

for (const row of [
  {
    name: "老人开口打断(voice_activity):这次录音不旁听",
    ended: { interrupted: true, media_duration_ms: 700, interrupt_reason: "voice_activity" } as EndedFact,
    ackType: "tts_interrupted",
    expected: true,
  },
  {
    name: "点「现在回答」(answer_now):老人还没开口,照常旁听",
    ended: { interrupted: true, media_duration_ms: 700 } as EndedFact,
    ackType: "tts_interrupted",
    expected: false,
  },
  {
    name: "提问自然播完:照常旁听",
    ended: { media_duration_ms: 3_000 } as EndedFact,
    ackType: "tts_ended",
    expected: false,
  },
]) {
  test(`提问结局决定紧接着那条录音旁不旁听——${row.name}`, async () => {
    const run = interruptionHarness([row.ended], [
      questionCommand(), questionCommand("started"), recordCommand(),
      recordCommand(), recordCommand("started"), null,
    ]);
    const afterSpeech = await run.controller.pollOnce();
    assert.equal(afterSpeech.phase, "record_ready");
    const afterRecord = await run.controller.pollOnce();
    assert.equal(afterRecord.phase, "waiting_server_after_record");
    assert.deepEqual(run.acks.map((ack) => ack.ack_type),
      ["tts_started", row.ackType, "record_started", "record_stopped"]);
    // 控制器每次都显式给出这个判断,不靠执行器默认值。
    assert.deepEqual(run.startOptions, [{
      rawAudioId: "raw-controller-issued-0001",
      options: { afterVoiceInterruption: row.expected },
    }]);
  });
}

test("开口打断只管同一题位那一次录音:下一句线索正常播完,它的录音照常旁听", async () => {
  const run = interruptionHarness([
    { interrupted: true, media_duration_ms: 700, interrupt_reason: "voice_activity" },
    { media_duration_ms: 2_400 },
  ], [
    questionCommand(), questionCommand("started"), recordCommand(),
    recordCommand(), recordCommand("started"), cueCommand(),
    cueCommand(), cueCommand("started"), cueRecordCommand(),
    cueRecordCommand(), cueRecordCommand("started"), null,
  ]);
  for (let turn = 0; turn < 4; turn += 1) await run.controller.pollOnce();
  assert.equal(run.controller.state.phase, "waiting_server_after_record");
  assert.deepEqual(run.startOptions, [
    { rawAudioId: "raw-controller-issued-0001", options: { afterVoiceInterruption: true } },
    { rawAudioId: "raw-controller-issued-0002", options: { afterVoiceInterruption: false } },
  ]);
});

// ---------------- 停播检测事实:两种终态回执都原样带上播放报告的那一份 ----------------
for (const row of [
  {
    name: "自然播完",
    ended: { media_duration_ms: 3_000 } as EndedFact,
    facts: { barge_in_armed: true, barge_in_listened_ms: 1_850 },
    expected: { ack_type: "tts_ended", media_ended: true, media_duration_ms: 3_000,
      barge_in_armed: true, barge_in_listened_ms: 1_850 },
  },
  {
    name: "点「现在回答」时检测还没开始听",
    ended: { interrupted: true, media_duration_ms: 700 } as EndedFact,
    facts: { barge_in_armed: false },
    expected: { ack_type: "tts_interrupted", media_stopped: true, interrupt_reason: "answer_now",
      media_duration_ms: 700, barge_in_armed: false },
  },
  {
    name: "老人开口停播",
    ended: { interrupted: true, media_duration_ms: 700, interrupt_reason: "voice_activity" } as EndedFact,
    facts: { barge_in_armed: true, barge_in_listened_ms: 420 },
    expected: { ack_type: "tts_interrupted", media_stopped: true, interrupt_reason: "voice_activity",
      media_duration_ms: 700, barge_in_armed: true, barge_in_listened_ms: 420 },
  },
  {
    name: "服务端没声明认这两键",
    ended: { media_duration_ms: 3_000 } as EndedFact,
    facts: {},
    expected: { ack_type: "tts_ended", media_ended: true, media_duration_ms: 3_000 },
  },
]) {
  test(`终态回执原样带上播放报告的停播检测事实,且在播放收口之后才取——${row.name}`, async () => {
    const acks: AutopilotAck[] = [];
    let closed = false;
    const readAfterClose: boolean[] = [];
    const controller = new PatientAutopilotController({
      sessionId: "S-BARGE-IN-FACTS",
      transport: transportQueue([questionCommand(), questionCommand("started"), recordCommand()], [], acks),
      speech: { start: () => ({
        started: Promise.resolve({ media_duration_ms: 3_000 }),
        ended: Promise.resolve(row.ended),
        closed: Promise.resolve().then(() => { closed = true; }),
        bargeInFacts: () => { readAfterClose.push(closed); return row.facts; },
        cancel: () => {},
      }) },
      recording: { start: () => { throw new Error("没有录音命令就不能开麦"); } },
      idempotencyKey: fixedAckKey,
    });
    await controller.pollOnce();
    const terminal = acks.find((ack) => ack.ack_type === row.expected.ack_type);
    assert.ok(terminal, JSON.stringify(acks.map((ack) => ack.ack_type)));
    const {
      idempotency_key: _key, control_generation: _control, runner_generation: _runner,
      command_revision: _revision, device_event_seq: _seq, ...facts
    } = terminal;
    assert.deepEqual(facts, row.expected);
    assert.deepEqual(readAfterClose, [true], "播放收口之后取一次,检测已关、定值不再变");
  });
}
