import assert from "node:assert/strict";
import test from "node:test";
import {
  checkpointTerminalFailureLatch,
  createAutopilotAckCheckpoint,
  createAutopilotAckEnvelope,
  nextAutopilotAckCheckpoint,
  nextAutopilotAckLatch,
  parseAutopilotAckCheckpoint,
  parseAutopilotAckEnvelope,
  sameAutopilotAckEnvelope,
  seedAutopilotAckCheckpoint,
  type AutopilotAckEnvelope,
} from "./autopilotAckOutbox.ts";
import { buildAutopilotAck, type NextCommandProjection } from "./autopilotProtocol.ts";

const OWNER_KEY = "a".repeat(64);
const SESSION_ID = "S-OUTBOX";

function question(): NextCommandProjection {
  return {
    schema_version: 1,
    command_key: "cmd-outbox-question-0001",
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
    payload: {
      speech_key: "wk2.01.question",
      speech_text: "请说出图片中的物品。",
      purpose: "question",
    },
  };
}

function ttsFailedEnvelope(): AutopilotAckEnvelope {
  const command = question();
  const ack = buildAutopilotAck(
    command, 0, "ack:tts_failed:1:00000000-0000-4000-8000-000000000001",
    { ack_type: "tts_failed", error_code: "audio_playback_failed" },
  );
  return createAutopilotAckEnvelope({ ownerKey: OWNER_KEY, sessionId: SESSION_ID, command, ack, nowMs: 1 });
}

function ttsStartedEnvelope(): AutopilotAckEnvelope {
  const command = question();
  const ack = buildAutopilotAck(
    command, 0, "ack:tts_started:1:00000000-0000-4000-8000-000000000002",
    { ack_type: "tts_started" },
  );
  return createAutopilotAckEnvelope({ ownerKey: OWNER_KEY, sessionId: SESSION_ID, command, ack, nowMs: 1 });
}

test("v1 checkpoint（无 latch 字段）继续可读，且迁移读出的 latch 恒为 null", () => {
  const v1 = {
    schemaVersion: 1,
    ownerKey: OWNER_KEY,
    sessionId: SESSION_ID,
    lastDeviceEventSeq: 3,
    updatedAtMs: 100,
  };
  const parsed = parseAutopilotAckCheckpoint(v1);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(checkpointTerminalFailureLatch(parsed), null);
});

test("v2 checkpoint 往返：latch 完整保留", () => {
  const entry = ttsFailedEnvelope();
  const checkpoint = nextAutopilotAckCheckpoint(entry, 200);
  const roundTripped = parseAutopilotAckCheckpoint(JSON.parse(JSON.stringify(checkpoint)));
  assert.equal(roundTripped.schemaVersion, 2);
  const latch = checkpointTerminalFailureLatch(roundTripped);
  assert.ok(latch);
  assert.equal(latch.commandKey, entry.command.command_key);
  assert.equal(latch.ack.ack_type, "tts_failed");
  assert.equal(latch.ack.device_event_seq, entry.ack.device_event_seq);
});

test("v2 checkpoint 多余字段拒绝", () => {
  const entry = ttsFailedEnvelope();
  const checkpoint = nextAutopilotAckCheckpoint(entry, 200);
  assert.throws(() => parseAutopilotAckCheckpoint({ ...checkpoint, extra: "x" }));
});

test("v2 checkpoint 缺 latch 字段拒绝（v2 必须显式携带，哪怕是 null）", () => {
  const entry = ttsFailedEnvelope();
  const checkpoint = nextAutopilotAckCheckpoint(entry, 200) as Record<string, unknown>;
  const { latch: _latch, ...withoutLatch } = checkpoint;
  assert.throws(() => parseAutopilotAckCheckpoint(withoutLatch));
});

test("latch 的 device_event_seq 必须与 checkpoint.lastDeviceEventSeq 一致，否则拒绝", () => {
  const entry = ttsFailedEnvelope();
  const checkpoint = nextAutopilotAckCheckpoint(entry, 200) as Record<string, unknown>;
  const tampered = { ...checkpoint, lastDeviceEventSeq: (checkpoint.lastDeviceEventSeq as number) + 1 };
  assert.throws(() => parseAutopilotAckCheckpoint(tampered));
});

