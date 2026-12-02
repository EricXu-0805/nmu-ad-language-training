import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  captureIdentityIsNewer,
  capturePhaseMatches,
  createStopLatch,
  finalizeCaptureThenNotify,
  sameCaptureIdentity,
  type LocalAutopilotCaptureEvent,
  type LocalAutopilotCaptureIdentity,
  type LocalAutopilotCapturePhase,
} from "./autopilotCapturePresentation.ts";
import {
  BrowserAutopilotRecordingExecutor,
  finishExactCapture,
  stageAndFinishExactCapture,
  type AutopilotCaptureBootstrapPorts,
  type ExactCaptureUploadPorts,
} from "./autopilotRecordingExecutor.ts";
import { ApiError } from "../apiResponse.ts";
import { attachAutopilotStopReason, createAudioOutboxEntry, type AudioOutboxEntry } from "../audio/audioOutbox.ts";
import { sha256Blob } from "../audio/audioUploadReceipt.ts";
import { AutopilotMediaError } from "./autopilotMediaError.ts";
import { PRE_START_BUDGET_MS } from "./autopilotCaptureWindow.ts";
import { FOREIGN_DRAIN_SOFT_BUDGET_MS } from "./autopilotRecordingExecutor.ts";
import type { AudioDeviceLease } from "../audio/audioDeviceLease.ts";
import type { RecordingAuthorization } from "./recordingAuthorization.ts";
import type { AutopilotRecoverySnapshot } from "./autopilotRecordingRecovery.ts";
import type { NextCommandProjection } from "./autopilotProtocol.ts";
import type { VoiceActivityObservation } from "./autopilotBrowserVoiceActivity.ts";
import {
  DEFAULT_VOICE_ACTIVITY_WINDOWS,
  type VoiceActivityWindows,
} from "./autopilotVoiceActivity.ts";

const SESSION = "S-CAPTURE-01";
const COMMAND = "cmd-record-persist-0001";
const IDENTITY = {
  sessionId: SESSION,
  commandKey: COMMAND,
  ownerGeneration: 3,
  captureGeneration: 1,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function phase(stopReason: "user_done" | "max_duration" | "silence"): LocalAutopilotCapturePhase {
  return { ...IDENTITY, stopReason, phase: "persisting" };
}

const OK = () => {};

for (const stopReason of ["max_duration", "user_done", "silence"] as const) {
  test(`${stopReason} 收麦：stop 真正 resolve 之前不得报告"已收音"`, async () => {
    const gate = deferred<{ blob: { size: number } }>();
    const seen: LocalAutopilotCapturePhase[] = [];

    const pending = finalizeCaptureThenNotify(
      () => gate.promise, OK, phase(stopReason), (event) => { seen.push(event); });

    // The microphone is still physically open here: nothing may be announced.
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(seen, []);

    const recording = { blob: { size: 128 } };
    gate.resolve(recording);
    const returned = await pending;

    // Exactly one event, carrying the identity the UI matches on.
    assert.deepEqual(seen, [{ ...IDENTITY, stopReason, phase: "persisting" }]);
    // The recording itself is passed through untouched.
    assert.equal(returned, recording);
  });
}

test("合法录音：事件在两项校验之后、staging 之前恰好发生一次", async () => {
  const order: string[] = [];
  const recording = { blob: { size: 96 } };

  const returned = await finalizeCaptureThenNotify(
    async () => { order.push("stop"); return recording; },
    () => { order.push("validate"); },
    phase("user_done"),
    () => { order.push("observe"); },
  );
  // 生产链在本 helper 返回之后才 stage：把它记在这里，顺序即可读。
  order.push("stage");

  assert.deepEqual(order, ["stop", "validate", "observe", "stage"]);
  assert.equal(returned, recording);
});

test("observer 抛错是纯 UI 信号失败，不得改变采集结果", async () => {
  const recording = { blob: { size: 32 } };
  let called = 0;

  const returned = await finalizeCaptureThenNotify(
    async () => recording,
    OK,
    phase("max_duration"),
    () => { called += 1; throw new Error("UI observer exploded"); },
  );

  assert.equal(called, 1);
  assert.equal(returned, recording);
});

test("stop 失败时不得报告已收音", async () => {
  const seen: LocalAutopilotCapturePhase[] = [];
  await assert.rejects(
    () => finalizeCaptureThenNotify(
      async () => { throw new Error("recorder failed"); },
      OK,
      phase("user_done"),
      (event) => { seen.push(event); }),
    /recorder failed/,
  );
  assert.deepEqual(seen, []);
});

test("空字节录音被判死时不得先写一个不真实的保存态", async () => {
  const seen: LocalAutopilotCapturePhase[] = [];
  await assert.rejects(
    () => finalizeCaptureThenNotify(
      async () => ({ blob: { size: 0 } }),
      (recording) => {
        if (recording.blob.size <= 0) throw new Error("录音没有产生可持久化字节");
      },
      phase("user_done"),
      (event) => { seen.push(event); }),
    /录音没有产生可持久化字节/,
  );
  assert.deepEqual(seen, []);
});

test("超过命令时限的录音同样不得先报告已收音", async () => {
  const seen: LocalAutopilotCapturePhase[] = [];
  await assert.rejects(
    () => finalizeCaptureThenNotify(
      async () => ({ blob: { size: 4096 }, durationSeconds: 99 }),
      () => { throw new Error("录音时长超过命令上限"); },
      phase("max_duration"),
      (event) => { seen.push(event); }),
    /录音时长超过命令上限/,
  );
  assert.deepEqual(seen, []);
});

test("没有 observer 时也照常返回录音", async () => {
  const recording = { blob: { size: 16 } };
  assert.equal(
    await finalizeCaptureThenNotify(async () => recording, OK, phase("user_done")),
    recording,
  );
});

test("停止闩门：user_done 先到，迟到的 max_duration 既不改写也不重复 resolve", async () => {
  const latch = createStopLatch<"user_done" | "max_duration">();
  const settled: string[] = [];
  const waiting = latch.wait().then((reason) => { settled.push(reason); return reason; });

  assert.equal(latch.signal("user_done"), true);
  // 迟到的上限定时器：既不能改写胜者，也不能让等待方第二次结算。
  assert.equal(latch.signal("max_duration"), false);
  assert.equal(latch.signal("user_done"), false);

  assert.equal(await waiting, "user_done");
  assert.deepEqual(settled, ["user_done"]);
  assert.equal(latch.reason, "user_done");
  // 闩门已定后再 wait 仍拿到同一个胜者，不会挂住。
  assert.equal(await latch.wait(), "user_done");
});

test("停止闩门：max_duration 先到，重复 user_done 不得夺回", async () => {
  const latch = createStopLatch<"user_done" | "max_duration">();
  assert.equal(latch.signal("max_duration"), true);
  assert.equal(latch.signal("user_done"), false);
  assert.equal(latch.signal("user_done"), false);
  assert.equal(latch.reason, "max_duration");
  assert.equal(await latch.wait(), "max_duration");
});

test("停止闩门：未发信号前 wait 不结算", async () => {
  const latch = createStopLatch<"user_done" | "max_duration">();
  let settled = false;
  void latch.wait().then(() => { settled = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(latch.reason, null);
});

test("身份匹配同时比对 session 与 command，旧事件一律不认", () => {
  const current = phase("user_done");
  assert.equal(capturePhaseMatches(current, SESSION, COMMAND), true);
  assert.equal(capturePhaseMatches(current, "S-OTHER", COMMAND), false);
  assert.equal(capturePhaseMatches(current, SESSION, "cmd-record-persist-0002"), false);
  assert.equal(capturePhaseMatches(null, SESSION, COMMAND), false);
  assert.equal(capturePhaseMatches(current, null, COMMAND), false);
  assert.equal(capturePhaseMatches(current, SESSION, undefined), false);
});

test("四段身份：只有全等的 clear 才算同一次捕获，旧代际一律不认", () => {
  assert.equal(sameCaptureIdentity(IDENTITY, { ...IDENTITY }), true);
  for (const drift of [
    { sessionId: "S-OTHER" },
    { commandKey: "cmd-record-persist-0002" },
    { ownerGeneration: 2 },
    { captureGeneration: 2 },
  ]) {
    assert.equal(sameCaptureIdentity(IDENTITY, { ...IDENTITY, ...drift }), false);
  }
  assert.equal(sameCaptureIdentity(null, IDENTITY), false);
  assert.equal(sameCaptureIdentity(IDENTITY, undefined), false);
});

test("迟到事件不得覆盖新捕获：新 owner 赢，旧 owner 与旧 capture 一律丢弃", () => {
  assert.equal(captureIdentityIsNewer(IDENTITY, null), true);
  assert.equal(captureIdentityIsNewer(IDENTITY, IDENTITY), true);
  assert.equal(captureIdentityIsNewer(
    { ...IDENTITY, captureGeneration: 2 }, IDENTITY), true);
  assert.equal(captureIdentityIsNewer(
    { ...IDENTITY, captureGeneration: 0 }, IDENTITY), false);
  assert.equal(captureIdentityIsNewer(
    { ...IDENTITY, ownerGeneration: 4, captureGeneration: 0 }, IDENTITY), true);
  assert.equal(captureIdentityIsNewer(
    { ...IDENTITY, ownerGeneration: 2, captureGeneration: 99 }, IDENTITY), false);
});

function recordCommand(): NextCommandProjection {
  return {
    schema_version: 1,
    command_key: COMMAND,
    command_seq: 2,
    kind: "record",
    state: "pending",
    command_revision: 0,
    control_generation: 1,
    runner_generation: 1,
    item_ref: "itm-0001",
    turn_seq: 1,
    attempt_seq: 1,
    prompt_level: 0,
    payload: {
      raw_audio_id: "raw-capture-persist-0001",
      turn_ref: "itm-0001#1",
      max_duration_seconds: 15,
      contains_direct_identifier: false,
      presentation_speech_key: "wk2.01.question",
      presentation_speech_text: "请说出图片中的物品。",
      presentation_purpose: "question",
    },
  };
}

/** 本文件自己的 track 替身：逐条可计数，不依赖任何别处的测试文件。 */
interface TrackDouble { stopped: number; stop(): void }

function track(): TrackDouble {
  const row: TrackDouble = { stopped: 0, stop() { row.stopped += 1; } };
  return row;
}

/**
 * 记下并原样还原被替身覆盖过的全局描述符。
 *
 * 不还原的话，装过替身的测试会把 navigator/MediaRecorder 留给后面的测试，
 * 谁先跑谁赢——那种绿是假的。
 */
function restoreGlobals(names: readonly string[]): () => void {
  const saved = names.map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  };
}

test("页面已隐藏时连 capture 都不造：零 getUserMedia、零代际推进", (context) => {
  context.after(restoreGlobals(["navigator"]));
  let mediaRequests = 0;
  Object.defineProperty(globalThis, "navigator", {
    value: {
      mediaDevices: {
        getUserMedia: async () => { mediaRequests += 1; throw new Error("不应请求麦克风"); },
      },
    },
    configurable: true,
    writable: true,
  });
  const seen: unknown[] = [];
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 7,
    isForeground: () => false,
    observe: (event) => { seen.push(event); },
  });

  assert.throws(() => executor.start(recordCommand() as never), /离开前台/);
  assert.equal(mediaRequests, 0);
  assert.deepEqual(seen, []);
});

test("每次开麦推进 captureGeneration，同一 owner 内不复用身份", () => {
  const created: Array<{ ownerGeneration: number; captureGeneration: number }> = [];
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 9,
    isForeground: () => true,
    // 观察者在 run() 的第一次异步失败里就会收到 cleared，足以读出身份。
    observe: (event) => { created.push(event); },
  });
  // 造两次捕获；它们的异步 run() 会各自失败（本测试没有装设备双),
  // 这里只断言身份分配，不断言那条链的结果。
  const first = executor.start(recordCommand() as never);
  const second = executor.start(recordCommand() as never);
  first.stopped.catch(() => {});
  first.started.catch(() => {});
  second.stopped.catch(() => {});
  second.started.catch(() => {});

  assert.notEqual(first, second);
  assert.equal((first as { locallyStarted: boolean }).locallyStarted, false);
});

// ---------------- 持久化链：合法 entry + 真实 Blob，逐阶段行为 ----------------

type ExactRecordCommand = Parameters<typeof finishExactCapture>[0];

