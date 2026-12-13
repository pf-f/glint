import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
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
import { createTaskService, type TaskServiceOptions } from "../packages/daemon/src/tasks/service.ts";
import { createAttachmentUploads } from "../packages/daemon/src/attachment-upload.ts";
import type {
  TaskAdapter,
  ProviderHooks,
} from "../packages/protocol/src/tasks.ts";

function fixture(t: TestContext, inspectNativeSession?: TaskServiceOptions["inspectNativeSession"]) {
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
    publish?: TaskServiceOptions["publish"];
    resume?: boolean;
    refuse?: boolean;
    rejectNextOpen?: boolean;
    rejectionMessage?: string;
    reply?: string;
    verifiedIdle?: boolean;
  } = {};
  const adapter: TaskAdapter = {
    async open(p, hooks) {
      opens.push({ ...p });
      if (behavior.rejectNextOpen) {
        behavior.rejectNextOpen = false;
        throw Object.assign(new Error(behavior.rejectionMessage ?? "provider unavailable"), { delivery: "not_sent" });
      }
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
        verifiedIdle: behavior.verifiedIdle,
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
            text: behavior.reply ?? "report " + sends.length,
            vendorSessionId: id,
            vendorTurnId: "turn-" + sends.length,
          };
        },
      };
    },
  };
  const terminalTasks = new Set<string>();
  const uploads = createAttachmentUploads(join(root, "uploads-state"));
  const start = () =>
    createTaskService({
      dataDir,
      adapter,
      publish: event => behavior.publish?.(event),
      resolveAttachments: uploads.read,
      attachmentDataDir: join(root, "uploads-state"),
      inspectNativeSession,
      canArchiveTask: (id) => !terminalTasks.has(id),
    });
  let service = start();
  t.after(() => {
    service.close();
    uploads.close();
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
    recoverInterruptedBranches: () => service.recoverInterruptedBranches(),
    create,
    preview,
    confirm,
    relay,
    opens,
    adapter,
    sends,
    behavior,
    terminalTasks,
    upload: uploads.call,
    reopen(pre?: () => void) {
      service.close();
      pre?.();
      service = start();
    },
  };
}

test("startup verifies idle native identity before restoring an interrupted branch without replaying its delivery", async t => {
  let requiresIdleConfirmation = false;
  const f = fixture(t, async () => ({ cursor: "last-turn", messages: [], gap: false, requiresIdleConfirmation, binary: "/fixture/codex" }));
  const { task, segment } = await f.create();
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const releasePromise = new Promise<void>(resolve => { release = resolve; });
  f.behavior.pause = async hooks => {
    hooks.onEvent({ type: "provider.session", vendorSessionId: f.sends[0].id, processId: 2_147_483_647 });
    entered();
    await releasePromise;
  };
  const params = { taskId: task.id, prompt: "may have been delivered", requestId: "crash-source" };
  await f.call("task.sendPrompt", params);
  await enteredPromise;
  f.reopen();
  release();
  f.behavior.pause = undefined;
  assert.equal((await f.call("task.open", { taskId: task.id })).task.status, "status_uncertain");
  assert.equal(await f.recoverInterruptedBranches(), 0);
  assert.equal(f.opens.length, 1);
  requiresIdleConfirmation = true;
  assert.equal(await f.recoverInterruptedBranches(), 0);
  assert.equal((await f.call("task.open", { taskId: task.id })).task.status, "status_uncertain");
  f.behavior.verifiedIdle = true;
  assert.equal(await f.recoverInterruptedBranches(), 1);
  assert.equal(await f.recoverInterruptedBranches(), 0);
  assert.equal(f.opens.length, 3);
  assert.equal(f.opens[2].vendorSessionId, f.sends[0].id);
  assert.equal(f.sends.length, 2);
  const detail = await f.call("task.open", { taskId: task.id });
  assert.equal(detail.task.status, "interrupted");
  assert.equal(detail.task.activeSegmentId, segment.id);
  assert.equal(detail.events.findLast((e: any) => e.type === "branch.restored").payload.startupProbe, true);
  const fork = await f.call("task.prepareReference", { sourceTaskId: task.id, throughHistory: true });
  assert.doesNotMatch(fork.reference.compiledPrompt, /may have been delivered/);
  await assert.rejects(f.call("task.sendPrompt", params), { code: "ERR_DELIVERY_UNCERTAIN" });
});