test("latch 里的 command 与 ack 三元组（generation/revision）对不上时拒绝", () => {
  const entry = ttsFailedEnvelope();
  const checkpoint = nextAutopilotAckCheckpoint(entry, 200) as Record<string, unknown>;
  const latch = checkpoint.latch as Record<string, unknown>;
  const tamperedAck = { ...(latch.ack as Record<string, unknown>), command_revision: 99 };
  const tampered = { ...checkpoint, latch: { ...latch, ack: tamperedAck } };
  assert.throws(() => parseAutopilotAckCheckpoint(tampered));
});

test("latch 里的 ack_type 若不是 tts_failed/record_failed 一律拒绝", () => {
  const startedEntry = ttsStartedEnvelope();
  const checkpoint = createAutopilotAckCheckpoint({
    ownerKey: OWNER_KEY, sessionId: SESSION_ID, lastDeviceEventSeq: startedEntry.ack.device_event_seq,
  }) as Record<string, unknown>;
  const forged = {
    ...checkpoint,
    latch: { commandKey: startedEntry.commandKey, command: startedEntry.command, ack: startedEntry.ack },
  };
  assert.throws(() => parseAutopilotAckCheckpoint(forged));
});

test("跨 owner/session 的 checkpoint 由 blobStore 层拒绝（此处验证字段本身各自合法但不互相校验归属）", () => {
  // parseAutopilotAckCheckpoint 只校验形状；owner/session 与调用方期望值的比对属于
  // blobStore.ts 的调用点职责（autopilotAckSnapshot / stageAutopilotAck 等）。
  const parsed = parseAutopilotAckCheckpoint({
    schemaVersion: 1, ownerKey: OWNER_KEY, sessionId: SESSION_ID, lastDeviceEventSeq: 1, updatedAtMs: 1,
  });
  assert.equal(parsed.ownerKey, OWNER_KEY);
  assert.equal(parsed.sessionId, SESSION_ID);
});

function envelopeAt(
  ownerKey: string, sessionId: string, lastSeq: number,
  facts: Parameters<typeof buildAutopilotAck>[3] = { ack_type: "tts_started" },
): AutopilotAckEnvelope {
  const command = question();
  const ack = buildAutopilotAck(
    command, lastSeq, `ack:${facts.ack_type}:${lastSeq + 1}:00000000-0000-4000-8000-00000000000${lastSeq % 10}`,
    facts);
  return createAutopilotAckEnvelope({ ownerKey, sessionId, command, ack, nowMs: 1 });
}

test("换凭据：新 owner 的种子接在本机同场次全部 checkpoint 与 pending 的最大序号上，latch 不继承", () => {
  const NEW_OWNER = "b".repeat(64);
  const SECOND_OWNER = "c".repeat(64);
  const OTHER_SESSION_OWNER = "d".repeat(64);
  // 旧凭据：3 号是一条已收口的 tts_failed（带 latch），4 号还没收口。
  const latched = nextAutopilotAckCheckpoint(envelopeAt(OWNER_KEY, SESSION_ID, 2, {
    ack_type: "tts_failed", error_code: "audio_playback_failed",
  }), 2);
  const stillPending = envelopeAt(OWNER_KEY, SESSION_ID, 3);
  // 更早的另一张凭据只留下一份迁移读的 v1 checkpoint。
  const legacy = {
    schemaVersion: 1, ownerKey: SECOND_OWNER, sessionId: SESSION_ID,
    lastDeviceEventSeq: 2, updatedAtMs: 1,
  };
  const otherSession = createAutopilotAckCheckpoint({
    ownerKey: OTHER_SESSION_OWNER, sessionId: "S-OUTBOX-OTHER", lastDeviceEventSeq: 40, nowMs: 1,
  });
  const otherSessionPending = envelopeAt(OTHER_SESSION_OWNER, "S-OUTBOX-OTHER", 40);

  const seeded = seedAutopilotAckCheckpoint({
    ownerKey: NEW_OWNER, sessionId: SESSION_ID, nowMs: 9,
    checkpoints: [otherSession, legacy, latched],
    pendings: [otherSessionPending, stillPending],
  });

  assert.deepEqual(seeded, {
    schemaVersion: 2, ownerKey: NEW_OWNER, sessionId: SESSION_ID,
    lastDeviceEventSeq: 4, updatedAtMs: 9, latch: null,
  });
  assert.equal(stillPending.ack.device_event_seq, 4);
  assert.equal(checkpointTerminalFailureLatch(latched)?.ack.device_event_seq, 3);
  // 只有 checkpoint 时同样接上；最大的那份恰好带 latch，种子照样不带。
  const fromCheckpoints = seedAutopilotAckCheckpoint({
    ownerKey: NEW_OWNER, sessionId: SESSION_ID, checkpoints: [legacy, latched], pendings: [],
  });
  assert.equal(fromCheckpoints?.lastDeviceEventSeq, 3);
  assert.equal(checkpointTerminalFailureLatch(fromCheckpoints), null);
});