/** 冻结的七个持久化边界，顺序就是生产链的顺序。 */
type UploadStage =
  | "stageOutbox" | "createAudio" | "putOutbox:registered" | "uploadAudioBlob"
  | "putOutbox:uploaded" | "putAudioSaved" | "putOutbox:receipt";

const UPLOAD_STAGES: readonly UploadStage[] = [
  "stageOutbox", "createAudio", "putOutbox:registered", "uploadAudioBlob",
  "putOutbox:uploaded", "putAudioSaved", "putOutbox:receipt",
];

function exactRecordCommand(): ExactRecordCommand {
  return recordCommand() as never as ExactRecordCommand;
}

function recordingBlob(): Blob {
  return new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
}

/** 生产构造器产出的合法 outbox 条目，不是手搓的、过不了 schema 的那种。 */
function validOutboxEntry(blob: Blob) {
  return attachAutopilotStopReason(createAudioOutboxEntry({
    rawAudioId: "raw-capture-persist-0001",
    sessionId: SESSION,
    turnKey: "itm-0001#1",
    containsDirectIdentifier: false,
    durationSeconds: 3,
    blob,
  }), "user_done");
}

/**
 * 逐阶段可注入的上传端口。每一阶段先记账再决定抛不抛，所以"失败的那一步就是
 * 最后一步"这条断言不会被记账顺序糊弄过去。
 */
function uploadPorts(calls: UploadStage[], failAt: UploadStage | null): ExactCaptureUploadPorts {
  let putOutboxSeen = 0;
  const record = (stage: UploadStage) => {
    calls.push(stage);
    if (stage === failAt) throw new Error(`阶段失败:${stage}`);
  };
  return {
    stageOutbox: async () => { record("stageOutbox"); },
    createAudio: async (body) => {
      record("createAudio");
      return { raw_audio_id: body.raw_audio_id, registered: true };
    },
    uploadAudioBlob: async (rawAudioId, blob) => {
      record("uploadAudioBlob");
      return {
        raw_audio_id: rawAudioId,
        bytes: blob.size,
        checksum: await sha256Blob(blob),
        format: "audio/webm",
      };
    },
    putAudioSaved: async (payload) => {
      record("putAudioSaved");
      const row = payload as { rawAudioId: string };
      return {
        seq: 4,
        audioReceipt: { serverSeq: 77, rawAudioId: row.rawAudioId, idempotent: false },
      };
    },
    putOutbox: async () => {
      putOutboxSeen += 1;
      record(putOutboxSeen === 1 ? "putOutbox:registered"
        : putOutboxSeen === 2 ? "putOutbox:uploaded" : "putOutbox:receipt");
    },
  };
}

test("fresh capture：stage → register → upload → audioSaved 顺序 exact，成功返回服务器收据事实", async () => {
  const calls: UploadStage[] = [];
  const blob = recordingBlob();
  const completed = await stageAndFinishExactCapture(
    exactRecordCommand(), validOutboxEntry(blob), blob, uploadPorts(calls, null));

  assert.deepEqual(calls, [...UPLOAD_STAGES]);
  assert.deepEqual(completed.facts, {
    stop_reason: "user_done",
    raw_audio_id: "raw-capture-persist-0001",
    receipt_server_seq: 77,
    checksum: await sha256Blob(blob),
    byte_count: 4,
    duration_seconds: 3,
  });
});

test("上传链的每一个阶段都可以单独注入失败，且失败前不推进到下一阶段", async () => {
  for (const [index, stage] of UPLOAD_STAGES.entries()) {
    const calls: UploadStage[] = [];
    const blob = recordingBlob();

    await assert.rejects(() => stageAndFinishExactCapture(
      exactRecordCommand(), validOutboxEntry(blob), blob, uploadPorts(calls, stage)));

    // 失败的那一步就是最后一步：它之后的阶段一次都没被调用。
    assert.deepEqual(calls, UPLOAD_STAGES.slice(0, index + 1));
  }
});

test("刷新恢复不得 restage：finishExactCapture 自己零 stageOutbox", async () => {
  const calls: UploadStage[] = [];
  const blob = recordingBlob();
  await finishExactCapture(
    exactRecordCommand(), validOutboxEntry(blob), blob, uploadPorts(calls, null));

  assert.equal(calls.includes("stageOutbox"), false);
  assert.deepEqual(calls, UPLOAD_STAGES.slice(1));
  // supplemental：生产恢复依赖走的就是这一条，不是 fresh 专用的合并 helper。
  // 框定必须从**导出声明**开始。从第一处文字提及切起会把上面 helper 文档注释里
  // 那句 `browserAutopilotRecoveryDependencies.finish 因此继续直接调…` 也框进来，
  // 于是切片里混进 `stageAndFinishExactCapture` 的声明，变成一次假阳性。
  const source = readFileSync(
    new URL("./autopilotRecordingExecutor.ts", import.meta.url), "utf8");
  const declaration = "export const browserAutopilotRecoveryDependencies";
  const declaredAt = source.indexOf(declaration);
  assert.ok(declaredAt >= 0, "恢复依赖必须是一个导出的具名对象");
  const recovery = source.slice(declaredAt);
  assert.match(recovery, /finishExactCapture\(command, entry, blob\)/);
  assert.doesNotMatch(recovery, /stageAndFinishExactCapture/);
});

test("辅助断言：生产采集链确实走的是这两个共享 helper", () => {
  // 顺序与闩门语义由上面的行为测试证明；这里只钉住"生产真的在用它们"，
  // 不承担主要证据。
  const source = readFileSync(
    new URL("./autopilotRecordingExecutor.ts", import.meta.url), "utf8");
  assert.match(source, /finalizeCaptureThenNotify\(/);
  assert.match(source, /createStopLatch</);
  assert.doesNotMatch(source, /private requestedStop/);
  // 两阶段的硬约束：prepare 之后才允许 startPrepared，且第二次授权排在它前面。
  assert.match(source, /this\.recorder\.prepare\(\)/);
  assert.match(source, /this\.recorder\.startPrepared\(\)/);
  assert.ok(
    source.indexOf("admitCaptureBeforeDeadline") < source.indexOf("startPrepared()"),
    "第二次授权必须排在 startPrepared 之前",
  );
});

// ---------------- Node 直接 import / 单一绝对预算 / 迟到租约 / onstart 交接 ----------------

async function flushMicrotasks(turns = 40): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

interface Clock { now(): number; set(value: number): void }

function clockDouble(startMs = 1_000): Clock {
  let nowMs = startMs;
  return { now: () => nowMs, set: (value: number) => { nowMs = value; } };
}

interface LeaseDouble {
  lease: AudioDeviceLease;
  releases: number;
  settleReleased(): void;
}

function leaseDouble(options: { releaseThrows?: boolean; manualRelease?: boolean } = {}): LeaseDouble {
  let acknowledge!: () => void;
  const released = new Promise<void>((resolve) => { acknowledge = resolve; });
  const row: LeaseDouble = {
    releases: 0,
    settleReleased: () => acknowledge(),
    lease: {
      release() {
        row.releases += 1;
        if (!options.manualRelease) acknowledge();
        if (options.releaseThrows) throw new Error("Web Lock 释放失败");
      },
      released,
    },
  };
  return row;
}

const EMPTY_SNAPSHOT: AutopilotRecoverySnapshot = {
  entries: [], legacyOrphans: [], invalidBlobKeyCount: 0,
};
const AUTHORIZED: RecordingAuthorization = {
  allowed: true, runtime_status: "active", is_simulation: true,
};

/** 可控时钟 + 可控定时器 + 可注入 lease/snapshot/authorize 的 pre-start 端口。 */
function bootstrapHarness(clock: Clock, overrides: {
  acquireLease?: (signal: AbortSignal) => Promise<AudioDeviceLease>;
  recoverySnapshot?: () => Promise<AutopilotRecoverySnapshot>;
  readBlob?: (rawAudioId: string) => Promise<Blob | null | undefined>;
  drainForeignOutbox?: (currentSessionId: string, entries: AudioOutboxEntry[]) => Promise<void>;
  authorize?: (call: number, signal: AbortSignal) => Promise<RecordingAuthorization>;
  /** 第 N 次 setTimer 同步抛错。作答窗口那次是第 2 次（第 1 次是 pre-start 预算）。 */
  throwOnTimerCall?: number;
  /**
   * 第 N 次 setTimer 拿到的那个 handle：它**每一次** clear 都失败。
   *
   * 按武装序号而不是 clear 调用序号注入，测试才能提前指名那条定时器；持久失败
   * 才能表达"同一个 handle 被清了两次都没清掉"，只失败一次是另一回事。
   */
  failClearForArm?: number;
  /**
   * 「说完没」旁听端口。省略 = 没有 VAD(2026-09-20 之前的行为);"throws" = 挂旁听
   * 时同步抛错;函数 = 自定义(返回采样器把手)。
   */
  observeVoiceActivity?: "throws" | ((
    stream: MediaStream, onTrailingSilence: () => void, windows: VoiceActivityWindows,
  ) => VoiceActivityObservation);
} = {}) {
  const calls: string[] = [];
  const timers = new Map<number, { dueAt: number; callback: () => void }>();
  const armedDelays: number[] = [];
  /** 武装顺序 → handle，测试据此指名 pre-start(第1个) 与作答窗口(第2个)。 */
  const armedHandles: number[] = [];
  /** 每一次 clear 尝试，含失败的那些，按发生顺序。 */
  const clearAttempts: number[] = [];
  /** 真正烧掉过的定时器，按发生顺序。 */
  const fired: number[] = [];
  let nextHandle = 1;
  let authorizeCalls = 0;
  let timerCalls = 0;
  let failingHandle: number | null = null;

  const ports: AutopilotCaptureBootstrapPorts = {
    now: () => clock.now(),
    setTimer: (callback, delayMs) => {
      timerCalls += 1;
      if (overrides.throwOnTimerCall === timerCalls) {
        throw new Error("定时器端口不可用");
      }
      armedDelays.push(delayMs);
      const handle = nextHandle;
      nextHandle += 1;
      armedHandles.push(handle);
      if (overrides.failClearForArm === armedHandles.length) failingHandle = handle;
      timers.set(handle, { dueAt: clock.now() + delayMs, callback });
      return handle;
    },
    clearTimer: (handle) => {
      clearAttempts.push(handle);
      // 失败必须发生在删除**之前**：否则就是"已经清掉了再抛"，那条 oracle 会
      // 变成假的——定时器其实已经不在了，却假装它还悬着。
      if (handle === failingHandle) throw new Error("定时器清除端口不可用");
      timers.delete(handle);
    },
    acquireLease: (signal) => {
      calls.push("acquireLease");
      return overrides.acquireLease?.(signal) ?? Promise.resolve(leaseDouble().lease);
    },
    recoverySnapshot: () => {
      calls.push("recoverySnapshot");
      return overrides.recoverySnapshot?.() ?? Promise.resolve(EMPTY_SNAPSHOT);
    },
    readBlob: (rawAudioId) => overrides.readBlob?.(rawAudioId) ?? Promise.resolve(recordingBlob()),
    ...(overrides.drainForeignOutbox ? {
      drainForeignOutbox: (currentSessionId: string, entries: AudioOutboxEntry[]) => {
        calls.push(`drainForeignOutbox:${entries.length}`);
        return overrides.drainForeignOutbox!(currentSessionId, entries);
      },
    } : {}),
    authorize: (_sessionId, _commandKey, signal) => {
      authorizeCalls += 1;
      calls.push(`authorize:${authorizeCalls}`);
      return overrides.authorize?.(authorizeCalls, signal) ?? Promise.resolve(AUTHORIZED);
    },
    ...(overrides.observeVoiceActivity ? {
      observeVoiceActivity: (
        stream: MediaStream, onTrailingSilence: () => void, windows: VoiceActivityWindows,
      ) => {
        calls.push("observeVoiceActivity");
        if (overrides.observeVoiceActivity === "throws") throw new Error("AudioContext 不可用");
        return overrides.observeVoiceActivity!(stream, onTrailingSilence, windows);
      },
    } : {}),
  };

  const fireDue = () => {
    for (const [handle, timer] of [...timers]) {
      if (timer.dueAt <= clock.now()) {
        timers.delete(handle);
        fired.push(handle);
        timer.callback();
      }
    }
  };

  return {
    ports,
    calls,
    armedDelays,
    armedHandles,
    clearAttempts,
    fired,
    /** 这个 handle 到底还挂着没有——"没清掉"必须能被直接看见。 */
    isPending(handle: number) { return timers.has(handle); },
    clearAttemptsFor(handle: number) {
      return clearAttempts.filter((row) => row === handle).length;
    },
    firesFor(handle: number) {
      return fired.filter((row) => row === handle).length;
    },
    get pendingTimers() { return timers.size; },
    advance(ms: number) {
      clock.set(clock.now() + ms);
      fireDue();
    },
  };
}

interface DeviceDouble {
  starts: number;
  stops: number;
  state: string;
  mimeType: string;
  fireStart(): void;
  fireStop(): void;
  pushData(bytes: number): void;
}

/** 可控的 getUserMedia / MediaRecorder / performance.now，事件全部手动触发。 */
function installDeviceDoubles(clock: Clock, options: {
  mimeType?: string;
  /** getUserMedia 悬在权限弹窗上，直到 openUserMedia() 才交出流。 */
  gateUserMedia?: boolean;
} = {}) {
  const tracks = [track(), track()];
  const devices: DeviceDouble[] = [];
  const previousNow = performance.now;
  const restoreOverwritten = restoreGlobals(["navigator", "MediaRecorder"]);
  let userMediaCalls = 0;
  let releaseUserMedia: (() => void) | null = null;
  const userMediaGate = new Promise<void>((resolve) => { releaseUserMedia = resolve; });

  class FakeMediaRecorder {
    state = "inactive";
    mimeType = options.mimeType ?? "audio/webm";
    starts = 0;
    stops = 0;
    onstart: (() => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;

    constructor() { devices.push(this as unknown as DeviceDouble); }

    static isTypeSupported(): boolean { return true; }

    fireStart(): void { this.onstart?.(); }
    fireStop(): void { this.onstop?.(); }
    pushData(bytes: number): void {
      this.ondataavailable?.({
        data: new Blob([new Uint8Array(bytes)], { type: this.mimeType }),
      });
    }

    start(): void { this.starts += 1; this.state = "recording"; }
    stop(): void { this.stops += 1; this.state = "inactive"; }
  }

  performance.now = () => clock.now();
  Object.defineProperty(globalThis, "navigator", {
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          userMediaCalls += 1;
          if (options.gateUserMedia) await userMediaGate;
          return { getTracks: () => tracks } as unknown as MediaStream;
        },
      },
    },
    configurable: true,
    writable: true,
  });
  (globalThis as Record<string, unknown>).MediaRecorder = FakeMediaRecorder;

  return {
    tracks,
    devices,
    get userMediaCalls() { return userMediaCalls; },
    /** 让悬着的 getUserMedia 现在才交出流。 */
    openUserMedia() { releaseUserMedia?.(); },
    restore() {
      performance.now = previousNow;
      restoreOverwritten();
    },
  };
}