test("targeted prompts switch providers once and resume from the acknowledged branch cursor", async t => {
  const f = fixture(t);
  const { task, segment } = await f.create({ initialPrompt: "first <context> & details" });
  const input = {
    taskId: task.id,
    expectedSegmentId: segment.id,
    requestId: "switch-to-agy",
    prompt: "continue with Gemini",
    target: { providerId: "antigravity", modelId: "B" },
  };
  const [sent, repeated] = await Promise.all([
    f.call("task.sendPrompt", input),
    f.call("task.sendPrompt", input),
  ]);
  assert.equal(sent.dispatchId, repeated.dispatchId);
  await f.wait();
  assert.equal(f.sends.length, 2);
  assert.equal(f.opens[1].providerId, "antigravity");
  assert.equal(f.opens[1].vendorSessionId, undefined);
  assert.match(f.sends[1].text, /<chat-history-summary>\n\[User\] first &lt;context&gt; &amp; details\n\[Assistant\] report 1\n<\/chat-history-summary>/);
  assert.match(f.sends[1].text, /continue with Gemini$/);
  assert.equal((await f.call("task.promptHistory", { taskId: task.id })).items[0].text, input.prompt);

  f.reopen();
  assert.equal((await f.call("task.sendPrompt", input)).deliveryState, "delivered");
  const returned = await f.call("task.sendPrompt", {
    taskId: task.id,
    prompt: "back to Codex",
    target: { providerId: "codex", modelId: "A" },
  });
  await f.wait();
  assert.equal(f.opens[2].vendorSessionId, f.sends[0].id);
  assert.match(f.sends[2].text, /<chat-history-summary>\n\[User\] continue with Gemini\n\[Assistant\] report 2\n<\/chat-history-summary>/);
  assert.doesNotMatch(f.sends[2].text, /first|report 1/);
  const opened = await f.call("task.open", { taskId: task.id });
  const switches = opened.events.filter((e: any) => e.type === "handoff.committed");
  assert.equal(switches.length, 2);
  assert.equal(switches[1].payload.silent, true);
  assert.equal(switches[1].payload.handoffId, returned.handoffId);
  assert.equal(switches[1].payload.branchId, segment.branchId);
  assert.doesNotMatch(switches[1].payload.summaryMarkdown, /back to Codex/);
});

test("targeted model and reasoning changes resume the same native session without repeating history", async t => {
  const f = fixture(t);
  const {task, segment} = await f.create({ reasoningEffort: "high" });
  await f.call("task.sendPrompt", {
    taskId: task.id,
    prompt: "change model",
    target: { providerId: "codex", modelId: "B", reasoningEffort: "low" },
  });
  await f.wait();
  assert.equal(f.opens[1].modelId, "B");
  assert.equal(f.opens[1].reasoningEffort, "low");
  assert.equal(f.opens[1].vendorSessionId, f.sends[0].id);
  assert.equal(f.sends[1].text, "change model");
  assert.equal((await f.call("task.branches", {taskId: task.id})).recentBranchId, segment.branchId);
});

test("silent handoff bounds summary at 100,000 characters and drops tool outputs", async t => {
  const f = fixture(t);
  f.behavior.reply = "start " + "<&".repeat(120_000) + " tail";
  f.behavior.pause = async hooks => {
    hooks.onEvent({ type: "tool.finished", name: "Read\nfile", ok: true, output: "raw tool output" });
  };
  const {task} = await f.create();
  f.behavior.reply = undefined;
  f.behavior.pause = undefined;
  await f.call("task.sendPrompt", {
    taskId: task.id,
    prompt: "continue",
    target: { providerId: "antigravity", modelId: "B" },
  });
  await f.wait();
  const summary = f.sends[1].text.split("\n\ncontinue")[0];
  assert.ok(summary.length <= 100_000);
  assert.match(summary, /^<chat-history-summary>\n\[User\] secret starting request\n\[Earlier chat history omitted\]\n\[Assistant\] start /);
  assert.match(summary, / tail\n<\/chat-history-summary>$/);
  assert.doesNotMatch(summary, /raw tool output/);

  f.behavior.pause = async hooks => {
    hooks.onEvent({ type: "tool.finished", name: "Read\nfile", ok: true, output: "raw tool output" });
  };
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "read the file" });
  await f.wait();
  f.behavior.pause = undefined;
  await f.call("task.sendPrompt", {
    taskId: task.id,
    prompt: "check the result",
    target: { providerId: "codex", modelId: "A" },
  });
  await f.wait();
  assert.match(f.sends[3].text, /\[Tool\] Read file \(completed\)/);
  assert.doesNotMatch(f.sends[3].text, /raw tool output/);
});

test("a rejected silent switch keeps its editable prompt and history for a deliberate retry", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, "protected"));
  writeFileSync(join(f.cwd, "protected", "notes.txt"), "locked content");
  await f.call("fs.setProtectedPaths", { cwd: f.cwd, protectedPaths: ["protected"] });
  const {task} = await f.create();
  f.behavior.rejectNextOpen = true;
  const request = {
    taskId: task.id,
    requestId: "reject-switch",
    prompt: "continue after switching",
    target: { providerId: "antigravity", modelId: "B", permissionMode: "read_only" },
  };
  const sent = await f.call("task.sendPrompt", request);
  await f.wait();
  assert.equal(f.sends.length, 1);
  assert.equal(f.opens[1].permissionMode, "read_only");
  await assert.rejects(f.call("task.sendPrompt", request), { code: "ERR_DELIVERY_REJECTED" });
  const {draft} = await f.call("task.recoverDraft", { taskId: task.id, dispatchId: sent.dispatchId });
  assert.equal(draft.text, request.prompt);
  await assert.rejects(f.call("task.sendPrompt", {
    ...request, requestId: "retry-switch-blocked", attachments: ["protected/notes.txt"],
  }), { code: "ERR_HANDOFF_MATERIAL" });
  await f.call("task.sendPrompt", { ...request, requestId: "retry-switch", prompt: "edited retry" });
  await f.wait();
  assert.match(f.sends[1].text, /\[User\] secret starting request/);
  assert.match(f.sends[1].text, /edited retry$/);
  assert.doesNotMatch(f.sends[1].text, /continue after switching/);
  const fork = await f.call("task.prepareReference", { sourceTaskId: task.id, throughHistory: true });
  const manual = await f.preview(task.id, "A", { branchMode: "new" });
  await f.call("task.sendPrompt", {
    taskId: task.id, prompt: "verify", target: { providerId: "codex", modelId: "A" },
  });
  await f.wait();
  for (const text of [fork.reference.compiledPrompt, manual.handoffDraft.compiledPrompt, f.sends.at(-1).text]) {
    assert.doesNotMatch(text, /continue after switching/);
    assert.equal(text.split("edited retry").length, 2);
  }
});

