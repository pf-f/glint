import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../packages/daemon/src/tasks/store.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createAttachmentUploads } from "../packages/daemon/src/attachment-upload.ts";

test("store transaction recovers cleanly if SQLite already rolled back", () => {
  const dir = mkdtempSync(join(tmpdir(), "glint-store-tx-"));
  const published: any[] = [];
  const store = openStore(dir, (ev) => published.push(ev));
  try {
    assert.throws(() => {
      store.transaction(() => {
        store.db.exec("ROLLBACK");
        throw new Error("simulated SQLITE_FULL auto-rollback");
      });
    }, /simulated SQLITE_FULL/);
    // Subsequent transactions must still execute atomically and publish events.
    const count = store.transaction(() => {
      store.run("INSERT OR REPLACE INTO metadata(key,value) VALUES('tx_ok','1')");
      return store.get("SELECT value FROM metadata WHERE key='tx_ok'")?.value;
    });
    assert.equal(count, "1");
    assert.equal(store.get("SELECT value FROM metadata WHERE key='tx_ok'")?.value, "1");
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop racing with turn completion preserves completed reply instead of marking uncertain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "glint-stop-race-"));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  let resolveTurn!: (v: any) => void;
  let sendStarted!: () => void;
  const started = new Promise<void>((r) => { sendStarted = r; });
  const service = createTaskService({
    dataDir: join(dir, "state"),
    adapter: {
      async open() {
        return {
          vendorSessionId: "codex-thread-race-1",
          loadSession: true,
          async send() {
            sendStarted();
            return await new Promise((resolve) => {
              resolveTurn = resolve;
            });
          },
          async interrupt() {
            // Simulate turn/interrupt failing because the turn already finished.
            resolveTurn({
              status: "completed",
              text: "Finished just before interrupt.",
              vendorSessionId: "codex-thread-race-1",
              vendorTurnId: "turn-1",
            });
            throw new Error("turn already completed");
          },
          async close() {},
        };
      },
    },
  });
  try {
    const { task } = await service.call("task.create", {
      cwd,
      providerId: "codex",
      initialPrompt: "Quick reply",
    });
    await started;
    await service.call("task.stop", { taskId: task.id, expectedSegmentId: task.activeSegmentId });
    await service.waitForIdle();
    const open = await service.call("task.open", { taskId: task.id });
    assert.equal(open.task.status, "completed");
    assert.ok(open.events.some((e: any) => e.type === "agent.message" && e.payload.text === "Finished just before interrupt."));
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("forced shutdown marks active branch uncertain so restoreBranch succeeds after reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "glint-shutdown-restore-"));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  let sendStarted!: () => void;
  const started = new Promise<void>((r) => { sendStarted = r; });
  const service1 = createTaskService({
    dataDir: join(dir, "state"),
    adapter: {
      async open() {
        return {
          vendorSessionId: "codex-thread-shut-1",
          loadSession: true,
          async send() {
            sendStarted();
            // Never resolves within shutdown grace window.
            return await new Promise(() => {});
          },
          async interrupt() {},
          async close() {},
        };
      },
    },
  });
  let taskId = "";
  let segmentId = "";
  try {
    const { task } = await service1.call("task.create", {
      cwd,
      providerId: "codex",
      initialPrompt: "Long running turn",
    });
    taskId = task.id;
    segmentId = task.activeSegmentId;
    await started;
    await service1.shutdown();
  } finally {
    service1.close();
  }
  const service2 = createTaskService({
    dataDir: join(dir, "state"),
    adapter: {
      async open(params) {
        return {
          vendorSessionId: params.vendorSessionId || "codex-thread-shut-1",
          loadSession: true,
          verifiedIdle: true,
          async send() {
            return { status: "completed", text: "Resumed ok", vendorSessionId: "codex-thread-shut-1" };
          },
          async interrupt() {},
          async close() {},
        };
      },
    },
  });
  try {
    const before = await service2.call("task.open", { taskId });
    assert.equal(before.task.status, "status_uncertain");
    assert.ok(before.events.some((e: any) => e.type === "segment.recovered_after_restart"));
    const restored = await service2.call("task.restoreBranch", {
      taskId,
      expectedSegmentId: segmentId,
      confirmedStopped: true,
    });
    assert.equal(restored.restored, true);
  } finally {
    service2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task.prepareReference resolves uploaded attachments, supports live fork without sourceSeq, and taskLocation returns fast metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "glint-ref-upload-"));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const uploads = createAttachmentUploads(dir);
  const bytes = Buffer.from("col\n42\n");
  const { uploadId } = uploads.call({ action: "begin", name: "data.csv", size: bytes.length });
  assert.ok(uploadId);
  uploads.call({ action: "chunk", uploadId, offset: 0, base64: bytes.toString("base64") });
  const { reference: uploadRef } = uploads.call({ action: "finish", uploadId });
  assert.ok(uploadRef);

  const service = createTaskService({
    dataDir: join(dir, "state"),
    resolveAttachments: uploads.read,
    adapter: {
      async open() {
        return {
          vendorSessionId: "codex-ref-1",
          async send() {
            return { status: "completed", text: "Analyzed data.csv", vendorSessionId: "codex-ref-1" };
          },
          async interrupt() {},
          async close() {},
        };
      },
    },
  });
  try {
    const { task } = await service.call("task.create", {
      cwd,
      providerId: "codex",
      initialPrompt: "Inspect data",
      attachments: [uploadRef],
    });
    await service.waitForIdle();
    const loc = service.taskLocation(task.id);
    assert.equal(loc.cwd, task.cwd);
    assert.equal(loc.projectCwd, task.cwd);
    assert.equal(loc.archived, false);
    const ref = await service.call("task.prepareReference", {
      sourceTaskId: task.id,
      attachments: [uploadRef],
    });
    assert.ok(ref.reference.id);
    assert.match(ref.reference.compiledPrompt, /data\.csv/);
  } finally {
    uploads.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed provider turn preserves classified errorCode and hint on segment.failed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "glint-fail-code-"));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const service = createTaskService({
    dataDir: join(dir, "state"),
    adapter: {
      async open() {
        return {
          vendorSessionId: "codex-fail-1",
          async send() {
            return {
              status: "failed",
              error: "模型服务已达限额或暂时没有可用容量。",
              errorCode: "ERR_PROVIDER_RATE_LIMIT",
              vendorSessionId: "codex-fail-1",
            };
          },
          async interrupt() {},
          async close() {},
        };
      },
    },
  });
  try {
    const { task } = await service.call("task.create", {
      cwd,
      providerId: "codex",
      initialPrompt: "Trigger quota error",
    });
    await service.waitForIdle();
    const open = await service.call("task.open", { taskId: task.id });
    const failedEvent = open.events.find((e: any) => e.type === "segment.failed");
    assert.ok(failedEvent);
    assert.equal(failedEvent.payload.errorCode, "ERR_PROVIDER_QUOTA_EXCEEDED");
    assert.ok(failedEvent.payload.hint);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