async function pumpUntil(predicate: () => boolean, turns = 400): Promise<void> {
  for (let turn = 0; turn < turns && !predicate(); turn += 1) await Promise.resolve();
}

type TestCapture = ReturnType<BrowserAutopilotRecordingExecutor["start"]> & {
  interrupt(): "before_start" | "after_start" | "too_late" | "already_interrupted";
  requestStop(reason?: "user_done"): void;
};

test("Node 直接 import：模块作用域零 api.ts / 浏览器依赖加载链", async () => {
  // 主证据是行为本身：这份测试文件在没有 DOM、没有 localStorage 的 Node 里
  // 顶层 import 了生产执行器。R1 baseline 在这一步就会因为 api.ts 模块作用域读
  // localStorage 而让整份文件加载失败。
  const module = await import("./autopilotRecordingExecutor.ts");
  assert.equal(typeof module.stageAndFinishExactCapture, "function");
  assert.equal(typeof module.browserAutopilotCaptureBootstrapPorts, "object");

  // supplemental：钉住那两条链只以 dynamic import 的形式出现在调用体内。
  const source = readFileSync(
    new URL("./autopilotRecordingExecutor.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^import[^\n]*from "\.\.\/api\.ts";/m);
  assert.doesNotMatch(source, /^import[^\n]*autopilotBrowserMediaDependencies\.ts";/m);
  assert.match(source, /await import\("\.\.\/api\.ts"\)/);
  assert.match(source, /await import\("\.\/autopilotBrowserMediaDependencies\.ts"\)/);
});

test("绝对预算在第一项 async bootstrap 之前武装：租约悬挂即判死，且 closed 继续等它", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const uploadCalls: UploadStage[] = [];
  const harness = bootstrapHarness(clock, { acquireLease: () => new Promise<never>(() => {}) });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 1,
    isForeground: () => true,
    ports: uploadPorts(uploadCalls, null),
    bootstrap: harness.ports,
  });

  const capture = executor.start(recordCommand() as never);
  capture.stopped.catch(() => {});
  await flushMicrotasks();

  // 定时器先于 acquireLease 的结果存在，而且只有这一个，预算就是 20,000 ms。
  assert.deepEqual(harness.armedDelays, [PRE_START_BUDGET_MS]);
  assert.deepEqual(harness.calls, ["acquireLease"]);

  harness.advance(PRE_START_BUDGET_MS);
  const error = await capture.started.then(() => null, (reason: unknown) => reason);
  assert.equal((error as AutopilotMediaError).errorCode, "device_command_timeout");
  assert.equal((error as AutopilotMediaError).failureStage, "recording_lease");
  // 快照、授权、getUserMedia、stage/upload 一次都没发生。
  assert.deepEqual(harness.calls, ["acquireLease"]);
  assert.equal(devices.userMediaCalls, 0);
  assert.deepEqual(uploadCalls, []);

  // acquisition 还没有结论：closed 必须继续等，绝不能提前宣布麦克风已经关掉。
  let closedSettled = false;
  void capture.closed.then(() => { closedSettled = true; });
  await flushMicrotasks();
  assert.equal(closedSettled, false);
});

test("截止时刻先赢、租约迟到：exact-once release，closed 等到 released 才 settle", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const late = leaseDouble({ manualRelease: true });
  let deliver!: (lease: AudioDeviceLease) => void;
  const acquisition = new Promise<AudioDeviceLease>((resolve) => { deliver = resolve; });
  const harness = bootstrapHarness(clock, { acquireLease: () => acquisition });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 2, isForeground: () => true, bootstrap: harness.ports,
  });

  const capture = executor.start(recordCommand() as never);
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});
  await flushMicrotasks();
  harness.advance(PRE_START_BUDGET_MS);
  await flushMicrotasks();

  let closedSettled = false;
  void capture.closed.then(() => { closedSettled = true; });
  assert.equal(late.releases, 0);

  // 非合作的 acquisition 现在才交出一把真实的锁。
  deliver(late.lease);
  await flushMicrotasks();
  assert.equal(late.releases, 1);
  assert.equal(closedSettled, false);

  late.settleReleased();
  await flushMicrotasks();
  assert.equal(closedSettled, true);
  assert.equal(late.releases, 1);   // 只释放这一次
});

test("迟到租约的 release 抛错：closed 仍然必须等到 released", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const late = leaseDouble({ manualRelease: true, releaseThrows: true });
  let deliver!: (lease: AudioDeviceLease) => void;
  const acquisition = new Promise<AudioDeviceLease>((resolve) => { deliver = resolve; });
  const harness = bootstrapHarness(clock, { acquireLease: () => acquisition });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 3, isForeground: () => true, bootstrap: harness.ports,
  });

  const capture = executor.start(recordCommand() as never);
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});
  await flushMicrotasks();
  harness.advance(PRE_START_BUDGET_MS);
  deliver(late.lease);
  await flushMicrotasks();

  let closedSettled = false;
  void capture.closed.then(() => { closedSettled = true; });
  await flushMicrotasks();
  assert.equal(late.releases, 1);
  assert.equal(closedSettled, false);

  late.settleReleased();
  await flushMicrotasks();
  assert.equal(closedSettled, true);
});

test("恢复快照悬挂：释放已经拿到的租约后 closed，迟到的快照不触发授权或开麦", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const held = leaseDouble();
  let resolveSnapshot!: (value: AutopilotRecoverySnapshot) => void;
  const harness = bootstrapHarness(clock, {
    acquireLease: async () => held.lease,
    recoverySnapshot: () => new Promise((resolve) => { resolveSnapshot = resolve; }),
  });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 4, isForeground: () => true, bootstrap: harness.ports,
  });

  const capture = executor.start(recordCommand() as never);
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});
  await flushMicrotasks();
  assert.deepEqual(harness.calls, ["acquireLease", "recoverySnapshot"]);

  harness.advance(PRE_START_BUDGET_MS);
  await capture.closed;
  assert.equal(held.releases, 1);

  // 旧快照现在才落地：不得恢复任何续延。
  resolveSnapshot(EMPTY_SNAPSHOT);
  await flushMicrotasks();
  assert.deepEqual(harness.calls, ["acquireLease", "recoverySnapshot"]);
  assert.equal(devices.userMediaCalls, 0);
  assert.equal(devices.devices.length, 0);
});

test("五阶段共用同一条绝对预算：分段耗时累计到 20,000 ms 判死，定时器只武装一次", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const held = leaseDouble();
  const leaseGate = deferred<AudioDeviceLease>();
  const snapshotGate = deferred<AutopilotRecoverySnapshot>();
  const harness = bootstrapHarness(clock, {
    acquireLease: () => leaseGate.promise,
    recoverySnapshot: () => snapshotGate.promise,
    authorize: () => new Promise<never>(() => {}),
  });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 6, isForeground: () => true, bootstrap: harness.ports,
  });

  const capture = executor.start(recordCommand() as never);
  capture.stopped.catch(() => {});
  await flushMicrotasks();

  // 每一段单独看都远没到 20 秒；只有累计才会超。
  harness.advance(8_000);
  leaseGate.resolve(held.lease);
  await flushMicrotasks();
  assert.deepEqual(harness.calls, ["acquireLease", "recoverySnapshot"]);

  harness.advance(8_000);
  snapshotGate.resolve(EMPTY_SNAPSHOT);
  await flushMicrotasks();
  assert.deepEqual(harness.calls, ["acquireLease", "recoverySnapshot", "authorize:1"]);

  harness.advance(8_000);   // 累计 24s：绝对截止时刻在 20s 就该判死
  const error = await capture.started.then(() => null, (reason: unknown) => reason);
  assert.equal((error as AutopilotMediaError).errorCode, "device_command_timeout");
  // 每段各起一个预算的写法会让这里等于 3；共用一条只可能是 1。
  assert.deepEqual(harness.armedDelays, [PRE_START_BUDGET_MS]);
  // 流在授权之前就取到手(不产生字节)；判死把它全关掉，开录指令一次都没下过。
  assert.equal(devices.userMediaCalls, 1);
  await capture.closed;
  for (const row of devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(devices.devices.reduce((total, row) => total + row.starts, 0), 0);
});

/** 把一条采集推进到"真实 onstart 已触发、续延还没恢复"的那一瞬间。 */
async function captureAtRealOnstart(
  context: { after(fn: () => void): void },
  options: {
    ownerGeneration?: number;
    uploadFailAt?: UploadStage | null;
    throwOnTimerCall?: number;
    failClearForArm?: number;
    observeVoiceActivity?: Parameters<typeof bootstrapHarness>[1]["observeVoiceActivity"];
    /**
     * 开麦那一刻语音设置缓存的样子。省略 = 读到过设置、服务器开着 VAD、默认 3000/4500;
     * null = 还没成功读到过(或最近一次读失败);{ windows: null } = 读到了,服务器关了 VAD。
     */
    voiceSettings?: { windows: VoiceActivityWindows | null } | null;
    afterVoiceInterruption?: boolean;
  } = {},
) {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const held = leaseDouble();
  const uploadCalls: UploadStage[] = [];
  const events: Array<{ phase: string; stopReason?: string }> = [];
  const harness = bootstrapHarness(clock, {
    acquireLease: async () => held.lease,
    throwOnTimerCall: options.throwOnTimerCall,
    failClearForArm: options.failClearForArm,
    observeVoiceActivity: options.observeVoiceActivity,
  });
  const settings = options.voiceSettings === undefined
    ? { windows: DEFAULT_VOICE_ACTIVITY_WINDOWS } : options.voiceSettings;
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: options.ownerGeneration ?? 7,
    isForeground: () => true,
    observe: (event) => { events.push(event); },
    ports: uploadPorts(uploadCalls, options.uploadFailAt ?? null),
    bootstrap: harness.ports,
    voiceSettings: {
      hasSettings: () => settings !== null,
      vadWindows: () => settings?.windows ?? null,
    },
  });

  const capture = executor.start(
    recordCommand() as never,
    options.afterVoiceInterruption === undefined
      ? undefined : { afterVoiceInterruption: options.afterVoiceInterruption },
  ) as TestCapture;
  capture.stopped.catch(() => {});
  for (let turn = 0; turn < 400 && (devices.devices[0]?.starts ?? 0) === 0; turn += 1) {
    await Promise.resolve();
  }
  const device = devices.devices[0];
  assert.equal(device?.starts, 1, "startPrepared 必须已经同步下达开录指令");
  clock.set(clock.now() + 20);
  return { capture, device, devices, harness, clock, uploadCalls, events, held };
}

