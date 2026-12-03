import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CodexGroupingQueue, type GroupingTarget } from "../packages/daemon/src/providers/native-group-queue.ts";
import { finishCodexGrouping } from "../packages/daemon/src/providers/native-groups.ts";

const target: GroupingTarget = {
  taskId: "task", threadId: "native-thread", scope: "qa-user", cwd: "/qa/project",
  group: { root: "/qa/project", mode: "project", name: "Study", title: "Task" },
};
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "glint-group-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { dir, tick };
}

test("first Codex grouping is deferred until its first turn; retry dates and target survive restart", async t => {
  const { dir, tick } = await fixture(t);
  const actual: number[] = [];
  let recover = false;
  const attempt = async (saved: GroupingTarget) => {
    actual.push(Date.now());
    assert.deepEqual(saved.group, target.group);
    assert.equal(saved.scope, target.scope);
    if (!recover) throw Error("temporary disconnect");
  };
  const changed: string[] = [];
  const first = new CodexGroupingQueue(dir, attempt);
  first.remember(target);
  await tick(0);
  assert.deepEqual(actual, []);
  first.ready(target.threadId);
  first.ready(target.threadId);
  await tick(0);
  assert.deepEqual(actual, [1_000]);
  await first.stop();

  const resumed = new CodexGroupingQueue(dir, attempt, id => changed.push(id));
  resumed.start();
  await tick(4_999);
  assert.deepEqual(actual, [1_000]);
  await tick(1);
  await tick(30_000);
  await tick(299_999);
  assert.deepEqual(actual, [1_000, 6_000, 36_000]);
  await tick(1);
  assert.deepEqual(actual, [1_000, 6_000, 36_000, 336_000]);
  assert.deepEqual(resumed.status(target.taskId), { failed: true });
  assert.deepEqual(resumed.status("different-task"), { failed: false });
  assert.deepEqual(changed, [target.taskId]);
  await tick(600_000);
  assert.equal(actual.length, 4);
  await resumed.stop();

  const manual = new CodexGroupingQueue(dir, attempt);
  manual.start();
  assert.deepEqual(manual.status(target.taskId), { failed: true });
  recover = true;
  assert.deepEqual(manual.retry(target.taskId), { failed: false });
  manual.retry(target.taskId);
  await tick(0);
  assert.equal(actual.length, 5);
  await manual.stop();
  const done = new CodexGroupingQueue(dir, attempt);
  done.start();
  await tick(0);
  assert.equal(actual.length, 5);
  await done.stop();
});

test("restart recovers a recorded thread even if the first turn never signalled completion", async t => {
  const { dir, tick } = await fixture(t);
  const first = new CodexGroupingQueue(dir, async () => assert.fail("not yet dispatched"));
  first.remember(target);
  await first.stop();
  const attempts: string[] = [];
  const next = new CodexGroupingQueue(dir, async item => { attempts.push(item.threadId); });
  next.start();
  await tick(0);
  assert.deepEqual(attempts, [target.threadId]);
  await next.stop();
});

test("a lost move receipt and a concurrent manual move require no additional sidebar moves", async t => {
  const { dir, tick } = await fixture(t);
  let section: { id: string } | undefined;
  const thread = () => ({ id: target.threadId, name: "Task", section });
  const calls: string[] = [];
  const rpc = { async call(method: string) {
    calls.push(method);
    if (method === "threadSection/list") return { data: [{ id: "official", name: target.group.name }] };
    if (method === "thread/section/move") {
      section = { id: "official" };
      throw Error("receipt lost after server commit");
    }
    assert.fail(method);
  } };
  const q = new CodexGroupingQueue(join(dir, "jobs"), item =>
    finishCodexGrouping(rpc, item.group, thread(), dir, item.scope, async () => thread()));
  q.remember(target);
  q.ready(target.threadId);
  await tick(0);
  // Simulate a user moving the newly grouped thread before Glint reconnects.
  await q.stop();
  section = { id: "user-choice" };
  const retry = new CodexGroupingQueue(join(dir, "jobs"), item =>
    finishCodexGrouping(rpc, item.group, thread(), dir, item.scope, async () => thread()));
  retry.start();
  await tick(5_000);
  assert.deepEqual(calls, ["threadSection/list", "thread/section/move"]);
  assert.deepEqual(section, { id: "user-choice" });
  await retry.stop();
  section = undefined;
  await finishCodexGrouping(rpc, target.group, thread(), dir, target.scope, async () => {
    section = { id: "moved-while-listing" };
    return thread();
  });
  assert.equal(calls.filter(c => c === "thread/section/move").length, 1);
});

test("unreadable or malformed sidebar records do not prevent valid jobs from resuming", async t => {
  const { dir, tick } = await fixture(t);
  const pending = new CodexGroupingQueue(dir, async () => assert.fail());
  pending.remember(target);
  await pending.stop();
  const truncated = join(dir, "a".repeat(64) + ".json");
  const missing = join(dir, "b".repeat(64) + ".json");
  await writeFile(truncated, "{");
  await writeFile(missing, JSON.stringify({ threadId: "missing-task-and-target" }));
  const handled: string[] = [];
  const recovered = new CodexGroupingQueue(dir, async job => { handled.push(job.threadId); });
  recovered.start();
  await tick(0);
  assert.deepEqual(handled, [target.threadId]);
  assert.equal(await readFile(truncated, "utf8"), "{");
  await recovered.stop();
});

test("unwritable sidebar storage leaves a task-specific manual retry; unrelated tasks still work", async t => {
  const { dir, tick } = await fixture(t);
  const jobs = join(dir, "outbox");
  await writeFile(jobs, "cannot hold jobs");
  const handled: string[] = [];
  const queue = new CodexGroupingQueue(jobs, async job => { handled.push(job.threadId); });
  queue.start();
  for (const [taskId, threadId] of [["one","first"],["one","second"],["two","third"]]) {
    queue.remember({ ...target, taskId, threadId });
    queue.ready(threadId);
  }
  await tick(0);
  assert.deepEqual(handled, []);
  assert(queue.status("one").failed && queue.status("two").failed);
  await rm(jobs);
  queue.retry("one");
  await tick(0);
  await tick(0);
  assert.deepEqual(handled.sort(), ["first","second"]);
  assert(!queue.status("one").failed && queue.status("two").failed);
  await queue.stop();
});
