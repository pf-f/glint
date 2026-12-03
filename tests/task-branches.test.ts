import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import type {
  TaskAdapter,
  ProviderHooks,
} from "../packages/protocol/src/tasks.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "glint-branch-")),
    cwd = join(root, "workspace"),
    dataDir = join(root, "state");
  mkdirSync(cwd);
  const opens: any[] = [],
    sends: any[] = [];
  const behavior: {
    wrongId?: boolean;
    fixedId?: string;
    pause?: (hooks: ProviderHooks) => Promise<void>;
    resume?: boolean;
    refuse?: boolean;
  } = {};
  const adapter: TaskAdapter = {
    async open(p, hooks) {
      opens.push({ ...p });
      if (p.vendorSessionId && behavior.refuse)
        throw Object.assign(new Error("not found"), {
          code: "ERR_BRANCH_UNAVAILABLE",
          delivery: "not_sent",
        });
      const id =
        behavior.fixedId ||
        (!behavior.wrongId && p.vendorSessionId) ||
        "native-" + opens.length;
      return {
        vendorSessionId: id,
        loadSession: behavior.resume ?? true,
        async close() {},
        async interrupt() {},
        async send(text, files) {
          sends.push({ id, text, files });
          await behavior.pause?.(hooks);
          hooks.onEvent({
            type: "provider.turn",
            vendorSessionId: id,
            vendorTurnId: "turn-" + sends.length,
          });
          return {
            status: "completed",
            text: "report " + sends.length,
            vendorSessionId: id,
            vendorTurnId: "turn-" + sends.length,
          };
        },
      };
    },
  };
  const terminalTasks = new Set<string>();
  const start = () =>
    createTaskService({
      dataDir,
      adapter,
      canArchiveTask: (id) => !terminalTasks.has(id),
    });
  let service = start();
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = (method: string, p: any = {}) => service.call(method, p);
  const wait = () => service.waitForIdle();
  const create = async (p: any = {}) => {
    const result = await call("task.create", {
      cwd,
      initialPrompt: "secret starting request",
      providerId: "codex",
      modelId: "A",
      ...p,
    });
    await wait();
    return result;
  };
  const preview = (taskId: string, modelId: string, extra: any = {}) =>
    call("handoff.preparePreview", {
      taskId,
      toProviderId: "codex",
      toModelId: modelId,
      ...extra,
    });
  const confirm = (draft: any, requestId?: string) =>
    call("handoff.confirm", {
      handoffId: draft.handoffDraft.id,
      digest: draft.digest,
      requestId,
    });
  const relay = async (taskId: string, modelId: string, extra: any = {}) => {
    const draft = await preview(taskId, modelId, extra);
    const result = await confirm(draft);
    await wait();
    return { ...draft, ...result };
  };
  return {
    cwd,
    dataDir,
    call,
    wait,
    create,
    preview,
    confirm,
    relay,
    opens,
    sends,
    behavior,
    terminalTasks,
    reopen(pre?: () => void) {
      service.close();
      pre?.();
      service = start();
    },
  };
}

test("short task names omit long tokens, preserve explicit names and can be edited", async t => {
  const f = fixture(t);
  const prompt = "核对文件 ABCD123456789ABC，汇总后给我答复。\n详细要求";
  const { task } = await f.create({ initialPrompt: prompt });
  const current = () => f.call("task.open", { taskId: task.id });
  assert.equal((await current()).task.title, "核对文件 …，汇总后给我答复。");
  assert.ok(f.sends[0].text.includes(prompt));
  await f.call("task.update", { taskId: task.id, title: "文件汇总" });
  assert.equal((await current()).task.title, "文件汇总");
  const explicit = await f.create({ title: "已有标题", initialPrompt: prompt });
  assert.equal(explicit.task.title, "已有标题");
});

