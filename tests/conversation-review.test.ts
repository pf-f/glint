import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAttachmentUploads } from "../packages/daemon/src/attachment-upload.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createParallelFiles } from "../packages/daemon/src/tasks/parallel-files.ts";
import { makeWritableForCleanup } from "../packages/daemon/src/tasks/parallel-files-storage.ts";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-conversation-review-")));
  const cwd = join(root, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "private.txt"), "local only");
  const sends: any[] = [];
  const uploads = createAttachmentUploads(root);
  const service = createTaskService({
    resolveAttachments: uploads.read,
    dataDir: join(root, "state"),
    parallel: {
      files: createParallelFiles(join(root, "copies")),
      async assertIsolation(child) { assert.notEqual(child, cwd); },
    },
    adapter: {
      async open(p) {
        const vendorSessionId = p.vendorSessionId || crypto.randomUUID();
        return {
          vendorSessionId,
          loadSession: true,
          async send(text, attachments) {
            sends.push({ text, attachments, cwd: p.cwd, config: p.frozenLaunch });
            return { status: "completed", vendorSessionId, vendorTurnId: crypto.randomUUID(),
              text: p.cwd === cwd ? "original answer" : "second opinion" };
          },
          async interrupt() {},
          async close() {},
        };
      },
    },
  });
  t.after(async () => {
    await service.shutdown();
    uploads.close();
    await makeWritableForCleanup(root);
    await rm(root, { recursive: true, force: true });
  });
  const call = (method: string, body: any) => service.call(method, { requestId: crypto.randomUUID(), ...body });
  assert.equal(service.parallelCapabilities().conversationReview, true);
  assert.equal(service.parallelCapabilities().conversationReviewAttachment, true);
  const { task } = await call("task.create", {
    cwd, providerId: "codex", modelId: "source", initialPrompt: "private question", attachments: ["private.txt"],
  });
  await service.waitForIdle();
  const original = () => call("task.open", { taskId: task.id });
  const reply = (await original()).events.find((e: any) => e.type === "agent.message");
  const prepare = (override = {}) => call("parallel.prepare", {
    sourceTaskId: task.id, mode: "review", reviewScope: "conversation", prompt: "check answer",
    members: [{ providerId: "codex", modelId: "reviewer" }], eventIds: [reply.id], ...override,
  });
  const waitFor = async (groupId: string, status: string) => {
    let group;
    for (const until = Date.now() + 10000; Date.now() < until;) {
      ({ group } = await call("parallel.get", { groupId }));
      if (group.members[0].status === status) return group.members[0];
      await sleep(15);
    }
    assert.fail(JSON.stringify(group?.members[0]));
  };
  const upload = (name: string, content: string) => {
    const bytes = Buffer.from(content);
    const {uploadId} = uploads.call({action: "begin", name, size: bytes.length});
    assert.ok(uploadId);
    uploads.call({action: "chunk", uploadId, offset: 0, base64: bytes.toString("base64")});
    const {reference} = uploads.call({action: "finish", uploadId});
    assert.ok(reference);
    return {reference, path: join(root, "uploads", uploadId)};
  };
  return { call, prepare, original, waitFor, sends, task, cwd, upload };
}

test("conversation review freezes only selected text and keeps the original task unchanged until manual adoption", async (t) => {
  const { call, prepare, original, waitFor, sends, task, cwd } = await fixture(t);
  const { group } = await prepare();
  const groupId = group.id, memberId = group.members[0].id;
  assert.equal(group.reviewScope, "conversation");
  assert.equal(group.filesCount, 0);
  assert.equal(group.bytes, 0);
  assert.deepEqual(await readdir(group.members[0].cwd), []);
  assert.deepEqual(group.material.attachments, []);
  assert.deepEqual(group.material.events.map((e: any) => e.text), ["original answer"]);
  assert.equal(sends.length, 1);
  await call("parallel.confirm", { groupId, digest: group.digest });
  const reviewer = await waitFor(groupId, "completed");
  await assert.rejects(call("parallel.close", { groupId, expectedSetup: "draft" }), { code: "ERR_GROUP_CHANGED" });
  assert.equal(sends.length, 2);
  assert.equal(sends[1].cwd, group.members[0].cwd);
  assert.match(sends[1].text, /original answer[\s\S]*check answer/);
  assert.doesNotMatch(sends[1].text, /private question|local only|private\.txt/);
  assert.deepEqual(sends[1].attachments, []);
  assert.equal(sends[1].config.permissionMode, "read_only");
  assert.equal(sends[1].config.parallelIsolation, true);
  assert.ok(!(await original()).events.some((e: any) => e.type === "parallel.adopted"));
  const adoption = { groupId, memberId, eventId: reviewer.outputEventId };
  const command = { ...adoption, requestId: crypto.randomUUID() };
  const receipt = await call("parallel.adopt", command);
  const retry = await call("parallel.adopt", command);
  const duplicate = await call("parallel.adopt", adoption);
  assert.equal(duplicate.adoptedEvent, undefined);
  const after = await original();
  assert.equal(after.task.activeSegmentId, task.activeSegmentId);
  const confirmed = after.events.find((e: any) => e.type === "parallel.confirmed").payload;
  assert.equal(confirmed.mode, "review");
  assert.equal(confirmed.reviewScope, "conversation");
  assert.equal(confirmed.manualOnly, false);
  const adopted = after.events.filter((e: any) => e.type === "parallel.adopted");
  assert.equal(adopted.length, 1);
  assert.equal(receipt.adoptedEvent.id, adopted[0].id);
  assert.deepEqual(receipt.adoptedEvent.payload, adopted[0].payload);
  assert.deepEqual(retry.adoptedEvent, receipt.adoptedEvent);
  assert.equal(adopted[0].payload.mode, "review");
  assert.equal(adopted[0].payload.text, "second opinion");
  assert.equal(adopted[0].payload.materialDigest, group.referenceDigest);
  assert.equal(sends.length, 2);
  await call("parallel.close", { groupId });
  assert.equal((await call("parallel.storage", { groupId })).state, "retained");
  await call("parallel.purgeFiles", { groupId, confirm: true, batches: [] });
  assert.equal((await call("parallel.storage", { groupId })).state, "released");
  assert.equal(await readFile(join(cwd, "private.txt"), "utf8"), "local only");
});