test("silent and explicit handoffs apply the same workspace attachment policy and allow uploads", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, "protected"));
  writeFileSync(join(f.cwd, "protected", "notes.txt"), "locked content");
  writeFileSync(join(f.cwd, ".env"), "private configuration");
  await f.call("fs.setProtectedPaths", { cwd: f.cwd, protectedPaths: ["protected"] });
  const { task, segment } = await f.create();
  for (const path of ["protected/notes.txt", ".env"]) {
    await assert.rejects(f.preview(task.id, "B", { toProviderId: "antigravity", attachments: [path] }),
      { code: "ERR_HANDOFF_MATERIAL" });
    await assert.rejects(f.call("task.sendPrompt", {
      taskId: task.id, expectedSegmentId: segment.id, prompt: "continue", attachments: [path],
      target: { providerId: "antigravity", modelId: "B" },
    }), { code: "ERR_HANDOFF_MATERIAL" });
  }
  assert.equal((await f.call("task.open", { taskId: task.id })).segments.length, 1);
  const bytes = Buffer.from("ordinary uploaded contents");
  const { uploadId } = f.upload({ action: "begin", name: "picked.txt", size: bytes.length });
  assert.ok(uploadId);
  f.upload({ action: "chunk", uploadId, offset: 0, base64: bytes.toString("base64") });
  const { reference } = f.upload({ action: "finish", uploadId });
  assert.ok(reference);
  await f.call("task.sendPrompt", {
    taskId: task.id, expectedSegmentId: segment.id, prompt: "continue", attachments: [reference],
    target: { providerId: "antigravity", modelId: "B" },
  });
  await f.wait();
  assert.equal(f.sends[1].files[0].name, "picked.txt");
  assert.deepEqual(Buffer.from(f.sends[1].files[0].bytesBase64, "base64"), bytes);

  const fork = await f.call("task.prepareReference", { sourceTaskId: task.id, throughHistory: true });
  const manual = await f.preview(task.id, "A", { branchMode: "new" });
  await f.call("task.sendPrompt", {
    taskId: task.id, prompt: "without file", relayFiles: [], target: { providerId: "codex", modelId: "A" },
  });
  await f.wait();
  for (const text of [fork.reference.compiledPrompt, manual.handoffDraft.compiledPrompt, f.sends.at(-1).text]) {
    assert.match(text, /以本次实际收到的附件为准/);
    assert.doesNotMatch(text, /picked.txt|ordinary uploaded contents|upload:/);
  }
  assert.deepEqual(f.sends.at(-1).files ?? [], []);
});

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

test("a fork freezes chat history up to the selected turn in a fresh provider session", async (t) => {
  const f = fixture(t);
  const source = await f.create();
  const current = await f.call("task.open", { taskId: source.task.id });
  const turn = current.events.find((event: any) => event.type === "agent.message");
  await f.call("task.sendPrompt", { taskId: source.task.id, prompt: "a later confidential message" });
  await f.wait();

  const { reference } = await f.call("task.prepareReference", {
    sourceTaskId: source.task.id, sourceSeq: turn.seq, throughHistory: true,
  });
  assert.match(reference.compiledPrompt, /<chat-history-summary>/);
  assert.match(reference.compiledPrompt, /secret starting request/);
  assert.match(reference.compiledPrompt, /report 1/);
  assert.doesNotMatch(reference.compiledPrompt, /later confidential message/);

  const fork = await f.create({
    referenceId: reference.id, referenceDigest: reference.digest, initialPrompt: "review from here",
  });
  assert.notEqual(fork.task.id, source.task.id);
  assert.notEqual(fork.segment.branchId, source.segment.branchId);
  assert.match(f.sends.at(-1).text, /<chat-history-summary>/);
  assert.match(f.sends.at(-1).text, /review from here/);
  assert.doesNotMatch(f.sends.at(-1).text, /later confidential message/);

  f.reopen();
  const taskId = fork.task.id;
  await f.call("task.sendPrompt", {
    taskId, prompt: "consult another assistant", target: { providerId: "antigravity", modelId: "B" },
  });
  await f.wait();
  const switched = f.sends.at(-1).text;
  const manual = await f.preview(taskId, "A", { branchMode: "new" });
  const nested = await f.call("task.prepareReference", { sourceTaskId: taskId, throughHistory: true });
  for (const text of [switched, manual.handoffDraft.compiledPrompt, nested.reference.compiledPrompt]) {
    assert.equal(text.split("secret starting request").length, 2);
    assert.equal(text.split("review from here").length, 2);
    assert.equal(text.split("consult another assistant").length, 2);
    assert.doesNotMatch(text, /later confidential message|&lt;chat-history-summary/);
  }
  assert.equal(nested.reference.compiledPrompt.split("<chat-history-summary>").length, 2);
  await f.call("task.sendPrompt", {
    taskId, prompt: "resume here", target: { providerId: "codex", modelId: "A" },
  });
  await f.wait();
  assert.match(f.sends.at(-1).text, /consult another assistant/);
  assert.doesNotMatch(f.sends.at(-1).text, /secret starting request|review from here/);
});