test("换凭据：没有可接续的序号就不写种子；解析不了的行不参与取最大值", () => {
  const NEW_OWNER = "b".repeat(64);
  const forged = {
    schemaVersion: 2, ownerKey: "e".repeat(64), sessionId: SESSION_ID,
    lastDeviceEventSeq: 99, updatedAtMs: 1, latch: null, extra: true,
  };
  const forgedPending = { ...envelopeAt("e".repeat(64), SESSION_ID, 98), commandKey: "cmd-forged" };
  const otherSession = createAutopilotAckCheckpoint({
    ownerKey: "d".repeat(64), sessionId: "S-OUTBOX-OTHER", lastDeviceEventSeq: 40, nowMs: 1,
  });
  for (const rows of [
    { checkpoints: [], pendings: [] },
    { checkpoints: [otherSession], pendings: [envelopeAt("d".repeat(64), "S-OUTBOX-OTHER", 40)] },
    { checkpoints: [forged, null, "row", 7], pendings: [forgedPending, undefined] },
  ]) {
    assert.equal(seedAutopilotAckCheckpoint({ ownerKey: NEW_OWNER, sessionId: SESSION_ID, ...rows }), null);
  }
  const genuine = createAutopilotAckCheckpoint({
    ownerKey: OWNER_KEY, sessionId: SESSION_ID, lastDeviceEventSeq: 3, nowMs: 1,
  });
  assert.equal(seedAutopilotAckCheckpoint({
    ownerKey: NEW_OWNER, sessionId: SESSION_ID,
    checkpoints: [forged, genuine], pendings: [forgedPending],
  })?.lastDeviceEventSeq, 3);
});

test("nextAutopilotAckLatch：tts_failed/record_failed 落 latch，其余全部清空", () => {
  const failed = ttsFailedEnvelope();
  const latch = nextAutopilotAckLatch(failed);
  assert.ok(latch);
  assert.equal(latch.ack.ack_type, "tts_failed");

  const started = ttsStartedEnvelope();
  assert.equal(nextAutopilotAckLatch(started), null);
});

function startedRecord(): NextCommandProjection {
  return {
    schema_version: 1,
    command_key: "cmd-outbox-record-0002",
    command_seq: 2,
    kind: "record",
    state: "started",
    command_revision: 1,
    control_generation: 1,
    runner_generation: 1,
    item_ref: "itm-0001",
    turn_seq: 1,
    attempt_seq: 1,
    prompt_level: 0,
    payload: {
      raw_audio_id: "raw-outbox-0001",
      turn_ref: "itm-0001#1",
      max_duration_seconds: 15,
      contains_direct_identifier: false,
      presentation_speech_key: "wk2.01.question",
      presentation_speech_text: "请说出图片中的物品。",
      presentation_purpose: "question",
    },
  };
}

