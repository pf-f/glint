import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import {
  readAttachments,
  compileHandoff,
} from "../packages/core/src/handoff.ts";
import type { RunResult } from "../packages/protocol/src/tasks.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "glint-review-"))),
    cwd = join(root, "project");
  mkdirSync(cwd);
  const turns: string[] = [];
  let send: (s: string) => Promise<RunResult> = async () => ({
    status: "completed",
    text: "result",
  });
  const service = createTaskService({
    dataDir: join(root, "state"),
    adapter: {
      async open(p) {
        const id = p.vendorSessionId || "native-" + p.segmentId;
        return {
          vendorSessionId: id,
          loadSession: true,
          async close() {},
          async interrupt() {},
          async send(s) {
            turns.push(s);
            return send(s);
          },
        };
      },
    },
  });
  t.after(async () => {
    await service.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  const start = async (prompt: string, work = cwd) => {
    const r = await service.call("task.create", {
      cwd: work,
      providerId: "codex",
      modelId: "A",
      initialPrompt: prompt,
    });
    await service.waitForIdle();
    return { taskId: r.task.id, expectedSegmentId: r.segment.id };
  };
  return {
    service,
    start,
    cwd,
    root,
    turns,
    set(f: typeof send) {
      send = f;
    },
  };
}
test("manual history has separate task and workspace scope, ordered pages, and preserves replies after a failed turn", async (t) => {
  const { service, start, cwd, root, set } = fixture(t);
  const a = await start("first"),
    b = await start("second");
  const other = join(root, "other");
  mkdirSync(other);
  await start("private other", other);
  await service.call("task.sendPrompt", { ...a, prompt: "follow up" });
  await service.waitForIdle();
  const hist = await service.call("task.promptHistory", { ...a, limit: 1 });
  assert.equal(hist.items[0].text, "follow up");
  assert.deepEqual(
    (
      await service.call("task.promptHistory", {
        ...a,
        cursor: hist.nextCursor,
      })
    ).items.map((r: any) => r.text),
    ["first"],
  );
  assert.deepEqual(
    (await service.call("task.promptHistory", { cwd })).items.map(
      (r: any) => r.text,
    ),
    ["second", "first"],
  );
  set(async () => ({ status: "completed", text: "" }));
  await service.call("task.sendPrompt", { ...b, prompt: "review" });
  await service.waitForIdle();
  assert.equal(
    (await service.call("task.open", b)).segments[0].outcome.kind,
    "no_output",
  );
  writeFileSync(join(cwd, "report.txt"), "17");
  const v = await service.call("task.verifyOutput", {
    ...b,
    path: "report.txt",
    requestId: "verify-first",
  });
  assert.equal(v.file.size, 2);
  assert.equal(
    (await service.call("task.open", b)).segments[0].outcome.kind,
    "verified_file",
  );
  set(async () => ({ status: "failed", error: "after good result" }));
  await service.call("task.sendPrompt", { ...a, prompt: "fail now" });
  await service.waitForIdle();
  const preview = await service.call("handoff.preparePreview", {
    ...a,
    toProviderId: "codex",
    permissionMode: "read_only",
  });
  assert.equal(preview.handoffDraft.toModelId, "A");
  assert.match(preview.handoffDraft.compiledPrompt, /result/);
  assert.match(preview.handoffDraft.compiledPrompt, /after good result/);
});
test("recovering an uncertain delivery first reopens the same native session and never resends the old message", async (t) => {
  const { service, start, turns, set } = fixture(t);
  set(async () => {
    throw new Error("lost receipt");
  });
  const a = await start("one dispatch");
  assert.equal(
    (await service.call("task.open", a)).segments[0].status,
    "status_uncertain",
  );
  const req = { ...a, requestId: "restore-1", confirmedStopped: true };
  assert.equal((await service.call("task.restoreBranch", req)).restored, true);
  assert.equal((await service.call("task.restoreBranch", req)).restored, true);
  assert.deepEqual(turns, ["one dispatch"]);
  set(async () => ({ status: "completed", text: "OK" }));
  await service.call("task.sendPrompt", {
    ...a,
    prompt: "new distinct message",
  });
  await service.waitForIdle();
  assert.deepEqual(turns, ["one dispatch", "new distinct message"]);
});
test("attachment validation takes place before preview; delta keeps success and failure separately", (t) => {
  const { cwd } = fixture(t);
  const file = join(cwd, "size.txt");
  writeFileSync(file, Buffer.alloc(6 * 1024 * 1024, 97));
  assert.equal(readAttachments(cwd, [file])[0].size, 6 * 1024 * 1024);
  writeFileSync(file, Buffer.alloc(6 * 1024 * 1024 + 1, 97));
  assert.throws(() => readAttachments(cwd, [file]), /6 MiB/);
  const out = compileHandoff({
    goal: "g",
    delta: false,
    messages: [
      { type: "agent.message", payload: { text: "17" } },
      { type: "segment.failed", payload: { message: "network" } },
    ],
    extra: "",
    launch: {
      profileId: "general",
      permissionMode: "read_only",
      providerId: "codex",
    },
    hostId: "h",
    cwd,
    attachments: [],
    references: [],
  });
  assert.equal(out.completedMarkdown, "17");
  assert.equal(out.unresolvedMarkdown, "network");
});

test("a missing upstream stop receipt fences late results and only recovers the unsent queue item", async (t) => {
  const { service, start, set, turns } = fixture(t);
  const task = await start("first");
  let finish!: (r: RunResult) => void;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  set(async () => {
    signalStarted();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  await service.call("task.sendPrompt", { ...task, prompt: "in flight" });
  await started;
  await service.call("task.sendPrompt", {
    ...task,
    prompt: "saved draft",
    activeBehavior: "queue",
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await service.call("task.stop", task);
  t.mock.timers.tick(10_001);
  t.mock.timers.reset();
  const state = await service.call("task.open", task);
  assert.equal(state.segments[0].status, "status_uncertain");
  assert.deepEqual(
    state.queuedDrafts.map((d: any) => d.text),
    ["saved draft"],
  );
  finish({ status: "completed", text: "late reply" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    (await service.call("task.open", task)).segments[0].status,
    "status_uncertain",
  );
  assert.deepEqual(turns, ["first", "in flight"]);
});