for (const denial of [
  { name: "allowed:false", authorize: async (): Promise<RecordingAuthorization> => (
    { allowed: false, runtime_status: "active", is_simulation: true }) },
  { name: "runtime 已暂停", authorize: async (): Promise<RecordingAuthorization> => (
    { allowed: true, runtime_status: "paused", is_simulation: true }) },
  { name: "409 命令已失效", authorize: async (): Promise<RecordingAuthorization> => {
    throw new ApiError(409, "autopilot_command_not_current");
  } },
] as const) {
  test(`唯一一次授权在取流之后被拒(${denial.name})：流已到手也不开录,轨道全部关掉,零 stage/上传`, async (context) => {
    // 复核 2026-09-19:去掉取流前那次授权后,这道门是服务端管开麦的唯一一道;它拒绝时
    // getUserMedia 已经交出了流——必须证明字节零、轨道停、MediaRecorder 一次 start 都没有。
    const clock = clockDouble();
    const devices = installDeviceDoubles(clock);
    context.after(() => devices.restore());
    const held = leaseDouble();
    const uploadCalls: UploadStage[] = [];
    const harness = bootstrapHarness(clock, {
      acquireLease: async () => held.lease,
      authorize: () => denial.authorize(),
    });
    const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
      ownerGeneration: 11,
      isForeground: () => true,
      observe: () => {},
      ports: uploadPorts(uploadCalls, null),
      bootstrap: harness.ports,
    });
    const capture = executor.start(recordCommand() as never) as TestCapture;
    capture.stopped.catch(() => {});
    const error = await capture.started.then(() => null, (e: unknown) => e);
    assert.equal((error as AutopilotMediaError).errorCode, "recording_start_failed");
    assert.equal((error as AutopilotMediaError).failureStage, "recording_authorization");
    await capture.closed;
    assert.equal(devices.userMediaCalls, 1);
    assert.deepEqual(harness.calls, ["acquireLease", "recoverySnapshot", "authorize:1"]);
    assert.deepEqual(devices.tracks.map((row) => row.stopped), [1, 1]);
    assert.equal(devices.devices.reduce((sum, row) => sum + row.starts, 0), 0);
    assert.deepEqual(uploadCalls, []);
    assert.equal(held.releases, 1);
  });
}

test("已有精确失败阶段与错误原因保留，不被录音阶段覆盖", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const cause = new Error("credential changed");
  const original = new AutopilotMediaError("microphone_denied", "既有授权失败", {
    cause, failureStage: "credential_rotated",
  });
  const harness = bootstrapHarness(clock, { authorize: async () => { throw original; } });
  const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 12, isForeground: () => true, bootstrap: harness.ports,
  }).start(recordCommand() as never);
  capture.stopped.catch(() => {});
  const reported = await capture.started.then(() => null, (reason: unknown) => reason);
  assert.equal(reported, original);
  assert.equal((reported as AutopilotMediaError).errorCode, "microphone_denied");
  assert.equal((reported as AutopilotMediaError).failureStage, "credential_rotated");
  assert.equal((reported as AutopilotMediaError).cause, cause);
  await capture.closed;
});

test("补录音阶段只包装既有错误，错误码、文字及原始原因保持可追溯", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const cause = new Error("authorization unavailable");
  const original = new AutopilotMediaError("device_runtime_failed", "原始错误文字", { cause });
  const harness = bootstrapHarness(clock, { authorize: async () => { throw original; } });
  const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 13, isForeground: () => true, bootstrap: harness.ports,
  }).start(recordCommand() as never);
  capture.stopped.catch(() => {});
  const reported = await capture.started.then(() => null, (reason: unknown) => reason) as AutopilotMediaError;
  assert.equal(reported.errorCode, original.errorCode);
  assert.equal(reported.message, original.message);
  assert.equal(reported.failureStage, "recording_authorization");
  assert.equal(reported.cause, original);
  assert.equal((reported.cause as Error).cause, cause);
  await capture.closed;
});

test("真实 onstart 之后、续延恢复之前中断：after_start + exact started，零 listening、零上传", async (context) => {
  const run = await captureAtRealOnstart(context);

  // 同一个同步栈：设备已经真的开录，executor 的 await 续延还没跑。
  run.device.fireStart();
  const disposition = run.capture.interrupt();

  assert.equal(disposition, "after_start");
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  const stopError = await run.capture.stopped.then(() => null, (reason: unknown) => reason);
  assert.equal((stopError as AutopilotMediaError).errorCode, "device_runtime_failed");
  await run.capture.closed;

  assert.equal(run.events.some((event) => event.phase === "listening"), false);
  // 只武装过 pre-start 那一个定时器：作答窗口一次都没起。
  assert.deepEqual(run.harness.armedDelays, [PRE_START_BUDGET_MS]);
  assert.deepEqual(run.uploadCalls, []);
  assert.equal(run.device.stops, 1);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(run.held.releases, 1);
});

test("完整成功采集：listening 与 persisting 之后才走 stage/register/upload/audioSaved", async (context) => {
  const run = await captureAtRealOnstart(context, { ownerGeneration: 8 });
  run.device.fireStart();
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  assert.equal(run.events.at(-1)?.phase, "listening");

  run.device.pushData(4);
  run.clock.set(run.clock.now() + 3_000);
  run.capture.requestStop("user_done");
  await flushMicrotasks();
  run.device.fireStop();

  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
  assert.equal(facts.stop_reason, "user_done");
  assert.equal(facts.receipt_server_seq, 77);
  assert.equal(facts.byte_count, 4);
  assert.equal(facts.duration_seconds, 3);
  assert.equal(run.events.some((event) => event.phase === "persisting"), true);
  assert.equal(run.held.releases, 1);
});

test("真实时长顶穿命令上限：一个字节都不 stage、不上传", async (context) => {
  const run = await captureAtRealOnstart(context, { ownerGeneration: 9 });
  run.device.fireStart();
  await run.capture.started;

  run.device.pushData(4);
  run.clock.set(run.clock.now() + 16_000);   // 这条命令的上限是 15 秒
  run.capture.requestStop("user_done");
  await flushMicrotasks();
  run.device.fireStop();

  const error = await run.capture.stopped.then(() => null, (reason: unknown) => reason);
  assert.equal((error as AutopilotMediaError).errorCode, "recording_runtime_failed");
  assert.deepEqual(run.uploadCalls, []);
  await run.capture.closed;
});

test("被前台闸拒绝的开麦不消耗代际：同一 owner 的前两次合法开麦是 1 与 2", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const identities: Array<{ captureGeneration: number }> = [];
  let foreground = false;
  const harness = bootstrapHarness(clock, {
    acquireLease: () => Promise.reject(new Error("本测试不开麦")),
  });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 12,
    isForeground: () => foreground,
    observe: (event) => { identities.push(event); },
    bootstrap: harness.ports,
  });

  assert.throws(() => executor.start(recordCommand() as never), /离开前台/);
  foreground = true;
  for (const capture of [
    executor.start(recordCommand() as never),
    executor.start(recordCommand() as never),
  ]) {
    capture.started.catch(() => {});
    capture.stopped.catch(() => {});
  }
  await flushMicrotasks();

  assert.deepEqual(identities.map((row) => row.captureGeneration), [1, 2]);
});

test("同一 owner 下 runner 重启换了执行器，代际接着数，新捕获不会被判成旧的（2026-12-01 现场）", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const identities: LocalAutopilotCaptureIdentity[] = [];
  let foreground = true;
  let allocated = 0;
  const shared = {
    ownerGeneration: 12,
    isForeground: () => foreground,
    observe: (event: LocalAutopilotCaptureIdentity) => { identities.push(event); },
    bootstrap: bootstrapHarness(clock, {
      acquireLease: () => Promise.reject(new Error("本测试不开麦")),
    }).ports,
    nextCaptureGeneration: () => ++allocated,
  };
  const quiet = (capture: { started: Promise<unknown>; stopped: Promise<unknown> }) => {
    capture.started.catch(() => {});
    capture.stopped.catch(() => {});
  };

  const before = new BrowserAutopilotRecordingExecutor(SESSION, shared);
  quiet(before.start(recordCommand() as never));
  quiet(before.start(recordCommand() as never));
  await flushMicrotasks();
  const lastBeforeRestart = identities.at(-1)!;

  const after = new BrowserAutopilotRecordingExecutor(SESSION, shared);
  foreground = false;
  assert.throws(() => after.start(recordCommand() as never), /离开前台/);
  foreground = true;
  quiet(after.start(recordCommand() as never));
  await flushMicrotasks();
  const firstAfterRestart = identities.at(-1)!;

  assert.deepEqual(
    [...new Set(identities.map((row) => row.captureGeneration))], [1, 2, 3]);
  assert.equal(captureIdentityIsNewer(firstAfterRestart, lastBeforeRestart), true);
});

test("同一 owner 先录 3 条、runner 重启再录 4 条：共享编号时每条都先显示 listening 再显示 persisting", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  // hook 里 observeCapturePhase 的身份过滤（这里只有一条命令，命令 key 过滤恒过）。
  let onScreen: LocalAutopilotCapturePhase | null = null;
  const observe = (event: LocalAutopilotCaptureEvent) => {
    if (event.phase === "cleared") {
      if (sameCaptureIdentity(onScreen, event)) onScreen = null;
    } else if (captureIdentityIsNewer(event, onScreen)) {
      onScreen = event;
    }
  };
  let allocated = 0;
  const harness = bootstrapHarness(clock);
  const runner = () => new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 12, isForeground: () => true, observe,
    ports: uploadPorts([], null), bootstrap: harness.ports,
    nextCaptureGeneration: () => ++allocated,
  });
  const shown: string[] = [];
  const record = async (executor: BrowserAutopilotRecordingExecutor) => {
    const index = devices.devices.length;
    const capture = executor.start(recordCommand() as never) as TestCapture;
    capture.stopped.catch(() => {});
    await pumpUntil(() => (devices.devices[index]?.starts ?? 0) > 0);
    const device = devices.devices[index]!;
    clock.set(clock.now() + 20);
    device.fireStart();
    await capture.started;
    const listening = (onScreen as LocalAutopilotCapturePhase | null)?.phase;
    device.pushData(4);
    clock.set(clock.now() + 3_000);
    capture.requestStop("user_done");
    await flushMicrotasks();
    device.fireStop();
    await capture.stopped;
    await capture.closed;
    shown.push(`${listening}/${(onScreen as LocalAutopilotCapturePhase | null)?.phase}`);
  };

  const beforeRestart = runner();
  for (let n = 0; n < 3; n += 1) await record(beforeRestart);
  const afterRestart = runner();
  for (let n = 0; n < 4; n += 1) await record(afterRestart);

  assert.deepEqual(shown, Array(7).fill("listening/persisting"));
});

// ---------------- 生命周期闸：六段 pre-start 逐段收口 ----------------

type PreStartStage =
  | "lease" | "snapshot" | "prepare" | "authorize" | "onstart";

/**
 * 每一段被卡住时，harness 已经记下的调用序列（prepare/onstart 不经 harness）。
 *
 * 2026-09-17 起 getUserMedia 之前不再有一次授权往返：唯一一次 recording-authorization
 * 紧贴真实开录，prepare 只取流不产生字节。
 */
const STAGE_CALLS: Record<PreStartStage, string[]> = {
  lease: ["acquireLease"],
  snapshot: ["acquireLease", "recoverySnapshot"],
  prepare: ["acquireLease", "recoverySnapshot"],
  authorize: ["acquireLease", "recoverySnapshot", "authorize:1"],
  onstart: ["acquireLease", "recoverySnapshot", "authorize:1"],
};

