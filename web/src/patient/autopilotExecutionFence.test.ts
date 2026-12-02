import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AutopilotExecutionFence } from "./autopilotExecutionFence.ts";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolvePromise!: () => void;
  const promise = new Promise<void>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

test("rapid media gate off/on waits for teardown and passive recovery", async () => {
  const fence = new AutopilotExecutionFence();
  const shutdown = deferred();
  const passive = deferred();
  const passiveStarted = deferred();
  const events: string[] = [];
  fence.registerControllerShutdown(shutdown.promise.then(() => { events.push("old-stopped"); }));
  const passiveRun = fence.runPassive(async () => {
    events.push("passive-start");
    passiveStarted.resolve();
    await passive.promise;
    events.push("passive-end");
  });
  const activeStart = fence.waitForActiveStart().then(() => { events.push("new-start"); });

  await Promise.resolve();
  assert.deepEqual(events, []);
  shutdown.resolve();
  await passiveStarted.promise;
  assert.deepEqual(events, ["old-stopped", "passive-start"]);
  passive.resolve();
  await Promise.all([passiveRun, activeStart]);
  assert.deepEqual(events, ["old-stopped", "passive-start", "passive-end", "new-start"]);
});

test("a shutdown registered during passive work still fences the next controller", async () => {
  const fence = new AutopilotExecutionFence();
  const passive = deferred();
  const lateShutdown = deferred();
  const events: string[] = [];
  const passiveRun = fence.runPassive(async () => {
    events.push("passive-start");
    await passive.promise;
    fence.registerControllerShutdown(lateShutdown.promise.then(() => {
      events.push("late-stopped");
    }));
    events.push("passive-end");
  });
  const activeStart = fence.waitForActiveStart().then(() => { events.push("new-start"); });
  passive.resolve();
  await passiveRun;
  await Promise.resolve();
  assert.deepEqual(events, ["passive-start", "passive-end"]);
  lateShutdown.resolve();
  await activeStart;
  assert.deepEqual(events, ["passive-start", "passive-end", "late-stopped", "new-start"]);
});

test("a refused passive operation stays with its own caller", async () => {
  // 2026-12-02 S2 07:39:14:被动 /next 的 409 runtime_inactive 经 this.passive 漏给了
  // 并发等待的收麦,收麦把它判成告警档。拒绝只属于发起它的那个调用方。
  const fence = new AutopilotExecutionFence();
  const refusal = new Error("409 autopilot_runtime_inactive");
  let refuse!: (error: unknown) => void;
  const passiveRun = fence.runPassive(
    () => new Promise<void>((_resolve, reject) => { refuse = reject; }));
  const events: string[] = [];
  const activeStart = fence.waitForActiveStart().then(() => { events.push("active-start"); });
  let nextRan = false;
  const nextPassive = fence.runPassive(async () => { nextRan = true; return "next"; });
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  assert.deepEqual(events, []);
  assert.equal(nextRan, false);
  refuse(refusal);
  await assert.rejects(passiveRun, (error) => error === refusal);
  await activeStart;
  assert.deepEqual(events, ["active-start"]);
  assert.equal(await nextPassive, "next");
  assert.equal(nextRan, true);
});

test("源码锚:this.passive 只是落地标记,不能是跟着被动操作一起 reject 的裸 task.then", () => {
  const source = readFileSync(new URL("./autopilotExecutionFence.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /task\.then\(\(\) => undefined\)/);
  assert.match(source, /const current = task\.then\(\(\) => undefined, \(\) => undefined\);/);
  assert.match(source, /this\.passive = current;/);
});