test("a new worktree chat stays grouped under its source project", async (t) => {
  const f = fixture(t);
  execFileSync("git", ["init", "-q", f.cwd]);
  execFileSync("git", ["-C", f.cwd, "-c", "user.name=Glint Fixture", "-c", "user.email=fixture@localhost",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Initial commit"]);
  const source = await f.create();
  const { preview } = await f.call("workspace.prepareWorktree", { taskId: source.task.id });
  const { worktree } = await f.call("workspace.confirmWorktree", {
    taskId: source.task.id, previewId: preview.id, digest: preview.digest,
  });
  const blank = await f.create({ cwd: worktree.cwd, workspaceSourceTaskId: source.task.id });
  assert.equal(blank.task.projectCwd, source.task.cwd);
  assert.notEqual(blank.task.cwd, source.task.cwd);
  const { reference } = await f.call("task.prepareReference", {
    sourceTaskId: source.task.id, sourceSeq: source.task.lastEventSeq, throughHistory: true, worktreeCwd: worktree.cwd,
  });
  const fork = await f.create({ cwd: worktree.cwd, referenceId: reference.id, referenceDigest: reference.digest });
  assert.equal(fork.task.projectCwd, source.task.cwd);
  assert.equal(fork.task.cwd, worktree.cwd);
  assert.notEqual(fork.segment.branchId, source.segment.branchId);
  assert.match(f.sends.at(-1).text, /<chat-history-summary>/);
});

test("a live fork only captures the dispatch visible at its chosen cursor", async (t) => {
  const f = fixture(t);
  const source = await f.create();
  const hold = async (draft: string) => {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let notify!: () => void;
    const started = new Promise<void>((resolve) => { notify = resolve; });
    f.behavior.pause = async (hooks) => {
      hooks.onEvent({ type: "agent.delta", delta: draft });
      notify();
      await wait;
    };
    await f.call("task.sendPrompt", { taskId: source.task.id, prompt: "Start " + draft });
    await started;
    return release;
  };
  const endFirst = await hold("first streamed content");
  let cursor: number;
  try {
    const detail = await f.call("task.open", { taskId: source.task.id });
    cursor = detail.task.lastEventSeq;
    const { reference } = await f.call("task.prepareReference", {
      sourceTaskId: source.task.id, sourceSeq: cursor, throughHistory: true,
      includeLive: true, expectedSegmentId: source.segment.id,
    });
    assert.match(reference.compiledPrompt, /\[User\] Start first streamed content/);
    assert.match(reference.compiledPrompt, /\[Assistant\] first streamed content/);
    assert.match(reference.compiledPrompt, /分叉时这条回复仍在生成中/);
    await f.call("task.sendPrompt", { taskId: source.task.id, prompt: "queued private request", activeBehavior: "queue" });
    const latest = await f.call("task.prepareReference", {
      sourceTaskId: source.task.id, throughHistory: true,
      includeLive: true, expectedSegmentId: source.segment.id,
    });
    assert.match(latest.reference.compiledPrompt, /Start first streamed content/);
    assert.doesNotMatch(latest.reference.compiledPrompt, /queued private request/);
  } finally { endFirst(); }
  await f.wait();
  const endLater = await hold("later private stream");
  try {
    const { reference } = await f.call("task.prepareReference", {
      sourceTaskId: source.task.id, sourceSeq: cursor, throughHistory: true,
      includeLive: true, expectedSegmentId: source.segment.id,
    });
    assert.doesNotMatch(reference.compiledPrompt, /later private stream/);
  } finally { endLater(); }
  await f.wait();
});


test("rejected first requests are not goals in previews, forks or automatic switches", async t => {
  const f = fixture(t);
  f.behavior.rejectNextOpen = true;
  const { task } = await f.create({ initialPrompt: "discarded initial goal" });
  const taskId = task.id;
  await assert.rejects(f.call("task.prepareReference", { sourceTaskId: taskId, throughHistory: true }),
    { code: "ERR_INVALID" });
  await f.call("task.sendPrompt", { taskId, prompt: "corrected brief" });
  await f.wait();
  const manual = await f.preview(taskId, "B", { branchMode: "new" });
  const fork = await f.call("task.prepareReference", { sourceTaskId: taskId, throughHistory: true });
  await f.call("task.sendPrompt", {
    taskId, prompt: "cross-check", target: { providerId: "antigravity", modelId: "B" },
  });
  await f.wait();
  for (const text of [manual.handoffDraft.compiledPrompt, fork.reference.compiledPrompt, f.sends.at(-1).text]) {
    assert.doesNotMatch(text, /discarded initial goal/);
    assert.equal(text.split("corrected brief").length, 2);
  }
});

test("manual handoffs replay the final instruction once without stale previews or generated archives", async t => {
  const f = fixture(t);
  const { task } = await f.create();
  const taskId = task.id;
  const preview = await f.preview(taskId, "B", { toProviderId: "antigravity", userExtraNote: "obsolete instruction" });
  const amended = await f.call("handoff.updatePreview", {
    handoffId: preview.handoffDraft.id, expectedDigest: preview.digest,
    editedPrompt: preview.handoffDraft.compiledPrompt.replace("obsolete instruction", "updated instruction"),
  });
  await f.confirm(amended);
  await f.wait();
  const fork = await f.call("task.prepareReference", { sourceTaskId: taskId, throughHistory: true });
  const manual = await f.preview(taskId, "A", { branchMode: "new" });
  await f.call("task.sendPrompt", {
    taskId, prompt: "check", target: { providerId: "codex", modelId: "A" },
  });
  await f.wait();
  for (const text of [fork.reference.compiledPrompt, manual.handoffDraft.compiledPrompt, f.sends.at(-1).text]) {
    assert.doesNotMatch(text, /obsolete instruction/);
    assert.equal(text.split("updated instruction").length, 2);
  }
  assert.doesNotMatch(fork.reference.compiledPrompt, /## 当前工作目录/);
  assert.doesNotMatch(f.sends.at(-1).text, /secret starting request|## 当前工作目录/);
});

test("relay and fork restore only the chosen uploads from the delivered turn, even after cache expiry", async t => {
  const f = fixture(t);
  const content = Buffer.from("item,price\nalpha,19\n");
  const { uploadId } = f.upload({ action: "begin", name: "原表.csv", size: content.length });
  f.upload({ action: "chunk", uploadId: uploadId!, offset: 0, base64: content.toString("base64") });
  const ref = f.upload({ action: "finish", uploadId: uploadId! }).reference!;
  writeFileSync(join(f.cwd, "local.txt"), "do not silently re-read");
  const { task, segment } = await f.create({ attachments: [ref, "local.txt"] });
  const opened = await f.call("task.open", { taskId: task.id, limit: 1, tail: true });
  assert.equal(opened.relayFiles.length, 1);
  const [file] = opened.relayFiles;
  assert.equal(file.path, ref);
  assert.equal(file.selected, true);
  assert.equal(file.bytesBase64, undefined);
  const { reference } = await f.call("task.prepareReference", { sourceTaskId: task.id, throughHistory: true });
  assert.deepEqual(reference.relayFiles, opened.relayFiles);
  const input = { taskId: task.id, expectedSegmentId: segment.id, target: { providerId: "antigravity", modelId: "B" }, prompt: "compute" };
  await assert.rejects(f.call("task.sendPrompt", { ...input, relayFiles: [{ ...file, sha256: "unknown" }] }), { code: "ERR_RELAY_FILE_STALE" });
  await assert.rejects(f.call("task.create", { cwd: f.cwd, providerId: "codex", initialPrompt: "unrelated", relayFiles: [file] }), { code: "ERR_RELAY_FILE_STALE" });
  rmSync(join(f.dataDir, "..", "uploads-state", "uploads", uploadId!), { recursive: true });
  const response = await f.call("task.sendPrompt", { ...input, relayFiles: [file] });
  await f.wait();
  assert.equal(f.sends.at(-1).files.length, 1);
  assert.equal(f.sends.at(-1).files[0].bytesBase64, content.toString("base64"));
  await f.call("task.sendPrompt", { ...input, expectedSegmentId: response.segmentId,
    target: { providerId: "codex", modelId: "A" }, relayFiles: [], prompt: "without file" });
  await f.wait();
  assert.deepEqual(f.sends.at(-1).files ?? [], []);
  assert.equal((await f.call("task.open", { taskId: task.id })).relayFiles[0].selected, false);
  await f.create({ referenceId: reference.id, referenceDigest: reference.digest, relayFiles: [file] });
  assert.equal(f.sends.at(-1).files[0].sha256, file.sha256);
});

test("relay checks large host files against their original digest and fails before dispatch", async t => {
  const f = fixture(t);
  const content = Buffer.alloc(152000, 65);
  const { uploadId } = f.upload({ action: "begin", name: "big.tsv", size: content.length });
  f.upload({ action: "chunk", uploadId: uploadId!, offset: 0, base64: content.toString("base64") });
  const ref = f.upload({ action: "finish", uploadId: uploadId! }).reference!;
  const { task, segment } = await f.create({ attachments: [ref] });
  const { relayFiles } = await f.call("task.open", { taskId: task.id });
  const input = { taskId: task.id, expectedSegmentId: segment.id, target: { providerId: "antigravity", modelId: "B" }, prompt: "compute", relayFiles };
  const response = await f.call("task.sendPrompt", input);
  await f.wait();
  assert.equal(f.sends.at(-1).files[0].storage, "host_file");
  writeFileSync(join(f.dataDir, "..", "uploads-state", "uploads", uploadId!, "content"), Buffer.alloc(content.length, 66));
  await assert.rejects(f.call("task.sendPrompt", { ...input, expectedSegmentId: response.segmentId,
    target: { providerId: "codex", modelId: "A" } }), { code: "ERR_ATTACHMENT_CHANGED" });
  assert.equal(f.sends.length, 2);
});

test("a rejected fork keeps only the frozen source across retry, re-fork and switch", async t => {
  const f = fixture(t);
  const source = await f.create({ initialPrompt: "original & <brief> &lt;literal&gt;" });
  const { reference } = await f.call("task.prepareReference", { sourceTaskId: source.task.id, throughHistory: true });
  f.behavior.rejectNextOpen = true;
  const { task } = await f.create({
    referenceId: reference.id, referenceDigest: reference.digest, initialPrompt: "obsolete fork question",
  });
  await f.call("task.sendPrompt", { taskId: source.task.id, prompt: "later private turn" });
  await f.wait();
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "edited question" });
  await f.wait();
  const retry = f.sends.at(-1).text;
  const nested = await f.call("task.prepareReference", { sourceTaskId: task.id, throughHistory: true });
  await f.call("task.sendPrompt", {
    taskId: task.id, prompt: "second opinion", target: { providerId: "antigravity", modelId: "B" },
  });
  await f.wait();
  for (const text of [retry, nested.reference.compiledPrompt, f.sends.at(-1).text]) {
    assert.match(text, /original &amp; &lt;brief&gt; &amp;lt;literal&amp;gt;/);
    assert.equal(text.split("edited question").length, 2);
    assert.equal(text.split("<chat-history-summary>").length, 2);
    assert.doesNotMatch(text, /obsolete fork question|later private turn|&lt;chat-history-summary/);
  }
});

test("fork, automatic switch and manual handoff keep question context without private answers", { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const { task } = await f.create();
  const taskId = task.id;
  f.behavior.pause = async hooks => {
    const answer = await hooks.onQuestion({
      id: "decisions",
      questions: [
        { id: "style", question: "Which reporting style?" },
        { id: "private", question: "Private field?", isSecret: true },
      ],
    });
    assert.deepEqual(answer, { answers: { style: { answers: ["style B"] }, private: { answers: ["sensitive value"] } } });
  };
  await f.call("task.sendPrompt", { taskId, prompt: "ask about constraints" });
  let pending: any[] = [];
  for (let i = 0; i < 100 && pending.length < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    pending = (await f.call("task.open", { taskId })).pendingApprovals;
  }
  assert.equal(pending.length, 2);
  for (const question of pending) {
    await f.call("approval.resolve", {
      approvalId: question.id, decision: "answered",
      answerText: question.detail.id === "style" ? "style B" : "sensitive value",
    });
  }
  await f.wait();
  f.behavior.pause = undefined;
  const view = await f.call("task.open", { taskId });
  assert.equal(view.task.status, "completed");
  assert.doesNotMatch(JSON.stringify(view.events), /sensitive value/);
  assert.ok(view.events.some((e: any) => e.payload.privateAnswer));
  const db = new DatabaseSync(join(f.dataDir, "host.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE answerText=?").get("sensitive value")?.n, 0);
  } finally { db.close(); }
  const fork = await f.call("task.prepareReference", { sourceTaskId: taskId, throughHistory: true });
  const manual = await f.preview(taskId, "B", { branchMode: "new" });
  await f.call("task.sendPrompt", {
    taskId, prompt: "interpret these choices", target: { providerId: "antigravity", modelId: "B" },
  });
  await f.wait();
  for (const text of [fork.reference.compiledPrompt, manual.handoffDraft.compiledPrompt, f.sends.at(-1).text]) {
    assert.match(text, /Which reporting style\?[\s\S]*style B/);
    assert.doesNotMatch(text, /Private field|sensitive value/);
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(start => { resolve = start; });
  return { promise, resolve };
}

function uploadFixture(f: ReturnType<typeof fixture>, name: string, content: string) {
  const bytes = Buffer.from(content);
  const { uploadId } = f.upload({ action: "begin", name, size: bytes.length });
  f.upload({ action: "chunk", uploadId: uploadId!, offset: 0, base64: bytes.toString("base64") });
  return f.upload({ action: "finish", uploadId: uploadId! }).reference!;
}

test("a switch cannot silently include a new turn committed while the model was resolving", async t => {
  const f = fixture(t);
  const { task, segment } = await f.create();
  const wait = deferred();
  const entered = deferred();
  f.adapter.resolveLaunch = async p => {
    entered.resolve();
    await wait.promise;
    return { providerId: p.providerId, modelId: p.modelId, permissionMode: p.permissionMode, profileId: p.profileId };
  };
  const switching = f.call("task.sendPrompt", {
    taskId: task.id, expectedSegmentId: segment.id, prompt: "consult another assistant",
    target: { providerId: "antigravity", modelId: "B" }, requestId: "switch-now",
  });
  await entered.promise;
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "new information from another window" });
  await f.wait();
  wait.resolve();
  await assert.rejects(switching, { code: "ERR_HANDOFF_STALE" });
  await f.wait();
  const opened = await f.call("task.open", { taskId: task.id });
  assert.equal(opened.segments.length, 1);
  assert.equal(f.sends.length, 2);
});

test("explicit message references reject unsent drafts and generated handoff archives", async t => {
  const f = fixture(t);
  f.behavior.rejectNextOpen = true;
  const { task } = await f.create({ initialPrompt: "unsent private draft" });
  const sourceTaskId = task.id;
  const userEvent = async () => (await f.call("task.open", { taskId: sourceTaskId })).events
    .findLast((event: any) => event.type === "user.message");
  const draft = await userEvent();
  await f.call("task.sendPrompt", { taskId: sourceTaskId, prompt: "use this instead" });
  await f.wait();
  const accepted = await userEvent();
  await f.relay(sourceTaskId, "B", { toProviderId: "antigravity", userExtraNote: "new section" });
  const archive = await userEvent();
  assert.ok(archive.payload.handoffId && !archive.payload.silent);
  for (const event of [draft, archive]) {
    await assert.rejects(f.call("task.prepareReference", { sourceTaskId, eventIds: [event.id] }), { code: "ERR_INVALID" });
  }
  const reference = await f.call("task.prepareReference", { sourceTaskId, eventIds: [accepted.id] });
  assert.match(reference.reference.compiledPrompt, /use this instead/);
});

test("forking at an earlier answer excludes a subsequently dispatched queued prompt and upload", async t => {
  const f = fixture(t);
  const { task } = await f.create();
  const taskId = task.id;
  const file = uploadFixture(f, "later.txt", "queued contents");
  const wait = deferred(), entered = deferred();
  f.behavior.pause = async () => { entered.resolve(); await wait.promise; };
  const first = await f.call("task.sendPrompt", { taskId, prompt: "first question" });
  await entered.promise;
  try {
    await f.call("task.sendPrompt", { taskId, prompt: "private queued question", activeBehavior: "queue", attachments: [file] });
  } finally { wait.resolve(); }
  await f.wait();
  const detail = await f.call("task.open", { taskId });
  const answer = detail.events.find((e: any) => e.type === "agent.message" && e.payload.dispatchId === first.dispatchId);
  const { reference } = await f.call("task.prepareReference", { sourceTaskId: taskId, sourceSeq: answer.seq, throughHistory: true });
  assert.doesNotMatch(reference.compiledPrompt, /private queued question/);
  assert.equal(reference.relayFiles.length, 0);
  assert.equal(detail.relayFiles[0].path, file);
  const latest = await f.call("task.prepareReference", { sourceTaskId: taskId, throughHistory: true });
  assert.match(latest.reference.compiledPrompt, /report 2[\s\S]*private queued question[\s\S]*report 3/);
  await assert.rejects(f.create({
    referenceId: reference.id, referenceDigest: reference.digest, relayFiles: detail.relayFiles,
  }), { code: "ERR_RELAY_FILE_STALE" });
});

test("a manual handoff does not auto-select an older upload for subsequent switches or forks", async t => {
  const f = fixture(t);
  const file = uploadFixture(f, "earlier.csv", "old contents");
  const { task } = await f.create({ attachments: [file] });
  await f.relay(task.id, "B", { toProviderId: "antigravity", userExtraNote: "without attachments" });
  const opened = await f.call("task.open", { taskId: task.id });
  const { reference } = await f.call("task.prepareReference", { sourceTaskId: task.id, throughHistory: true });
  for (const files of [opened.relayFiles, reference.relayFiles]) {
    assert.equal(files[0].path, file);
    assert.equal(files[0].selected, false);
  }
});

test("a rejected new task retains the selected source messages on first successful retry only", async t => {
  const f = fixture(t);
  const { task } = await f.create();
  const detail = await f.call("task.open", { taskId: task.id });
  const answer = detail.events.find((e: any) => e.type === "agent.message");
  const { reference } = await f.call("task.prepareReference", { sourceTaskId: task.id, eventIds: [answer.id] });
  f.behavior.rejectNextOpen = true;
  const child = await f.create({ referenceId: reference.id, referenceDigest: reference.digest, initialPrompt: "stale first message" });
  await f.call("task.sendPrompt", { taskId: child.task.id, prompt: "corrected first message" });
  await f.wait();
  assert.match(f.sends.at(-1).text, /report 1[\s\S]*corrected first message/);
  assert.doesNotMatch(f.sends.at(-1).text, /secret starting request|stale first message/);
  await f.call("task.sendPrompt", { taskId: child.task.id, prompt: "continue" });
  await f.wait();
  assert.equal(f.sends.at(-1).text, "continue");
});

test("a reference cannot bypass protected and excluded paths used by handoffs", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, "protected"));
  writeFileSync(join(f.cwd, "protected", "notes.txt"), "private contents");
  writeFileSync(join(f.cwd, ".env"), "excluded contents");
  await f.call("fs.setProtectedPaths", { cwd: f.cwd, protectedPaths: ["protected"] });
  const { task } = await f.create();
  for (const field of ["references", "attachments"]) {
    for (const file of ["protected/notes.txt", ".env"]) {
      await assert.rejects(f.call("task.prepareReference", {
        sourceTaskId: task.id, [field]: [file],
      }), { code: "ERR_HANDOFF_MATERIAL" });
    }
  }
});