/**
 * 把一条采集推进到指定的 pre-start 段并卡在那里。
 *
 * 卡住的那一段永不 settle；测试自己决定是让截止时刻先赢，还是 pagehide 先赢，
 * 以及那条迟到的底层操作最后 resolve 还是 reject。
 */
function pendingStageHarness(
  context: { after(fn: () => void): void },
  hangAt: PreStartStage,
  options: { ownerGeneration?: number; failClearForArm?: number } = {},
) {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock, { gateUserMedia: hangAt === "prepare" });
  context.after(() => devices.restore());
  const held = leaseDouble({ manualRelease: true });
  const uploadCalls: UploadStage[] = [];
  const late = {
    lease: deferred<AudioDeviceLease>(),
    snapshot: deferred<AutopilotRecoverySnapshot>(),
    authorize: deferred<RecordingAuthorization>(),
  };
  const harness = bootstrapHarness(clock, {
    acquireLease: () =>
      hangAt === "lease" ? late.lease.promise : Promise.resolve(held.lease),
    recoverySnapshot: () =>
      hangAt === "snapshot" ? late.snapshot.promise : Promise.resolve(EMPTY_SNAPSHOT),
    authorize: (call) => {
      if (call === 1 && hangAt === "authorize") return late.authorize.promise;
      return Promise.resolve(AUTHORIZED);
    },
    failClearForArm: options.failClearForArm,
  });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: options.ownerGeneration ?? 30,
    isForeground: () => true,
    ports: uploadPorts(uploadCalls, null),
    bootstrap: harness.ports,
  });
  const capture = executor.start(recordCommand() as never) as TestCapture;
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});

  const reached = () => {
    if (hangAt === "prepare") return devices.userMediaCalls === 1;
    if (hangAt === "onstart") return (devices.devices[0]?.starts ?? 0) === 1;
    return harness.calls.length === STAGE_CALLS[hangAt].length;
  };
  return {
    clock, devices, held, harness, capture, late, uploadCalls,
    settleAt: () => pumpUntil(reached),
  };
}

// 五段全覆盖：第一条 lifecycle 拒绝必须当场挡住下一段。
for (const [hangAt, failureStage] of [
  ["lease", "recording_lease"],
  ["snapshot", "recording_recovery_snapshot"],
  ["prepare", "recording_microphone_prepare"],
  ["authorize", "recording_authorization"],
  ["onstart", "recording_native_start"],
] as const) {
  test(`pre-start ${hangAt} 超时冻结实际阶段，迟到结束不改写`, async (context) => {
    const run = pendingStageHarness(context, hangAt);
    await run.settleAt();
    run.harness.advance(PRE_START_BUDGET_MS);
    const error = await run.capture.started.then(() => null, (reason: unknown) => reason);
    assert.equal((error as AutopilotMediaError).errorCode, "device_command_timeout");
    assert.equal((error as AutopilotMediaError).failureStage, failureStage);
    const stopError = await run.capture.stopped.then(() => null, (reason: unknown) => reason);
    assert.equal(stopError, error);
    if (hangAt === "lease") run.late.lease.resolve(run.held.lease);
    if (hangAt === "snapshot") run.late.snapshot.resolve(EMPTY_SNAPSHOT);
    if (hangAt === "prepare") run.devices.openUserMedia();
    if (hangAt === "authorize") run.late.authorize.resolve(AUTHORIZED);
    await flushMicrotasks();
    run.held.settleReleased();
    await run.capture.closed;
    assert.equal((error as AutopilotMediaError).failureStage, failureStage);
    assert.deepEqual(run.uploadCalls, []);
  });
}

for (const hangAt of [
  "lease", "snapshot", "prepare", "authorize", "onstart",
] as const) {
  test(`pre-start 第 ${hangAt} 段悬挂时 pagehide：立即判死并挡住下一段`, async (context) => {
    const run = pendingStageHarness(context, hangAt);
    await run.settleAt();
    const callsBefore = [...run.harness.calls];
    const userMediaBefore = run.devices.userMediaCalls;
    assert.deepEqual(callsBefore, STAGE_CALLS[hangAt]);

    // 真实 onstart 还没触发过：五段全部落在 before_start。
    assert.equal(run.capture.interrupt(), "before_start");

    const startError = await run.capture.started.then(() => null, (e: unknown) => e);
    assert.equal((startError as AutopilotMediaError).errorCode, "device_runtime_failed");
    const stopError = await run.capture.stopped.then(() => null, (e: unknown) => e);
    assert.equal((stopError as AutopilotMediaError).errorCode, "device_runtime_failed");

    // 后置闸拦住了下一段：它的 Promise 根本没被创建。
    await flushMicrotasks();
    assert.deepEqual(run.harness.calls, callsBefore);
    assert.equal(run.devices.userMediaCalls, userMediaBefore);
    assert.deepEqual(run.uploadCalls, []);
    // 只有第 5 段之前的段落连 MediaRecorder 都没造出来。
    if (hangAt !== "onstart") {
      assert.equal(
        run.devices.devices.reduce((total, row) => total + row.starts, 0), 0);
    }
  });
}

test("租约悬挂 + pagehide：closed 等 acquisition，迟到的锁 exact-once 释放", async (context) => {
  const run = pendingStageHarness(context, "lease", { ownerGeneration: 31 });
  await run.settleAt();
  run.capture.interrupt();
  await flushMicrotasks();

  let closedSettled = false;
  void run.capture.closed.then(() => { closedSettled = true; });
  const late = leaseDouble({ manualRelease: true });
  await flushMicrotasks();
  assert.equal(closedSettled, false);   // acquisition 还没有结论
  assert.equal(late.releases, 0);

  run.late.lease.resolve(late.lease);
  await flushMicrotasks();
  assert.equal(late.releases, 1);
  assert.equal(closedSettled, false);   // released 还没回来

  late.settleReleased();
  await flushMicrotasks();
  assert.equal(closedSettled, true);
  assert.equal(late.releases, 1);       // 只释放这一次
});

for (const settle of ["resolve", "reject"] as const) {
  test(`恢复快照悬挂 + pagehide：closed 不等它，迟到 ${settle} 零授权零开麦`, async (context) => {
    const run = pendingStageHarness(context, "snapshot", { ownerGeneration: 32 });
    await run.settleAt();
    run.capture.interrupt();

    // 无资源阶段：已知租约释放完就可以 closed，绝不等这条快照。
    run.held.settleReleased();
    await run.capture.closed;
    assert.equal(run.held.releases, 1);

    if (settle === "resolve") run.late.snapshot.resolve(EMPTY_SNAPSHOT);
    else run.late.snapshot.reject(new Error("恢复快照最终失败"));
    await flushMicrotasks();

    assert.deepEqual(run.harness.calls, STAGE_CALLS.snapshot);
    assert.equal(run.devices.userMediaCalls, 0);
    assert.deepEqual(run.uploadCalls, []);
  });
}

for (const settle of ["resolve", "reject"] as const) {
  test(`授权悬挂 + pagehide：已准备的流全关，迟到 ${settle} 零开录`, async (context) => {
    const run = pendingStageHarness(context, "authorize", { ownerGeneration: 34 });
    await run.settleAt();
    assert.equal(run.devices.userMediaCalls, 1);   // 流已经到手，但还没开录

    run.capture.interrupt();
    run.held.settleReleased();
    await run.capture.closed;

    for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
    if (settle === "resolve") run.late.authorize.resolve(AUTHORIZED);
    else run.late.authorize.reject(new Error("授权最终失败"));
    await flushMicrotasks();

    assert.equal(
      run.devices.devices.reduce((total, row) => total + row.starts, 0), 0);
    assert.deepEqual(run.uploadCalls, []);
  });
}

for (const loser of ["deadline", "pagehide"] as const) {
  test(`非合作 getUserMedia 被 ${loser} 判死：closed 等到迟到的流全关才 settle`, async (context) => {
    const run = pendingStageHarness(context, "prepare", { ownerGeneration: 35 });
    await run.settleAt();

    if (loser === "deadline") run.harness.advance(PRE_START_BUDGET_MS);
    else run.capture.interrupt();
    await flushMicrotasks();

    let closedSettled = false;
    void run.capture.closed.then(() => { closedSettled = true; });
    await flushMicrotasks();
    // 流还在路上：closed 必须挂着，已知租约一次都不能放。
    assert.equal(closedSettled, false);
    assert.equal(run.held.releases, 0);
    for (const row of run.devices.tracks) assert.equal(row.stopped, 0);

    run.devices.openUserMedia();          // MediaStream 现在才交付
    await flushMicrotasks();
    for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
    assert.equal(run.held.releases, 1);   // 全关之后才放锁
    assert.equal(closedSettled, false);   // released 还没回来

    run.held.settleReleased();
    await flushMicrotasks();
    assert.equal(closedSettled, true);
    assert.equal(
      run.devices.devices.reduce((total, row) => total + row.starts, 0), 0);
    assert.deepEqual(run.uploadCalls, []);
  });
}

test("真实 onstart 之前 pagehide：before_start，迟到的 onstart 不复活这条捕获", async (context) => {
  const run = pendingStageHarness(context, "onstart", { ownerGeneration: 36 });
  await run.settleAt();
  const device = run.devices.devices[0];

  assert.equal(run.capture.interrupt(), "before_start");
  const startError = await run.capture.started.then(() => null, (e: unknown) => e);
  assert.equal((startError as AutopilotMediaError).errorCode, "device_runtime_failed");
  run.held.settleReleased();
  await run.capture.closed;
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);

  device.fireStart();                     // 设备晚了一步才回调
  await flushMicrotasks();
  assert.equal(run.capture.locallyStarted, false);
  assert.deepEqual(run.uploadCalls, []);
});

test("授权被截止时刻判死：稳定 device_command_timeout，迟到拒绝不改判", async (context) => {
  const run = pendingStageHarness(context, "authorize", { ownerGeneration: 37 });
  await run.settleAt();
  run.harness.advance(PRE_START_BUDGET_MS);

  const error = await run.capture.started.then(() => null, (e: unknown) => e);
  assert.equal((error as AutopilotMediaError).errorCode, "device_command_timeout");

  // 判死之后底层请求才带着传输层错误回来：不得盖掉稳定的超时判定。
  run.late.authorize.reject(new Error("请求已被中止"));
  await flushMicrotasks();
  const stopError = await run.capture.stopped.then(() => null, (e: unknown) => e);
  assert.equal((stopError as AutopilotMediaError).errorCode, "device_command_timeout");
  assert.deepEqual(run.uploadCalls, []);
});

// ---------------- 生命周期中断：定时器清除端口失效仍须 fail closed ----------------

test("pre-start 定时器清不掉：两次 clear 全失败，interrupt 照样收口，句柄真的还挂着", async (context) => {
  // 已经拿到租约、悬在无资源的恢复快照上；pre-start 预算是第 1 个武装的定时器。
  const run = pendingStageHarness(context, "snapshot", {
    ownerGeneration: 40, failClearForArm: 1,
  });
  await run.settleAt();
  const preStart = run.harness.armedHandles[0];
  assert.equal(run.harness.isPending(preStart), true);

  // 端口坏了，但 interrupt() 必须同步返回判据、绝不外抛。
  let disposition: string | null = null;
  assert.doesNotThrow(() => { disposition = run.capture.interrupt(); });
  assert.equal(disposition, "before_start");

  const startError = await run.capture.started.then(() => null, (e: unknown) => e);
  assert.equal((startError as AutopilotMediaError).errorCode, "device_runtime_failed");
  const stopError = await run.capture.stopped.then(() => null, (e: unknown) => e);
  assert.equal((stopError as AutopilotMediaError).errorCode, "device_runtime_failed");

  // 下一段 bootstrap 一步都没开；设备侧一个字节都没产生。
  assert.deepEqual(run.harness.calls, STAGE_CALLS.snapshot);
  assert.equal(run.devices.userMediaCalls, 0);
  assert.equal(run.devices.devices.length, 0);        // 连 MediaRecorder 都没造
  assert.equal(
    run.devices.devices.reduce((total, row) => total + row.starts, 0), 0);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 0);
  assert.deepEqual(run.uploadCalls, []);

  // 已知租约恰好释放一次；released 落地之后 closed 就 settle——绝不等那条永不
  // 返回的恢复快照。
  run.held.settleReleased();
  await run.capture.closed;
  assert.equal(run.held.releases, 1);

  // 同一个 handle 被清了两次：一次来自 interrupt()，一次来自 run() 的 pre-start
  // finally。两次都失败，所以它仍然真的挂在定时器表里。
  assert.equal(run.harness.clearAttemptsFor(preStart), 2);
  assert.equal(run.harness.isPending(preStart), true);
  assert.equal(run.harness.firesFor(preStart), 0);

  // 显式推进时钟：这条没清掉的定时器真的烧一次并离开表。
  run.harness.advance(PRE_START_BUDGET_MS);
  assert.equal(run.harness.firesFor(preStart), 1);
  assert.equal(run.harness.isPending(preStart), false);

  // 烧完之后什么都不能变：不重开、不上传、不重复拆设备、判据与错误码原样。
  await flushMicrotasks();
  assert.deepEqual(run.harness.calls, STAGE_CALLS.snapshot);
  assert.equal(run.devices.userMediaCalls, 0);
  assert.equal(run.devices.devices.length, 0);
  assert.deepEqual(run.uploadCalls, []);
  assert.equal(run.held.releases, 1);
  assert.equal(run.capture.interrupt(), "already_interrupted");
  assert.equal(
    ((await run.capture.stopped.then(() => null, (e: unknown) => e)) as AutopilotMediaError)
      .errorCode, "device_runtime_failed");
});