test("a review quotes both roles in source order and separates the current instructions", async (t) => {
  const { call, original, prepare, waitFor, sends } = await fixture(t);
  const events = (await original()).events.filter((e: any) => ["user.message", "agent.message"].includes(e.type));
  const { group } = await prepare({ eventIds: [events[1].id, events[0].id] });
  await call("parallel.confirm", { groupId: group.id, digest: group.digest });
  await waitFor(group.id, "completed");
  assert.match(sends[1].text, /原问题（用户） · \d+\n> private question\n\n原回答（来源助理） · \d+\n> original answer\n\n【材料结束】\n【本次复核要求】\n[\s\S]*check answer/);
  assert.doesNotMatch(sends[1].text, /private\.txt|local only/);
  assert.deepEqual(sends[1].attachments, []);
});

test("invalid conversation reviews never fall back to project copies or dispatch if the empty directory changes", async (t) => {
  const { call, prepare, waitFor, sends } = await fixture(t);
  for (const args of [{ eventIds: [] }, { attachments: ["private.txt"] }, { reviewScope: "typo" },
    { mode: "write", strategy: "durableCopy" }]) {
    await assert.rejects(prepare(args), { code: "ERR_REVIEW_SCOPE" });
  }
  await assert.rejects(prepare({ eventIds: ["missing"] }), { code: "ERR_INVALID" });
  const { group } = await prepare();
  await writeFile(join(group.members[0].cwd, "unexpected"), "extra");
  await call("parallel.confirm", { groupId: group.id, digest: group.digest });
  const member = await waitFor(group.id, "failed");
  assert.equal(member.errorCode, "ERR_PARALLEL_STALE");
  assert.equal(sends.length, 1);
});

test("a single uploaded file may be the entire review, even after the upload cache is removed", async (t) => {
  const { call, prepare, waitFor, sends, upload } = await fixture(t);
  const file = upload("说明.txt", "check only this text");
  const { group } = await prepare({ eventIds: [], attachments: [file.reference] });
  assert.equal(group.material.events.length, 0);
  assert.equal(group.material.attachments.length, 1);
  assert.equal(group.material.attachments[0].name, "说明.txt");
  assert.ok(!("bytesBase64" in group.material.attachments[0]));
  assert.deepEqual(await readdir(group.members[0].cwd), []);
  await rm(file.path, { recursive: true });
  await call("parallel.confirm", { groupId: group.id, digest: group.digest });
  await waitFor(group.id, "completed");
  assert.equal(sends.length, 2);
  assert.doesNotMatch(sends[1].text, /private question|original answer|local only|private\.txt/);
  assert.equal(sends[1].attachments.length, 1);
  assert.equal(Buffer.from(sends[1].attachments[0].bytesBase64, "base64").toString(), "check only this text");
});

test("conversation review refuses non-inline files, duplicate uploads and workspace paths", async (t) => {
  const { prepare, sends, upload } = await fixture(t);
  const doc = upload("report.pdf", "%PDF-1.4");
  const long = upload("text.txt", "x".repeat(128 * 1024 + 1));
  for (const attachments of [[doc.reference], [long.reference]])
    await assert.rejects(prepare({ attachments }), { code: "ERR_REVIEW_ATTACHMENT" });
  for (const attachments of [[doc.reference, doc.reference], ["private.txt"], ["upload:fake:malformed"]])
    await assert.rejects(prepare({ attachments }), { code: "ERR_REVIEW_SCOPE" });
  assert.equal(sends.length, 1);
});