test("a live fork does not select earlier uploads or gain new candidates after a late receipt", async t => {
  const f = fixture(t);
  const previous = uploadFixture(f, "old.txt", "old");
  const current = uploadFixture(f, "current.txt", "current");
  const { task, segment } = await f.create({ attachments: [previous] });
  const wait = deferred(), entered = deferred();
  f.behavior.pause = async hooks => {
    hooks.onEvent({ type: "agent.delta", delta: "current reply" });
    entered.resolve();
    await wait.promise;
  };
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "current question", attachments: [current] });
  await entered.promise;
  const { reference } = await f.call("task.prepareReference", {
    sourceTaskId: task.id, throughHistory: true, includeLive: true, expectedSegmentId: segment.id,
  }).finally(() => wait.resolve());
  await f.wait();
  assert.deepEqual(reference.relayFiles.map((item: any) => [item.path, item.selected]), [[previous, false]]);
  const opened = await f.call("task.open", { taskId: task.id });
  assert.equal(opened.relayFiles[0].path, current);
  await assert.rejects(f.create({
    referenceId: reference.id, referenceDigest: reference.digest, relayFiles: [opened.relayFiles[0]],
  }), { code: "ERR_RELAY_FILE_STALE" });
});

test("re-uploading the same file while switching preserves one copy and distinct versions", async t => {
  const f = fixture(t);
  const previous = uploadFixture(f, "table.csv", "A");
  const same = uploadFixture(f, "table.csv", "A");
  const changed = uploadFixture(f, "table.csv", "B");
  const { task } = await f.create({ attachments: [previous] });
  const { relayFiles } = await f.call("task.open", { taskId: task.id });
  await f.call("task.sendPrompt", {
    taskId: task.id, target: { providerId: "antigravity", modelId: "B" },
    attachments: [same, changed], relayFiles, prompt: "check both versions",
  });
  await f.wait();
  assert.deepEqual(f.sends.at(-1).files.map((item: any) => item.path), [same, changed]);
});