test("作答窗口定时器清不掉：after_start 收口，句柄恰好被清一次且真的还挂着", async (context) => {
  // pre-start 预算是第 1 个武装的定时器并会被正常清掉；作答窗口是第 2 个。
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 41, failClearForArm: 2,
  });
  run.device.fireStart();
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });

  const answerTimer = run.harness.armedHandles[1];
  assert.equal(run.harness.armedHandles.length, 2);
  assert.equal(run.harness.isPending(answerTimer), true);

  let disposition: string | null = null;
  assert.doesNotThrow(() => { disposition = run.capture.interrupt(); });
  assert.equal(disposition, "after_start");

  // 已经真实发生的开录不回滚；半段音频物理丢弃、一个字节都不上传。
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  const stopError = await run.capture.stopped.then(() => null, (e: unknown) => e);
  assert.equal((stopError as AutopilotMediaError).errorCode, "device_runtime_failed");

  // 重复的生命周期事件只拿到 already_interrupted，且不得重试定时器清理或拆设备。
  const attemptsBeforeRepeat = run.harness.clearAttemptsFor(answerTimer);
  assert.equal(run.capture.interrupt(), "already_interrupted");
  assert.equal(run.harness.clearAttemptsFor(answerTimer), attemptsBeforeRepeat);

  await run.capture.closed;
  assert.equal(run.device.stops, 1);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(run.held.releases, 1);
  assert.deepEqual(run.uploadCalls, []);

  // closed 之后仍然只有 interrupt() 那一次尝试。生产若"清成功才交出所有权"，
  // 外层 cleanup 会拿着 maxTimer 再清一次，这里就会变成 2。
  assert.equal(run.harness.clearAttemptsFor(answerTimer), 1);
  assert.equal(run.harness.isPending(answerTimer), true);
  assert.equal(run.harness.firesFor(answerTimer), 0);

  // 显式推进时钟：这条没清掉的作答窗口定时器真的烧一次并离开表。
  run.harness.advance(PRE_START_BUDGET_MS);
  assert.equal(run.harness.firesFor(answerTimer), 1);
  assert.equal(run.harness.isPending(answerTimer), false);

  // 它只会 signalStop，而 run() 早已按生命周期判死：不 stage、不上传、不重复
  // 拆设备、判据与错误码原样。
  await flushMicrotasks();
  assert.deepEqual(run.uploadCalls, []);
  assert.equal(run.device.stops, 1);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(run.held.releases, 1);
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  assert.equal(
    ((await run.capture.stopped.then(() => null, (e: unknown) => e)) as AutopilotMediaError)
      .errorCode, "device_runtime_failed");
});

test("作答窗口定时器端口同步抛错：started 仍以 exact MIME 结算，stopped 失败且零上传", async (context) => {
  // 第 1 次 setTimer 是 pre-start 预算，第 2 次才是作答窗口。
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 38, throwOnTimerCall: 2,
  });
  run.device.fireStart();

  // 真实开录已经发生：这条事实不因定时器端口失败而回滚。
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  const stopError = await run.capture.stopped.then(() => null, (e: unknown) => e);
  assert.equal((stopError as AutopilotMediaError).errorCode, "recording_runtime_failed");
  await run.capture.closed;

  assert.deepEqual(run.uploadCalls, []);
  assert.equal(run.device.stops, 1);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(run.held.releases, 1);
});

// ---------------- 安全中断 vs cancel：字节链上的对照 ----------------
//
// 控制器那边的"半段音频不得变成有效作答"最终要落到这两条上：interrupt() 之后一个
// 字节都不进 outbox / 服务器，cancel() 之后整条持久化链照跑完。上面那条既有测试
// 中断在续延恢复之前；这里补的是**已经进入 listening、作答窗口已武装、缓冲里已经
// 有字节**的那一刻——真正的断线 / 暂停 / 床旁安全停就发生在这个窗口里。

test("listening 中的安全中断：物理丢弃缓冲字节，零 stage / 零上传，stopped 落生命周期失败", async (context) => {
  const run = await captureAtRealOnstart(context, { ownerGeneration: 41 });
  run.device.fireStart();
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  assert.equal(run.events.at(-1)?.phase, "listening");
  run.device.pushData(4);                       // 半段话已经在录音机缓冲里
  run.clock.set(run.clock.now() + 2_000);

  const disposition = run.capture.interrupt();

  assert.equal(disposition, "after_start");
  const stopError = await run.capture.stopped.then(() => null, (e: unknown) => e);
  assert.equal((stopError as AutopilotMediaError).errorCode, "device_runtime_failed");
  await run.capture.closed;

  assert.deepEqual(run.uploadCalls, []);        // outbox / createAudio / PUT / audioSaved 全 0
  assert.equal(run.events.some((event) => event.phase === "persisting"), false);
  assert.equal(run.events.at(-1)?.phase, "cleared");
  assert.equal(run.device.stops, 1);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(run.held.releases, 1);
});

test("对照：真实开录后的 cancel() 就是一次成功停止——半段字节照旧 stage、上传、拿到 audioSaved", async (context) => {
  const run = await captureAtRealOnstart(context, { ownerGeneration: 42 });
  run.device.fireStart();
  await run.capture.started;
  run.device.pushData(4);
  run.clock.set(run.clock.now() + 2_000);

  run.capture.cancel();
  await flushMicrotasks();
  run.device.fireStop();

  const facts = await run.capture.stopped;
  await run.capture.closed;

  // 这就是控制器绝不能拿 cancel() 当安全收尾的理由：屏幕说"已清空"，服务器那边
  // 却已经存下了一次被强制中断的作答。
  assert.equal(facts.stop_reason, "stream_end");
  assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
  assert.equal(run.events.some((event) => event.phase === "persisting"), false);
  assert.equal(run.events.at(-1)?.phase, "cleared");
});

// ---------------- 「说完没」旁听:silence 与按钮同一条停止路 ----------------
//
// 旁听端口只在真实 onstart 之后、作答窗口武装之后挂上,拿的是 Recorder 自己那条流
// (零第二次 getUserMedia);每条退出路径都把它拆一次。判到「说完」= 与「说完了」
// 按钮同一条内部停止路,理由记成 silence,持久化链一步不少。

/**
 * 记下旁听回调、窗口与拆除次数的替身端口;测试自己决定什么时候「说完」、
 * 判定器此刻累计了多少有声毫秒(null = 一帧都没读到)。拆除之后读数变成垃圾,
 * 用来证明 vad_voiced_ms 取的是停止那一刻、拆除之前的值。
 */
function voiceActivityDouble() {
  const row = {
    streams: [] as MediaStream[],
    windows: [] as VoiceActivityWindows[],
    releases: 0,
    voiced: 1_280 as number | null,
    decide: null as (() => void) | null,
    observe(
      stream: MediaStream, onTrailingSilence: () => void, windows: VoiceActivityWindows,
    ): VoiceActivityObservation {
      row.streams.push(stream);
      row.windows.push(windows);
      row.decide = onTrailingSilence;
      return {
        release: () => { row.releases += 1; row.voiced = 99_999; },
        voicedMs: () => row.voiced,
      };
    },
  };
  return row;
}

test("旁听判「说完」:与按钮同一条物理停止路,stop_reason=silence,persisting 与整条上传链照跑", async (context) => {
  const vad = voiceActivityDouble();
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 50, observeVoiceActivity: vad.observe,
  });
  // 真实 onstart 之前不旁听:开录指令已下达、onstart 还没回来,端口一次都没被调。
  assert.equal(vad.streams.length, 0);
  run.device.fireStart();
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  assert.equal(run.events.at(-1)?.phase, "listening");
  // 旁听挂在 Recorder 自己那条流上;麦克风只取过一次。
  assert.equal(vad.streams.length, 1);
  assert.equal(run.devices.userMediaCalls, 1);
  assert.deepEqual(vad.streams[0].getTracks(), run.devices.tracks);
  assert.deepEqual(vad.windows, [DEFAULT_VOICE_ACTIVITY_WINDOWS]);
  // 旁听排在作答窗口之后:两个定时器都已武装,VAD 不判时 max_duration 仍兜底。
  assert.equal(run.harness.armedHandles.length, 2);
  assert.equal(run.harness.calls.at(-1), "observeVoiceActivity");

  run.device.pushData(4);
  run.clock.set(run.clock.now() + 5_000);
  (vad.decide as () => void)();
  await flushMicrotasks();
  // 判定一到就拆旁听,再物理停麦;作答窗口定时器撤掉。
  assert.equal(vad.releases, 1);
  assert.equal(run.device.stops, 1);
  assert.equal(run.harness.pendingTimers, 0);
  run.device.fireStop();

  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.equal(facts.stop_reason, "silence");
  assert.equal(facts.receipt_server_seq, 77);
  assert.equal(facts.byte_count, 4);
  assert.equal(facts.duration_seconds, 5);
  // 停止那一刻(拆除之前)判定器累计的有声毫秒。
  assert.equal(facts.vad_armed, true);
  assert.equal(facts.vad_voiced_ms, 1_280);
  assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
  assert.deepEqual(
    run.events.filter((event) => event.phase === "persisting").map((event) => event.stopReason),
    ["silence"]);
  // 拆除只发生一次:后面 finally 里那次是幂等空转。
  assert.equal(vad.releases, 1);
  assert.equal(run.device.stops, 1);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(run.held.releases, 1);
});

test("旁听判定晚于按钮:闩门先到先得,理由仍是 user_done,物理停麦只有一次", async (context) => {
  const vad = voiceActivityDouble();
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 51, observeVoiceActivity: vad.observe,
  });
  run.device.fireStart();
  await run.capture.started;
  run.device.pushData(4);
  run.clock.set(run.clock.now() + 3_000);
  run.capture.requestStop("user_done");
  (vad.decide as () => void)();          // 迟到的判定
  await flushMicrotasks();
  run.device.fireStop();

  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.equal(facts.stop_reason, "user_done");
  assert.equal(run.device.stops, 1);
  assert.equal(vad.releases, 1);
  assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
});

test("旁听永远不判:作答窗口到点照旧 max_duration 收麦,旁听在停麦前被拆", async (context) => {
  const vad = voiceActivityDouble();
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 52, observeVoiceActivity: vad.observe,
  });
  run.device.fireStart();
  await run.capture.started;
  run.device.pushData(4);
  run.harness.advance(14_000);           // 15 s 上限 − 1 s 抖动容差
  await flushMicrotasks();
  assert.equal(vad.releases, 1);
  assert.equal(run.device.stops, 1);
  run.device.fireStop();

  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.equal(facts.stop_reason, "max_duration");
  assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
  assert.equal(vad.releases, 1);
});