test("IndexedDB 里升级前的 record_stopped envelope(无 VAD 两键)照样能重放;新 envelope 带上它们也合法", () => {
  const command = startedRecord();
  const receipt = {
    ack_type: "record_stopped",
    stop_reason: "user_done",
    raw_audio_id: "raw-outbox-0001",
    receipt_server_seq: 12,
    checksum: "c".repeat(64),
    byte_count: 4_096,
    duration_seconds: 3.5,
  } as const;
  const historicalAck = {
    idempotency_key: "ack:record_stopped:5:00000000-0000-4000-8000-000000000005",
    control_generation: 1,
    runner_generation: 1,
    command_revision: 1,
    device_event_seq: 5,
    ...receipt,
  };
  // 结构化克隆读回来的就是这样一份 plain 对象,没有任何新键。
  const stored = JSON.parse(JSON.stringify({
    schemaVersion: 1, ownerKey: OWNER_KEY, sessionId: SESSION_ID,
    commandKey: command.command_key, command, ack: historicalAck, createdAtMs: 7,
  }));
  const replayed = parseAutopilotAckEnvelope(stored);
  assert.deepEqual(replayed.ack, historicalAck);
  assert.equal(sameAutopilotAckEnvelope(stored, replayed), true);

  const current = createAutopilotAckEnvelope({
    ownerKey: OWNER_KEY, sessionId: SESSION_ID, command, nowMs: 7,
    ack: buildAutopilotAck(command, 4, historicalAck.idempotency_key, {
      ...receipt, vad_armed: true, vad_voiced_ms: 1_280,
    }),
  });
  assert.deepEqual(parseAutopilotAckEnvelope(JSON.parse(JSON.stringify(current))), current);
  // 多了两个事实就是另一份 envelope:同 key 重放时逐字对齐会把它们区分开。
  assert.equal(sameAutopilotAckEnvelope(stored, current), false);
});

test("IndexedDB 里升级前的 tts_ended / tts_interrupted envelope(无停播检测两键)照样能重放;新 envelope 带上它们也合法", () => {
  const command = { ...question(), state: "started", command_revision: 1 } as NextCommandProjection;
  for (const [ackType, facts] of [
    ["tts_ended", { media_ended: true, media_duration_ms: 3_440 }],
    ["tts_interrupted", { media_stopped: true, interrupt_reason: "answer_now", media_duration_ms: 700 }],
  ] as const) {
    const historicalAck = {
      idempotency_key: `ack:${ackType}:2:00000000-0000-4000-8000-000000000002`,
      control_generation: 1,
      runner_generation: 1,
      command_revision: 1,
      device_event_seq: 2,
      ack_type: ackType,
      ...facts,
    };
    // 结构化克隆读回来的就是这样一份 plain 对象,没有任何新键。
    const stored = JSON.parse(JSON.stringify({
      schemaVersion: 1, ownerKey: OWNER_KEY, sessionId: SESSION_ID,
      commandKey: command.command_key, command, ack: historicalAck, createdAtMs: 7,
    }));
    const replayed = parseAutopilotAckEnvelope(stored);
    assert.deepEqual(replayed.ack, historicalAck);
    assert.equal(sameAutopilotAckEnvelope(stored, replayed), true);
    assert.equal(JSON.stringify(replayed.ack), JSON.stringify(historicalAck), "重放逐字节不变");

    const current = createAutopilotAckEnvelope({
      ownerKey: OWNER_KEY, sessionId: SESSION_ID, command, nowMs: 7,
      ack: buildAutopilotAck(command, 1, historicalAck.idempotency_key, {
        ack_type: ackType, ...facts, barge_in_armed: true, barge_in_listened_ms: 1_850,
      } as Parameters<typeof buildAutopilotAck>[3]),
    });
    assert.deepEqual(parseAutopilotAckEnvelope(JSON.parse(JSON.stringify(current))), current);
    assert.equal(sameAutopilotAckEnvelope(stored, current), false);
  }
});