test("a path protected after reference preparation cannot enter a new chat", async t => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, "restricted"));
  writeFileSync(join(f.cwd, "restricted", "draft.txt"), "restricted after preview");
  const { task } = await f.create();
  const { reference } = await f.call("task.prepareReference", {
    sourceTaskId: task.id, attachments: ["restricted/draft.txt"],
  });
  await f.call("fs.setProtectedPaths", { cwd: f.cwd, protectedPaths: ["restricted"] });
  await assert.rejects(f.create({
    referenceId: reference.id, referenceDigest: reference.digest,
  }), { code: "ERR_HANDOFF_MATERIAL" });
  assert.equal(f.sends.length, 1);
});

test("a provider diagnostic echo of a rejected prompt is never reintroduced by a manual handoff", async t => {
  const f = fixture(t);
  f.behavior.rejectNextOpen = true;
  f.behavior.rejectionMessage = "unable to process: undispatched private text";
  const { task } = await f.create({ initialPrompt: "undispatched private text" });
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "send this instead" });
  await f.wait();
  const { handoffDraft } = await f.preview(task.id, "B", { branchMode: "new" });
  assert.match(handoffDraft.compiledPrompt, /send this instead/);
  assert.doesNotMatch(handoffDraft.compiledPrompt, /undispatched private text/);
});

test("a live fork requested at completion cannot append the in-memory reply a second time", async t => {
  const f = fixture(t);
  const { task, segment } = await f.create();
  let pending: ReturnType<typeof f.call> | undefined;
  f.behavior.reply = "exactly one final reply";
  f.behavior.pause = async hooks => {
    hooks.onEvent({ type: "agent.delta", delta: f.behavior.reply });
  };
  f.behavior.publish = event => {
    if (event.type === "segment.completed") pending = f.call("task.prepareReference", {
      sourceTaskId: task.id, throughHistory: true, includeLive: true, expectedSegmentId: segment.id,
    });
  };
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "finish the calculation" });
  await f.wait();
  assert.ok(pending);
  const { reference } = await pending;
  assert.equal(reference.compiledPrompt.split("exactly one final reply").length, 2);
  assert.doesNotMatch(reference.compiledPrompt, /仍在生成中/);
});