test("旁听端口同步抛错:与没有 VAD 时完全一样——listening 照常、按钮照常收麦、上传照常", async (context) => {
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 53, observeVoiceActivity: "throws",
  });
  run.device.fireStart();
  assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
  assert.equal(run.events.at(-1)?.phase, "listening");
  assert.equal(run.harness.calls.at(-1), "observeVoiceActivity");

  run.device.pushData(4);
  run.clock.set(run.clock.now() + 3_000);
  run.capture.requestStop("user_done");
  await flushMicrotasks();
  run.device.fireStop();

  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.equal(facts.stop_reason, "user_done");
  // 旁听根本没挂上:如实报没武装,也就没有有声毫秒。
  assert.equal(facts.vad_armed, false);
  assert.equal(Object.hasOwn(facts, "vad_voiced_ms"), false);
  assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
  assert.equal(run.device.stops, 1);
  for (const row of run.devices.tracks) assert.equal(row.stopped, 1);
  assert.equal(run.held.releases, 1);
});

test("旁听中安全中断:采样器当场拆掉,迟到的「说完」判定不触发第二次停麦、零上传", async (context) => {
  const vad = voiceActivityDouble();
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 54, observeVoiceActivity: vad.observe,
  });
  run.device.fireStart();
  await run.capture.started;
  run.device.pushData(4);
  run.clock.set(run.clock.now() + 2_000);

  assert.equal(run.capture.interrupt(), "after_start");
  assert.equal(vad.releases, 1);           // interrupt() 同步拆掉
  const stopError = await run.capture.stopped.then(() => null, (e: unknown) => e);
  assert.equal((stopError as AutopilotMediaError).errorCode, "device_runtime_failed");
  await run.capture.closed;
  assert.equal(vad.releases, 1);           // finally 里不重复拆
  const stopsAfterInterrupt = run.device.stops;

  // 采样器已经不存在,但就算它的回调还是迟到了:不复活这条捕获。
  (vad.decide as () => void)();
  await flushMicrotasks();
  assert.equal(run.device.stops, stopsAfterInterrupt);
  assert.deepEqual(run.uploadCalls, []);
  assert.equal(run.events.some((event) => event.phase === "persisting"), false);
  assert.equal(
    ((await run.capture.stopped.then(() => null, (e: unknown) => e)) as AutopilotMediaError)
      .errorCode, "device_runtime_failed");
});

test("attachAutopilotStopReason 收 silence,与 user_done/max_duration 同等持久化", () => {
  const entry = attachAutopilotStopReason(createAudioOutboxEntry({
    rawAudioId: "raw-capture-persist-0001",
    sessionId: SESSION,
    turnKey: "itm-0001#1",
    containsDirectIdentifier: false,
    durationSeconds: 3,
    blob: recordingBlob(),
  }), "silence");
  assert.equal(entry.autopilotStopReason, "silence");
  // 已定的理由不许改写。
  assert.throws(() => attachAutopilotStopReason(entry, "user_done"));
});

for (const row of [
  {
    // 读到了设置,只是服务器把 VAD 关了:服务器认得这两个事实,如实报没武装。
    name: "服务器关了 VAD", voiceSettings: { windows: null }, facts: { vad_armed: false },
  },
  {
    // 还没成功读到过设置(老服务器没有这个读面、网络失败、坏形状):说不准服务器认不认
    // record_stopped 的 VAD 两键——老服务器的回执模型拒绝未知键,带上就整条回执被拒。
    name: "没成功读到过语音设置", voiceSettings: null, facts: {},
  },
]) {
  test(`${row.name}:不武装旁听,按钮与作答窗口照旧;record_stopped 的 VAD 事实 = ${JSON.stringify(row.facts)}`, async (context) => {
    const vad = voiceActivityDouble();
    const run = await captureAtRealOnstart(context, {
      ownerGeneration: 55, observeVoiceActivity: vad.observe, voiceSettings: row.voiceSettings,
    });
    run.device.fireStart();
    assert.deepEqual(await run.capture.started, { mime_type: "audio/webm" });
    assert.equal(run.events.at(-1)?.phase, "listening");
    assert.equal(vad.streams.length, 0);
    assert.equal(run.harness.calls.includes("observeVoiceActivity"), false);
    // 作答窗口照旧武装:按钮与到点收麦两条路都在。
    assert.equal(run.harness.armedHandles.length, 2);

    run.device.pushData(4);
    run.clock.set(run.clock.now() + 3_000);
    run.capture.requestStop("user_done");
    await flushMicrotasks();
    run.device.fireStop();
    const facts = await run.capture.stopped;
    await run.capture.closed;
    assert.equal(facts.stop_reason, "user_done");
    const { stop_reason: _reason, raw_audio_id: _raw, receipt_server_seq: _seq,
      checksum: _checksum, byte_count: _bytes, duration_seconds: _duration, ...vadFacts } = facts;
    assert.deepEqual(vadFacts, row.facts);
    assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
  });
}

test("服务器调过的两个尾静默窗口原样交给旁听端口", async (context) => {
  const vad = voiceActivityDouble();
  const tuned = { trailingSilenceMs: 5_000, shortTrailingSilenceMs: 7_000 };
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 56, observeVoiceActivity: vad.observe, voiceSettings: { windows: tuned },
  });
  run.device.fireStart();
  await run.capture.started;
  assert.deepEqual(vad.windows, [tuned]);
  run.device.pushData(4);
  run.clock.set(run.clock.now() + 3_000);
  run.capture.requestStop("user_done");
  await flushMicrotasks();
  run.device.fireStop();
  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.equal(facts.vad_armed, true);
  assert.equal(facts.vad_voiced_ms, 1_280);
});

test("提问被老人开口打断之后的这一次录音:不武装旁听,重说前的停顿不会被读成「说完」", async (context) => {
  // 模拟:提问尾 700 ms 被打断,老人停 5 s 才重说——旁听若在,5248 ms 就把麦收了,
  // 5760 ms 开口的重说根本录不进去。这一次只靠按钮和作答窗口。
  const vad = voiceActivityDouble();
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 57, observeVoiceActivity: vad.observe, afterVoiceInterruption: true,
  });
  run.device.fireStart();
  await run.capture.started;
  assert.equal(vad.streams.length, 0);
  assert.equal(run.harness.calls.includes("observeVoiceActivity"), false);

  run.device.pushData(4);
  run.harness.advance(14_000);           // 15 s 上限 − 1 s 抖动容差
  await flushMicrotasks();
  assert.equal(run.device.stops, 1);
  run.device.fireStop();
  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.equal(facts.stop_reason, "max_duration");
  assert.equal(facts.vad_armed, false);
  assert.equal(Object.hasOwn(facts, "vad_voiced_ms"), false);
});

for (const row of [
  { name: "一帧都没读到(null)", voiced: null as number | null, armed: false, voicedMs: undefined },
  { name: "带小数", voiced: 1_234.6, armed: true, voicedMs: 1_235 },
  { name: "零", voiced: 0, armed: true, voicedMs: 0 },
  { name: "NaN", voiced: Number.NaN, armed: false, voicedMs: undefined },
  { name: "超过十分钟封顶", voiced: 700_000, armed: true, voicedMs: 600_000 },
]) {
  test(`record_stopped 的 VAD 事实取停止那一刻的读数(${row.name})`, async (context) => {
    const vad = voiceActivityDouble();
    vad.voiced = row.voiced;
    const run = await captureAtRealOnstart(context, {
      ownerGeneration: 58, observeVoiceActivity: vad.observe,
    });
    run.device.fireStart();
    await run.capture.started;
    run.device.pushData(4);
    run.clock.set(run.clock.now() + 3_000);
    run.capture.requestStop("user_done");
    await flushMicrotasks();
    run.device.fireStop();
    const facts = await run.capture.stopped;
    await run.capture.closed;
    assert.equal(facts.vad_armed, row.armed);
    assert.equal(facts.vad_voiced_ms, row.voicedMs);
    assert.equal(Object.hasOwn(facts, "vad_voiced_ms"), row.voicedMs !== undefined);
  });
}

test("采样器读数抛错:当作没武装,作答照常保存", async (context) => {
  const run = await captureAtRealOnstart(context, {
    ownerGeneration: 59,
    observeVoiceActivity: () => ({
      release: () => {},
      voicedMs: () => { throw new Error("analyser 已关闭"); },
    }),
  });
  run.device.fireStart();
  await run.capture.started;
  run.device.pushData(4);
  run.clock.set(run.clock.now() + 3_000);
  run.capture.requestStop("user_done");
  await flushMicrotasks();
  run.device.fireStop();
  const facts = await run.capture.stopped;
  await run.capture.closed;
  assert.equal(facts.stop_reason, "user_done");
  assert.equal(facts.vad_armed, false);
  assert.deepEqual(run.uploadCalls, [...UPLOAD_STAGES]);
});

test("辅助断言:生产旁听端口就是 observeTrailingSilence,挂在作答窗口之后、拆在每条退出路上", () => {
  const source = readFileSync(
    new URL("./autopilotRecordingExecutor.ts", import.meta.url), "utf8");
  assert.match(source,
    /observeVoiceActivity: \(stream, onTrailingSilence, windows\) =>\s*observeTrailingSilence\(stream, onTrailingSilence, windows\)/);
  const armAt = source.indexOf("this.armVoiceActivity()");
  const answerWindowAt = source.indexOf('this.signalStop("max_duration")');
  assert.ok(answerWindowAt >= 0 && armAt > answerWindowAt, "旁听必须排在作答窗口武装之后");
  // interrupt()、停止信号之后、finally 三处各拆一次。
  assert.equal(source.split("this.releaseVoiceActivity()").length - 1, 3);
});

function foreignOutboxEntry(): AudioOutboxEntry {
  return attachAutopilotStopReason(createAudioOutboxEntry({
    rawAudioId: "raw-old-session-0001",
    sessionId: "S-OLD-0001",
    turnKey: "itm-0001#1",
    containsDirectIdentifier: false,
    durationSeconds: 3,
    blob: recordingBlob(),
  }), "user_done");
}

for (const blockedAt of ["validation", "foreign-drain", "post-drain-snapshot", "post-drain-validation"] as const) {
  test(`旧录音恢复 ${blockedAt} 超时报告当时阶段，迟到操作不推进开麦`, async (context) => {
    const clock = clockDouble();
    const devices = installDeviceDoubles(clock);
    context.after(() => devices.restore());
    const entry = foreignOutboxEntry();
    const snapshot = { ...EMPTY_SNAPSHOT, entries: [entry] };
    const lateBlob = deferred<Blob>();
    const lateSnapshot = deferred<AutopilotRecoverySnapshot>();
    const lateDrain = deferred<void>();
    let snapshots = 0, reads = 0, drainCalls = 0;
    const harness = bootstrapHarness(clock, {
      recoverySnapshot: async () => {
        snapshots += 1;
        // Leave less than the soft drain budget, so the shared deadline wins.
        if (blockedAt === "foreign-drain") clock.set(clock.now() + PRE_START_BUDGET_MS - 1_000);
        if (blockedAt === "post-drain-snapshot" && snapshots === 2) return lateSnapshot.promise;
        return snapshot;
      },
      readBlob: async () => {
        reads += 1;
        if (blockedAt === "validation" || (blockedAt === "post-drain-validation" && reads === 2)) {
          return lateBlob.promise;
        }
        return recordingBlob();
      },
      drainForeignOutbox: async () => {
        drainCalls += 1;
        if (blockedAt === "foreign-drain") await lateDrain.promise;
      },
    });
    const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
      ownerGeneration: 20, isForeground: () => true, bootstrap: harness.ports,
    }).start(recordCommand() as never);
    capture.stopped.catch(() => {});
    await pumpUntil(() => blockedAt === "validation" ? reads === 1
      : blockedAt === "foreign-drain" ? drainCalls === 1
        : blockedAt === "post-drain-snapshot" ? snapshots === 2 : reads === 2);
    harness.advance(blockedAt === "foreign-drain" ? 1_000 : PRE_START_BUDGET_MS);
    const reported = await capture.started.then(() => null, (reason: unknown) => reason) as AutopilotMediaError;
    assert.equal(reported.errorCode, "device_command_timeout");
    assert.equal(reported.failureStage, blockedAt === "foreign-drain" ? "recording_foreign_drain"
      : blockedAt === "post-drain-snapshot" ? "recording_recovery_snapshot" : "recording_recovery_validation");
    await capture.closed;
    lateBlob.resolve(recordingBlob());
    lateSnapshot.resolve(snapshot);
    lateDrain.resolve();
    await flushMicrotasks();
    assert.equal(devices.userMediaCalls, 0);
    assert.ok(!harness.calls.includes("authorize:1"));
  });
}