test("repeat file reads follow only the explicitly authorized native branch", {timeout:10000}, async t => {
  const f = fixture(t), {task} = await f.create();
  writeFileSync(join(f.cwd,"facts.txt"),"fixture");
  let count = 0;
  f.behavior.pause = async hooks => {
    await hooks.onApproval({id:String(++count),method:"session/request_permission",detail:{
      options:[{kind:"allow_once"}],toolCall:{kind:"read",name:"read_file",rawInput:{path:"facts.txt"}},
    }});
  };
  async function approve(decision: string) {
    for (let i=0;i<150;i++) {
      const {pendingApprovals} = await f.call("task.open",{taskId: task.id});
      if (pendingApprovals.length) {
        assert.equal(pendingApprovals[0].canRememberBranchRead,true);
        await f.call("approval.resolve",{approvalId:pendingApprovals[0].id,decision});
        return;
      }
      await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.fail("missing file approval");
  }
  await f.call("task.sendPrompt",{taskId:task.id,prompt:"read facts"});
  await approve("allow_branch_read");
  await f.wait();
  await f.confirm(await f.preview(task.id,"B",{toProviderId:"antigravity"}));
  await approve("allow_once");
  await f.wait();
  await f.relay(task.id,"A");
  assert.equal(count,3);
  await f.confirm(await f.preview(task.id,"A",{branchMode:"new"}));
  await approve("deny");
  await f.wait();
});

test("each provider resumes its acknowledged context and a fresh session becomes recent", async (t) => {
  const f = fixture(t),
    a = await f.create(),
    taskId = a.task.id;
  const first = a.segment.branchId;
  const b = await f.relay(taskId, "B", { toProviderId:"antigravity", userExtraNote: "B instruction" });
  assert.equal(b.handoffDraft.branch.mode, "new");
  const preview = await f.preview(taskId, "A", { requestId: "preview" });
  const copy = await f.preview(taskId, "A", { requestId: "preview" });
  assert.equal(copy.handoffDraft.id, preview.handoffDraft.id);
  assert.equal(preview.handoffDraft.branch.id, first);
  assert.match(preview.handoffDraft.compiledPrompt, /report 2/);
  assert.match(preview.handoffDraft.compiledPrompt, /B instruction/);
  assert.doesNotMatch(
    preview.handoffDraft.compiledPrompt,
    /secret starting request|report 1/,
  );
  assert.equal(f.opens.length, 2);
  const edit = {
    handoffId: preview.handoffDraft.id,
    expectedDigest: preview.digest,
    editedPrompt: "edited and frozen verbatim",
    requestId: "edit",
  };
  const amended = await f.call("handoff.updatePreview", edit);
  assert.notEqual(amended.digest, preview.digest);
  assert.equal(
    (await f.call("handoff.updatePreview", edit)).handoffDraft.id,
    amended.handoffDraft.id,
  );
  await assert.rejects(f.confirm(preview), /失效/);
  await Promise.all([
    f.confirm(amended, "confirm-once"),
    f.confirm(amended, "confirm-once"),
  ]);
  await f.wait();
  assert.equal(f.sends.length, 3);
  assert.equal(f.sends[2].text, edit.editedPrompt);
  assert.equal(f.opens[2].vendorSessionId, f.sends[0].id);
  assert.equal(f.opens[2].storageScopeId, f.opens[0].storageScopeId);
  assert.equal(
    (await f.confirm(amended, "confirm-once")).handoff.state,
    "delivered",
  );
  const fresh = await f.preview(taskId, "A", { branchMode: "new" });
  await f.call("handoff.cancel", { handoffId: fresh.handoffDraft.id });
  assert.equal(
    (await f.call("task.branches", { taskId, modelId: "A" })).recentBranchId,
    first,
  );
  const a2 = await f.relay(taskId, "A", { branchMode: "new" });
  assert.notEqual(a2.newSegment.branchId, first);
  assert.equal(f.opens.at(-1).vendorSessionId, undefined);
  await f.relay(taskId, "B");
  f.reopen();
  const latest = await f.relay(taskId, "A");
  assert.equal(latest.newSegment.branchId, a2.newSegment.branchId);
  const older = await f.relay(taskId, "A", {
    branchMode: "resume",
    branchId: first,
  });
  assert.equal(older.newSegment.branchId, first);
  assert.equal(f.opens.at(-1).vendorSessionId, f.sends[0].id);
  const different = await f.preview(taskId, "A", {
    permissionMode: "read_only",
  });
  assert.equal(different.handoffDraft.branch.mode, "new");
  await assert.rejects(
    f.preview(taskId, "A", {
      permissionMode: "read_only",
      branchMode: "resume",
      branchId: first,
    }),
    /不兼容/,
  );
});

test("missing session or different native identity rejects before dispatch, never opens a new fallback", async (t) => {
  const f = fixture(t),
    a = await f.create(),
    taskId = a.task.id;
  await f.relay(taskId, "B");
  f.behavior.wrongId = true;
  const p = await f.preview(taskId, "A");
  await f.confirm(p);
  await f.wait();
  const opened = await f.call("task.open", { taskId });
  assert.equal(opened.task.status, "failed");
  assert.equal(f.sends.length, 2);
  assert.equal(
    opened.events.filter((e: any) => e.type === "delivery.dispatching").length,
    2,
  );
  assert.equal(
    (await f.call("task.branches", { taskId, providerId:"codex" })).branches[0]
      .health,
    "unavailable",
  );
  assert.equal((await f.confirm(p)).handoff.state, "rejected");
  f.behavior.wrongId = false;
  await assert.rejects(f.preview(taskId, "A"), /核实/);
  assert.equal((await f.preview(taskId,"A",{branchMode:"new"})).handoffDraft.branch.mode, "new");
});

test("handoff preserves an exact model's requested reasoning level and supports an explicit provider default", async t => {
  const f = fixture(t);
  const first = await f.create({ reasoningEffort:"high" });
  const id = first.task.id;
  const second = await f.relay(id, "B", { toReasoningEffort:"low" });
  assert.equal(second.newSegment.reasoningEffort, "low");
  assert.equal(f.opens.at(-1).reasoningEffort, "low");

  const back = await f.preview(id, "A");
  assert.equal(back.handoffDraft.toReasoningEffort, "high");
  assert.equal(back.handoffDraft.branch.id, first.segment.branchId);
  await f.confirm(back);
  await f.wait();
  assert.equal(f.opens.at(-1).reasoningEffort, "high");
  assert.equal(f.opens.at(-1).vendorSessionId, f.sends[0].id);

  const edited = await f.preview(id, "B");
  const reset = await f.call("handoff.updatePreview", {
    handoffId: edited.handoffDraft.id, expectedDigest:edited.digest, toReasoningEffort:"",
  });
  assert.equal(reset.handoffDraft.toModelId, "B");
  assert.equal(reset.handoffDraft.toReasoningEffort, "");
  assert.notEqual(reset.digest, edited.digest);
  await f.confirm(reset);
  await f.wait();
  assert.equal(f.opens.at(-1).reasoningEffort, undefined);
  const rows = (await f.call("task.branches", { taskId:id })).branches;
  assert.equal(rows.length,1);
  assert.equal(first.segment.branchId,second.newSegment.branchId);
  assert.equal(rows[0].reasoningEffort, null);
  assert.equal(f.opens.at(-1).vendorSessionId,f.sends[0].id);
  const detail = await f.call("task.open", { taskId:id });
  assert.equal(detail.events.filter((e:any) => e.type==="handoff.committed").at(-1).payload.fromReasoningEffort, "high");
});

test("only explicitly chosen source material enters the independent task; frozen bytes and paths stay distinct", async (t) => {
  const f = fixture(t),
    a = await f.create(),
    taskId = a.task.id;
  await f.call("task.sendPrompt", {
    taskId,
    prompt: "do not copy this message",
  });
  await f.wait();
  const opened = await f.call("task.open", { taskId });
  const event = opened.events.find((e: any) => e.type === "agent.message");
  writeFileSync(join(f.cwd, "attached.txt"), "frozen byte");
  writeFileSync(join(f.cwd, "path.txt"), "path only secret");
  const params = {
    sourceTaskId: taskId,
    eventIds: [event.id],
    references: ["path.txt"],
    attachments: ["attached.txt"],
    sourceSeq: opened.task.lastEventSeq,
    requestId: "cite",
  };
  const r = (await f.call("task.prepareReference", params)).reference;
  assert.equal(
    (await f.call("task.prepareReference", params)).reference.id,
    r.id,
  );
  writeFileSync(join(f.cwd, "attached.txt"), "new bytes");
  assert.equal(r.attachments[0].bytesBase64, undefined);
  await assert.rejects(
    f.create({ referenceId: r.id, referenceDigest: "wrong" }),
    /指纹/,
  );
  const newTask = await f.create({
    referenceId: r.id,
    referenceDigest: r.digest,
    initialPrompt: "fresh",
  });
  assert.notEqual(newTask.segment.branchId, a.segment.branchId);
  assert.equal(f.opens.at(-1).vendorSessionId, undefined);
  const actual = f.sends.at(-1);
  assert.match(actual.text, /report 1/);
  assert.doesNotMatch(
    actual.text,
    /do not copy|secret starting|path only secret/,
  );
  assert.equal(
    Buffer.from(actual.files[0].bytesBase64, "base64").toString(),
    "frozen byte",
  );
  assert.match(actual.text, /path.txt/);
  await assert.rejects(
    f.preview(newTask.task.id, "A", {
      branchMode: "resume",
      branchId: a.segment.branchId,
    }),
    /不兼容/,
  );
  assert.deepEqual(
    (
      await f.call("task.list", {
        workspaceId: a.task.workspaceId,
        taskIds: [taskId],
      })
    ).tasks.map((x: any) => x.id),
    [taskId],
  );
  assert.deepEqual((await f.call("task.list", { taskIds: [] })).tasks, []);
  const tail = await f.call("task.open", { taskId, tail: true, limit: 3 });
  const prev = await f.call("events.list", {
    taskId,
    beforeSeq: tail.firstSeq,
    limit: 3,
  });
  assert.deepEqual(
    [...prev.events, ...tail.events].map((e) => e.seq),
    opened.events.slice(-6).map((e: any) => e.seq),
  );
  assert.equal(prev.hasOlder, true);
});

test("workspace and task archive independently gate writer and invalidate old previews and pending approvals", async (t) => {
  const f = fixture(t),
    a = await f.create(),
    b = await f.create(),
    taskId = a.task.id,
    workspaceId = a.task.workspaceId;
  f.terminalTasks.add(taskId);
  await assert.rejects(
    f.call("task.update", { taskId, archived: true }),
    /终端/,
  );
  await assert.rejects(
    f.call("workspace.update", { workspaceId, archived: true }),
    /终端/,
  );
  f.terminalTasks.delete(taskId);
  const previous = await f.preview(taskId, "B");
  await f.call("task.update", { taskId: b.task.id, archived: true });
  await f.call("workspace.update", { workspaceId, archived: true });
  await assert.rejects(
    f.call("task.sendPrompt", { taskId, prompt: "blocked" }),
    /归档/,
  );
  await assert.rejects(f.create(), /归档/);
  const archived = await f.call("task.open", { taskId });
  assert.equal(archived.task.archived, false);
  assert.equal(archived.task.workspaceArchived, true);
  assert.equal(
    (await f.call("task.list", { taskIds: [taskId] })).tasks[0]
      .workspaceArchived,
    true,
  );
  await f.call("workspace.update", { workspaceId, archived: false });
  await assert.rejects(f.confirm(previous), /失效/);
  await assert.rejects(
    f.call("task.sendPrompt", { taskId: b.task.id, prompt: "blocked" }),
    /归档/,
  );
  let reached!: () => void;
  const pending = new Promise<void>((resolve) => {
    reached = resolve;
  });
  f.behavior.pause = async (h) => {
    const response = h.onApproval({
      id: "request",
      kind: "execute",
      summary: "test",
    });
    reached();
    await response;
  };
  await f.call("task.sendPrompt", { taskId, prompt: "wait" });
  await pending;
  await assert.rejects(
    f.call("task.update", { taskId, archived: true }),
    /审批/,
  );
  await assert.rejects(
    f.call("workspace.update", { workspaceId, archived: true }),
    /审批/,
  );
  const opened = await f.call("task.open", { taskId });
  assert.equal(opened.task.pendingCount, 1);
  assert.equal(
    (await f.call("task.list", { taskIds: [taskId] })).tasks[0].attentionReason,
    opened.task.attentionReason,
  );
  await f.call("approval.resolve", {
    approvalId: opened.pendingApprovals[0].id,
    decision: "deny",
  });
  await f.wait();
  await f.call("task.update", { taskId, archived: true });
  assert.equal(
    (await f.call("task.list", { archived: true, workspaceId })).tasks.length,
    2,
  );
});

test("v2 migration preserves identity, historical scope, archive flags and backup; unverified native sessions require explicit selection", async (t) => {
  const f = fixture(t),
    a = await f.create(),
    taskId = a.task.id;
  const oldId = f.sends[0].id,
    segmentId = a.segment.id;
  f.reopen(() => {
    const db = new DatabaseSync(join(f.dataDir, "host.sqlite"));
    db.exec(`PRAGMA foreign_keys=OFF; DROP TRIGGER owned_segment_branch; DROP INDEX segments_branch;
    DROP INDEX task_archived_workspace; ALTER TABLE segments DROP COLUMN branchId;
    DROP TABLE branches; DROP TABLE referenceSnapshots; ALTER TABLE tasks DROP COLUMN archiveVersion;
    ALTER TABLE workspaces DROP COLUMN archiveVersion; ALTER TABLE workspaces DROP COLUMN isScratch; PRAGMA user_version=2`);
    db.close();
  });
  const branch = (await f.call("task.branches", { taskId })).branches[0];
  assert.equal(branch.id, segmentId);
  assert.equal(branch.health, "unknown");
  await assert.rejects(
    f.call("task.sendPrompt", { taskId, prompt: "first verify old session" }),
    /无法安全续接/,
  );
  assert.equal((await f.preview(taskId, "A")).handoffDraft.branch.mode, "new");
  const loaded = await f.relay(taskId, "A", {
    branchMode: "resume",
    branchId: branch.id,
  });
  assert.equal(loaded.newSegment.branchId, segmentId);
  assert.equal(f.opens.at(-1).storageScopeId, segmentId);
  assert.equal(f.opens.at(-1).nativeStorageRoute, "legacy_codex");
  assert.equal(f.opens.at(-1).vendorSessionId, oldId);
  assert.equal(
    (await f.call("task.branches", { taskId })).branches[0].health,
    "healthy",
  );
  assert.equal(
    (await f.preview(taskId, "A")).handoffDraft.branch.id,
    segmentId,
  );
  const fresh = await f.create({
    nativeStorageRoute: "legacy_codex",
    vendorSessionId: oldId,
  });
  assert.notEqual(fresh.segment.branchId, segmentId);
  assert.equal(f.opens.at(-1).nativeStorageRoute, undefined);
  assert.equal(f.opens.at(-1).vendorSessionId, undefined);
  const backup = readdirSync(join(f.dataDir, "backups")).find((s) =>
    s.startsWith("host-v2-"),
  )!;
  const old = new DatabaseSync(join(f.dataDir, "backups", backup), {
    readOnly: true,
  });
  assert.equal(old.prepare("PRAGMA user_version").get()?.user_version, 2);
  assert.equal(
    old
      .prepare("SELECT vendorSessionId FROM segments WHERE id=?")
      .get(segmentId)?.vendorSessionId,
    oldId,
  );
  old.close();
});

test("a repeated native ID cannot bind independent tasks even before their first receipt", async (t) => {
  const f = fixture(t);
  let ready!: () => void, finish!: () => void;
  const started = new Promise<void>((r) => {
      ready = r;
    }),
    blocked = new Promise<void>((r) => {
      finish = r;
    });
  f.behavior.fixedId = "erroneously-reused-native-session";
  f.behavior.pause = async () => {
    ready();
    await blocked;
  };
  const first = await f.call("task.create", {
    cwd: f.cwd,
    providerId: "codex",
    modelId: "A",
    permissionMode: "read_only",
    initialPrompt: "first",
  });
  await started;
  const other = await f.call("task.create", {
    cwd: f.cwd,
    providerId: "codex",
    modelId: "A",
    permissionMode: "read_only",
    initialPrompt: "second",
  });
  finish();
  await f.wait();
  const expected = await f.call("task.open", { taskId: first.task.id }),
    prevented = await f.call("task.open", { taskId: other.task.id });
  assert.equal(expected.task.status, "completed");
  assert.equal(prevented.task.status, "failed");
  assert.equal(
    prevented.events.some((e: any) => e.type === "delivery.dispatching"),
    false,
  );
  assert.equal(f.sends.length, 1);
});