test("开麦前清旧账：别的场次的条目先清、再重拍快照，清干净后照常授权开麦", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  let snapshots = 0;
  const harness = bootstrapHarness(clock, {
    recoverySnapshot: async () => {
      snapshots += 1;
      return snapshots === 1
        ? { entries: [foreignOutboxEntry()], legacyOrphans: [], invalidBlobKeyCount: 0 }
        : EMPTY_SNAPSHOT;
    },
    drainForeignOutbox: async (currentSessionId, entries) => {
      assert.equal(currentSessionId, SESSION);
      assert.deepEqual(entries.map((entry) => entry.sessionId), ["S-OLD-0001"]);
    },
  });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 7, isForeground: () => true, bootstrap: harness.ports,
  });
  const capture = executor.start(recordCommand() as never);
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});
  // 推进到开录指令已下达(与 captureAtRealOnstart 同一口径),不必等真实 onstart。
  for (let turn = 0; turn < 400 && (devices.devices[0]?.starts ?? 0) === 0; turn += 1) {
    await Promise.resolve();
  }
  assert.equal(devices.devices[0]?.starts, 1);
  assert.deepEqual(harness.calls.slice(0, 4),
    ["acquireLease", "recoverySnapshot", "drainForeignOutbox:1", "recoverySnapshot"]);
  assert.ok(harness.calls.includes("authorize:1"));
  harness.advance(PRE_START_BUDGET_MS);
  await capture.closed;
});

test("后台清理恰在重拍快照与读字节之间收下一条外场录音:再拍一次快照判,不误报缺字节", async (context) => {
  // 复核 PR #61:同一场里在途的清理不再等,它可能在快照之后、readBlob 之前 completeOutbox。
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  let snapshots = 0;
  let completed = false;
  const harness = bootstrapHarness(clock, {
    recoverySnapshot: async () => {
      snapshots += 1;
      if (snapshots === 3) completed = true;
      return completed ? EMPTY_SNAPSHOT
        : { entries: [foreignOutboxEntry()], legacyOrphans: [], invalidBlobKeyCount: 0 };
    },
    readBlob: async () => (snapshots >= 2 ? null : recordingBlob()),
    drainForeignOutbox: async () => {},
  });
  const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 7, isForeground: () => true, bootstrap: harness.ports,
  }).start(recordCommand() as never);
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});
  for (let turn = 0; turn < 400 && (devices.devices[0]?.starts ?? 0) === 0; turn += 1) {
    await Promise.resolve();
  }
  assert.equal(devices.devices[0]?.starts, 1);
  assert.equal(snapshots, 3);
  harness.advance(PRE_START_BUDGET_MS);
  await capture.closed;
});

test("开麦前清旧账有软预算：完整外场条目保留，清理悬挂到点后允许当前场次开麦", async (context) => {
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const harness = bootstrapHarness(clock, {
    recoverySnapshot: async () => ({
      entries: [foreignOutboxEntry()], legacyOrphans: [], invalidBlobKeyCount: 0,
    }),
    drainForeignOutbox: () => new Promise<never>(() => {}),
  });
  const executor = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 8, isForeground: () => true, bootstrap: harness.ports,
  });
  const capture = executor.start(recordCommand() as never);
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});
  await flushMicrotasks();
  assert.deepEqual(harness.calls, ["acquireLease", "recoverySnapshot", "drainForeignOutbox:1"]);
  // 软预算比整段预算短:到点放行,不是判死。
  assert.ok(FOREIGN_DRAIN_SOFT_BUDGET_MS < PRE_START_BUDGET_MS);
  harness.advance(FOREIGN_DRAIN_SOFT_BUDGET_MS);
  await pumpUntil(() => (devices.devices[0]?.starts ?? 0) > 0);
  assert.equal(devices.devices[0]?.starts, 1);
  assert.deepEqual(harness.calls.slice(0, 4),
    ["acquireLease", "recoverySnapshot", "drainForeignOutbox:1", "recoverySnapshot"]);
  assert.ok(harness.calls.includes("authorize:1"));
  harness.advance(PRE_START_BUDGET_MS);
  await capture.closed;
});

for (const drain of ["rejects", "keeps", "unavailable"] as const) {
  test(`有效外场录音恢复 ${drain}：保留完整旧证据并允许独立新录音`, async (context) => {
    const clock = clockDouble();
    const devices = installDeviceDoubles(clock);
    context.after(() => devices.restore());
    const entry = foreignOutboxEntry();
    const original = structuredClone(entry);
    const blob = recordingBlob();
    let reads = 0;
    const harness = bootstrapHarness(clock, {
      recoverySnapshot: async () => ({ ...EMPTY_SNAPSHOT, entries: [entry] }),
      readBlob: async (rawId) => {
        assert.equal(rawId, entry.rawAudioId);
        reads += 1;
        return blob;
      },
      ...(drain === "unavailable" ? {} : { drainForeignOutbox: async () => {
        if (drain === "rejects") throw new ApiError(404, "not found");
      } }),
    });
    const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
      ownerGeneration: 9, isForeground: () => true, bootstrap: harness.ports,
    }).start(recordCommand() as never);
    capture.started.catch(() => {});
    capture.stopped.catch(() => {});
    await pumpUntil(() => (devices.devices[0]?.starts ?? 0) > 0);
    assert.equal(devices.devices[0]?.starts, 1);
    assert.ok(reads >= 1);
    assert.deepEqual(entry, original);
    assert.equal(blob.size, original.blobBytes);
    harness.advance(PRE_START_BUDGET_MS);
    await capture.closed;
  });
}

for (const boundary of [
  "current-raw-collision", "current-missing-blob", "invalid-metadata", "legacy", "invalid-key",
  "missing-blob", "wrong-size", "wrong-type", "wrong-checksum", "raw-collision", "duplicate-id",
  "corrupt-after-drain",
] as const) {
  test(`开麦保留旧证据的边界 ${boundary} 仍禁止开麦及覆盖`, async (context) => {
    const clock = clockDouble();
    const devices = installDeviceDoubles(clock);
    context.after(() => devices.restore());
    let entry = foreignOutboxEntry();
    if (boundary === "current-raw-collision") {
      entry = { ...entry, sessionId: SESSION, rawAudioId: recordCommand().payload.raw_audio_id };
    }
    if (boundary === "current-missing-blob") entry = { ...entry, sessionId: SESSION };
    if (boundary === "invalid-metadata") entry = { ...entry, sessionId: "" };
    if (boundary === "raw-collision") entry = { ...entry, rawAudioId: recordCommand().payload.raw_audio_id };
    if (boundary === "wrong-checksum") entry = { ...entry, phase: "uploaded", checksum: "0".repeat(64) };
    let drained = false;
    const harness = bootstrapHarness(clock, {
      recoverySnapshot: async () => ({
        entries: boundary === "duplicate-id" ? [entry, { ...entry, sessionId: "S-ANOTHER" }] : [entry],
        legacyOrphans: boundary === "legacy" ? [{}] : [],
        invalidBlobKeyCount: boundary === "invalid-key" ? 1 : 0,
      }),
      readBlob: async () => {
        if (boundary === "missing-blob" || boundary === "current-missing-blob"
            || (boundary === "corrupt-after-drain" && drained)) return null;
        if (boundary === "wrong-size") return new Blob(["short"], { type: entry.mimeType });
        if (boundary === "wrong-type") return new Blob([recordingBlob()], { type: "audio/ogg" });
        return recordingBlob();
      },
      drainForeignOutbox: async () => { drained = true; },
    });
    const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
      ownerGeneration: 10, isForeground: () => true, bootstrap: harness.ports,
    }).start(recordCommand() as never);
    capture.stopped.catch(() => {});
    const error = await capture.started.then(() => null, (reason: unknown) => reason);
    assert.equal((error as AutopilotMediaError).errorCode, "recording_start_failed");
    assert.equal((error as AutopilotMediaError).failureStage, "recording_recovery_validation");
    assert.equal(devices.userMediaCalls, 0);
    assert.ok(!harness.calls.includes("authorize:1"));
    if (boundary !== "corrupt-after-drain") assert.equal(drained, false);
    await capture.closed;
  });
}

test("本场次上一条录音上传失败留下的残留不挡新命令：照样取流、授权、开录，残留原样保留、不交外场清理", async (context) => {
  // 12-02 S2 #16、#18：这条残留让后面每条录音都在开麦前判 recording_recovery_validation，
  // 麦克风一次没开。新命令的 raw id 不同，旧命令不会再被投影成 started。
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const leftover = { ...foreignOutboxEntry(), sessionId: SESSION };
  const original = structuredClone(leftover);
  const reads: string[] = [];
  const harness = bootstrapHarness(clock, {
    recoverySnapshot: async () => ({ ...EMPTY_SNAPSHOT, entries: [leftover] }),
    readBlob: async (rawId) => {
      reads.push(rawId);
      return recordingBlob();
    },
    drainForeignOutbox: async () => {},
  });
  const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 12, isForeground: () => true, bootstrap: harness.ports,
  }).start(recordCommand() as never);
  capture.started.catch(() => {});
  capture.stopped.catch(() => {});
  await pumpUntil(() => (devices.devices[0]?.starts ?? 0) > 0);
  assert.equal(devices.userMediaCalls, 1);
  assert.equal(devices.devices[0]?.starts, 1);
  assert.deepEqual(harness.calls, ["acquireLease", "recoverySnapshot", "authorize:1"]);
  assert.deepEqual(reads, [leftover.rawAudioId]);
  assert.deepEqual(leftover, original);
  harness.advance(PRE_START_BUDGET_MS);
  await capture.closed;
});

test("本场次人工平面的未发录音(不带 autopilotStopReason)照旧挡住开麦:不取流、不授权,条目原样保留", async (context) => {
  // 人工接管后上传失败、研究者切回 AI:这段人工回答要在本场转人工补传,自动带练不越过它。
  const clock = clockDouble();
  const devices = installDeviceDoubles(clock);
  context.after(() => devices.restore());
  const manual = createAudioOutboxEntry({
    rawAudioId: "raw-manual-0001", sessionId: SESSION, turnKey: "itm-0001#1",
    containsDirectIdentifier: false, durationSeconds: 3, blob: recordingBlob(),
  });
  const original = structuredClone(manual);
  const harness = bootstrapHarness(clock, {
    recoverySnapshot: async () => ({ ...EMPTY_SNAPSHOT, entries: [manual] }),
    readBlob: async () => recordingBlob(),
    drainForeignOutbox: async () => {},
  });
  const capture = new BrowserAutopilotRecordingExecutor(SESSION, {
    ownerGeneration: 13, isForeground: () => true, bootstrap: harness.ports,
  }).start(recordCommand() as never);
  capture.stopped.catch(() => {});
  let outcome: unknown = undefined;
  void capture.started.then(() => { outcome = "started"; }, (reason: unknown) => { outcome = reason; });
  try {
    await pumpUntil(() => outcome !== undefined || devices.userMediaCalls > 0);
    assert.equal(devices.userMediaCalls, 0);
    assert.ok(outcome instanceof AutopilotMediaError);
    const error = outcome as AutopilotMediaError;
    assert.equal(error.errorCode, "recording_start_failed");
    assert.equal(error.failureStage, "recording_recovery_validation");
    assert.ok(!harness.calls.includes("authorize:1"));
    assert.deepEqual(manual, original);
  } finally {
    harness.advance(PRE_START_BUDGET_MS);
    await capture.closed;
  }
});

test("生产端口把页面级尝试记忆传给外场清理:同一场试过的旧录音不再每题重传", () => {
  // 2026-11-26 生产:4 段别场录音每题重传、开录 ~1.7 s → ~5 s。记忆只在这一个接线点生效,
  // 删掉这个实参其余测试全绿,所以钉在源码上。
  const source = readFileSync(new URL("./autopilotRecordingExecutor.ts", import.meta.url), "utf8");
  assert.match(source, /^const foreignOutboxAttempts = new Map<string, string>\(\);$/m);
  const port = source.slice(source.indexOf("drainForeignOutbox: async (currentSessionId, entries) => {"));
  const call = port.slice(0, port.indexOf("\n  },\n"));
  assert.match(call, /await drainForeignOutboxEntries\(entries, currentSessionId, \{/);
  assert.match(call, /\}, foreignOutboxAttempts\);$/);
});
