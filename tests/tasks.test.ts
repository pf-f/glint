import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { macDataAlias } from "./fixtures/mac-data-alias.ts";
import type {
  ProviderHooks,
  TaskAdapter,
} from "../packages/protocol/src/tasks.ts";

function fixture(
  t: any,
  behavior?: (text: string, hooks: ProviderHooks) => Promise<string>,
  baseline?: (input: any) => unknown,
) {
  const root = mkdtempSync(join(tmpdir(), "glint-task-test-")),
    cwd = join(root, "project"),
    dataDir = join(root, "state");
  mkdirSync(cwd);
  const opened: any[] = [],
    sent: any[] = [],
    published: any[] = [];
  const adapter: TaskAdapter = {
    async open(params, hooks) {
      const id = "vendor-" + opened.length;
      opened.push(params);
      return {
        vendorSessionId: id,
        async close() {},
        async interrupt() {},
        async send(text, files) {
          sent.push({ text, files, params });
          const out = behavior
            ? await behavior(text, hooks)
            : "ok " + params.providerId;
          return {
            status: "completed",
            text: out,
            vendorSessionId: id,
            vendorTurnId: "turn-" + sent.length,
          };
        },
      };
    },
  };
  const start = () =>
    createTaskService({
      adapter,
      dataDir,
      publish: (e) => published.push(e),
      beforeFirstTurn: baseline,
    });
  let service = start();
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = (m: string, p: any = {}) => service.call(m, p);
  return {
    cwd,
    dataDir,
    opened,
    sent,
    published,
    call,
    reopen(beforeOpen?: () => void) {
      service.close();
      beforeOpen?.();
      service = start();
    },
    wait: () => service.waitForIdle(),
    create: (p: any = {}) =>
      call("task.create", {
        cwd,
        providerId: "codex",
        initialPrompt: "first",
        ...p,
      }),
  };
}

test("scratch tasks keep their distinct workspace, files and native placement after archive and restart", async t => {
  const f = fixture(t);
  const create = (id: string) => f.create({ cwd: "", requestId: id });
  const a = (await create("scratch-a")).task, b = (await create("scratch-b")).task;
  await f.wait();
  assert.ok(a.isScratch && b.isScratch);
  assert.notEqual(a.workspaceId, b.workspaceId);
  await assert.rejects(f.create({cwd:a.cwd}), {code:"ERR_SCRATCH_WORKSPACE"});
  writeFileSync(join(a.cwd, "draft.txt"), "saved");
  assert.equal(existsSync(join(b.cwd, "draft.txt")), false);
  assert.ok(f.opened.every(p => p.nativeWorkspace.isScratch));
  assert.equal((await f.create()).task.isScratch, false);
  await f.wait();
  assert.equal(f.opened.at(-1).nativeWorkspace.isScratch, false);
  await f.call("task.update", {taskId:a.id, archived:true});
  f.reopen();
  assert.deepEqual((await f.call("task.list", {archived:true})).tasks.map((task:any) => [task.id,task.isScratch]), [[a.id,true]]);
  assert.ok((await f.call("workspace.list")).workspaces.find((w:any) => w.id === a.workspaceId)?.isScratch);
  const {task} = await f.call("task.open", {taskId:a.id});
  assert.equal(task.isScratch, true);
  assert.equal(task.cwd, a.cwd);
  await f.call("task.update", {taskId:a.id, archived:false});
  assert.equal((await create("scratch-a")).task.id, a.id);
  assert.equal(f.sent.length, 3);
  assert.ok(existsSync(join(task.cwd, "draft.txt")));
});

test("only service-allocated scratch destinations can receive frozen materials from a different scratch task", async t => {
  const f = fixture(t);
  const source = (await f.create({cwd:"",requestId:"source"})).task;
  await f.wait();
  writeFileSync(join(source.cwd,"draft.txt"),"frozen");
  const {events} = await f.call("task.open",{taskId:source.id});
  const eventIds = [events.find((e:any)=>e.type==="agent.message").id];
  const select = async (paths:string[]) => (await f.call("task.prepareReference", {
    sourceTaskId:source.id,eventIds,attachments:["draft.txt"],references:paths,
  })).reference;
  const portable = await select([]), paths = await select(["draft.txt"]);
  const use = (ref:any) => ({referenceId:ref.id,referenceDigest:ref.digest});
  writeFileSync(join(source.cwd,"draft.txt"),"changed after snapshot");
  await assert.rejects(f.create({...use(portable),cwd:f.cwd,isScratch:true}), {code:"ERR_REFERENCE_STALE"});
  await assert.rejects(f.create({...use(paths),cwd:""}), {code:"ERR_REFERENCE_STALE"});
  const out = (await f.create({...use(portable),cwd:""})).task;
  await f.wait();
  assert.notEqual(out.cwd, source.cwd);
  assert.equal(f.sent.length,2);
  assert.match(f.sent[1].text,/ok codex/);
  assert.equal(Buffer.from(f.sent[1].files[0].bytesBase64,"base64").toString(),"frozen");
  assert.equal(existsSync(join(out.cwd,"draft.txt")),false);
  const regular = (await f.create()).task;
  await f.wait();
  const message = (await f.call("task.open",{taskId:regular.id})).events.find((e:any)=>e.type==="agent.message");
  const regularRef = (await f.call("task.prepareReference",{sourceTaskId:regular.id,eventIds:[message.id]})).reference;
  await assert.rejects(f.create({...use(regularRef),cwd:""}), {code:"ERR_REFERENCE_STALE"});
});

test("v4 scratch recognition requires both the exact host directory and the original creation request", async t => {
  const f = fixture(t);
  const root = join(f.dataDir,"..","drafts");
  const name = (id:string) => createHash("sha256").update(id).digest("hex").slice(0,32);
  const oldTask = (await f.create({cwd:"",requestId:"original"})).task;
  const lookalike = join(root,name("unrelated")), outside = join(f.cwd,name("outside"));
  for (const dir of [lookalike, outside]) mkdirSync(dir,{recursive:true});
  const unrelated = (await f.create({cwd:lookalike, requestId:"not-unrelated"})).task;
  const external = (await f.create({cwd:outside, requestId:"outside"})).task;
  await f.wait();
  const oldSegments = (await f.call("task.open",{taskId:oldTask.id})).segments.map((s:any)=>s.vendorSessionId);
  f.reopen(() => {
    const db = new DatabaseSync(join(f.dataDir, "host.sqlite"));
    db.exec("ALTER TABLE workspaces DROP COLUMN isScratch; UPDATE commands SET result=json_remove(result,'$.task.isScratch','$.task.workspaceId'); PRAGMA user_version=4");
    db.close();
  });
  const restored = await f.call("task.open",{taskId:oldTask.id});
  assert.ok(restored.task.isScratch);
  assert.equal(restored.task.cwd,oldTask.cwd);
  assert.deepEqual(restored.segments.map((s:any)=>s.vendorSessionId),oldSegments);
  assert.equal((await f.create({cwd:"",requestId:"original"})).task.isScratch,true);
  for (const task of [unrelated, external]) assert.equal((await f.call("task.open",{taskId:task.id})).task.isScratch,false);
  assert.equal(f.sent.length,3);
  assert.ok(readdirSync(join(f.dataDir,"backups")).some(n=>n.startsWith("host-v4-")));
});

test("frozen relay preserves full prompt, bytes, cancellation, same request and cross-window confirmations", async (t) => {
  const f = fixture(t);
  const { task } = await f.create({ requestId: "one" });
  await f.wait();
  assert.equal((await f.create({ requestId: "one" })).task.id, task.id);
  assert.equal(f.sent.length, 1);
  await assert.rejects(
    f.create({ requestId: "one", initialPrompt: "other" }),
    /不同内容/,
  );
  const prepare = () =>
    f.call("handoff.preparePreview", {
      taskId: task.id,
      toProviderId: "antigravity",
      userExtraNote: "传递 " + "界".repeat(55000),
      attachments: ["e.txt"],
    });
  writeFileSync(join(f.cwd, "e.txt"), "file A");
  const a = await prepare();
  await f.call("handoff.cancel", { handoffId: a.handoffDraft.id });
  assert.equal(f.opened.length, 1);
  assert.equal(f.sent.length, 1);
  const b = await prepare();
  writeFileSync(join(f.cwd, "e.txt"), "file B");
  const confirm = (b: any) =>
    f.call("handoff.confirm", {
      handoffId: b.handoffDraft.id,
      digest: b.digest,
    });
  await assert.rejects(confirm(b), /重新预览/);
  assert.equal(f.sent.length, 1);
  const c = await prepare();
  await Promise.all([confirm(c), confirm(c)]);
  await f.wait();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].text, c.handoffDraft.compiledPrompt);
  assert.equal(
    Buffer.from(f.sent[1].files[0].bytesBase64, "base64").toString(),
    "file B",
  );
  const detail = await f.call("task.open", { taskId: task.id });
  assert.equal(detail.segments.length, 2);
  assert.equal(detail.task.providerId, "antigravity");
  assert.equal(
    detail.events.filter((e: any) => e.type === "handoff.committed").length,
    1,
  );
  assert.equal(
    (await f.call("handoff.get", { handoffId: c.handoffDraft.id })).handoff
      .state,
    "delivered",
  );
  const until = detail.highWater;
  const part = await f.call("events.list", {
    taskId: task.id,
    limit: 2,
    untilSeq: until,
  });
  const rest = await f.call("events.list", {
    taskId: task.id,
    afterSeq: part.nextSeq,
    untilSeq: until,
  });
  assert.deepEqual([...part.events, ...rest.events], detail.events);
  f.reopen();
  assert.equal((await f.call("task.list")).hostId, detail.hostId);
  assert.equal((await confirm(c)).newSegment.id, detail.task.activeSegmentId);
  assert.equal(f.sent.length, 2);
});
test("text changes invalidate preview and old windows cannot address a new segment", async (t) => {
  const f = fixture(t);
  const { task, segment } = await f.create();
  await f.wait();
  const p = { taskId: task.id, toProviderId: "opencode" },
    a = await f.call("handoff.preparePreview", p);
  await f.call("task.sendPrompt", {
    taskId: task.id,
    prompt: "最新决定 only in chat",
  });
  await f.wait();
  await assert.rejects(
    f.call("handoff.confirm", {
      handoffId: a.handoffDraft.id,
      digest: a.digest,
    }),
    /变化/,
  );
  const b = await f.call("handoff.preparePreview", p);
  assert.ok(b.handoffDraft.compiledPrompt.includes("最新决定 only in chat"));
  await f.call("handoff.confirm", {
    handoffId: b.handoffDraft.id,
    digest: b.digest,
  });
  await f.wait();
  await assert.rejects(
    f.call("task.stop", { taskId: task.id, expectedSegmentId: segment.id }),
    /切换/,
  );
});
test("approval is visible after reconnect, one decision; active turn blocks another writer", async (t) => {
  let decision: any;
  const f = fixture(t, async (_s, h) => {
    decision = await h.onApproval({
      id: "vendor-approval",
      title: "Write file",
      detail: { path: "result.txt" },
    });
    return "done";
  });
  const { task } = await f.create();
  for (
    let i = 0;
    i < 50 && !f.published.some((e) => e.type === "approval.requested");
    i++
  )
    await sleep(2);
  const detail = await f.call("task.open", { taskId: task.id });
  assert.equal(detail.task.attentionState, "needs_you");
  assert.equal(detail.pendingApprovals.length, 1);
  const a = await f.call("handoff.preparePreview", {
    taskId: task.id,
    toProviderId: "opencode",
  });
  await assert.rejects(
    f.call("handoff.confirm", {
      handoffId: a.handoffDraft.id,
      digest: a.digest,
    }),
    /回合/,
  );
  const id = detail.pendingApprovals[0].id;
  const [first, second] = await Promise.all([
    f.call("approval.resolve", { approvalId: id, decision: "deny" }),
    f.call("approval.resolve", { approvalId: id, decision: "allow_once" }),
  ]);
  assert.equal(first.decision, "deny");
  assert.equal(second.decision, "deny");
  assert.equal(second.alreadyResolved, true);
  await f.wait();
  assert.equal(decision, "deny");
});
test("lost delivery receipt and host restart never send again and keep task gated", async (t) => {
  const f = fixture(t, async () => {
    throw new Error("transport closed");
  });
  const { task } = await f.create();
  await f.wait();
  const detail = await f.call("task.open", { taskId: task.id });
  assert.equal(detail.task.status, "status_uncertain");
  const before = f.sent.length;
  f.reopen();
  await assert.rejects(
    f.call("task.sendPrompt", { taskId: task.id, prompt: "retry" }),
    /核实/,
  );
  assert.equal(f.sent.length, before);
  await assert.rejects(f.create({ initialPrompt: "second writer" }), {
    code: "ERR_WORKSPACE_WRITER_BUSY",
  });
  assert.ok(
    (await f.call("task.open", { taskId: task.id })).events.some(
      (e: any) => e.type === "delivery.uncertain",
    ),
  );
  await f.call("task.reconcile", {
    taskId: task.id, expectedSegmentId: detail.task.activeSegmentId, confirmedStopped: true,
  });
  await f.create({ initialPrompt: "after operator reconciliation" });
  await f.wait();
});
test("writable turns share one owner across tasks and overlapping physical directories", async (t) => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const f = fixture(t, async (prompt) => {
    if (prompt === "hold") await gate;
    return "done";
  });
  const child = join(f.cwd, "child");
  const sibling = f.cwd + "-other";
  const alias = f.cwd + "-alias";
  mkdirSync(child);
  mkdirSync(sibling);
  symlinkSync(child, alias, process.platform === "win32" ? "junction" : "dir");
  const writer = { initialPrompt: "hold", title: "data writer", requestId: "owner" };
  try {
    const attempts = await Promise.allSettled([
      f.create(writer), f.create({ ...writer, requestId: "contender" }),
    ]);
    assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
    const refused = attempts.find(a => a.status === "rejected");
    assert.equal(refused?.reason.code, "ERR_WORKSPACE_WRITER_BUSY");
    assert.match(refused?.reason.message, /data writer/);
    const acceptedIndex = attempts.findIndex(a => a.status === "fulfilled");
    const receipt = await f.create({ ...writer, requestId: acceptedIndex === 0 ? "owner" : "contender" });
    assert.equal(receipt.task.title, "data writer");
    const overlaps = [f.cwd, child, alias, join(f.cwd, "..")];
    const caseAlias = join(f.cwd, "..", "PROJECT");
    if (existsSync(caseAlias)) overlaps.push(caseAlias);
    for (const cwd of overlaps) {
      await assert.rejects(f.create({ cwd }), { code: "ERR_WORKSPACE_WRITER_BUSY" });
    }
    await Promise.all([
      f.create({ cwd: sibling }), f.create({ cwd: child, permissionMode: "read_only" }),
      f.create({ cwd: f.cwd, permissionMode: "read_only" }),
    ]);
    assert.equal((await f.call("task.list")).tasks.length, 4);
  } finally { finish(); await f.wait(); }
  await f.create({ cwd: alias });
  await f.wait();
});
test("a competing writer blocks send and handoff without consuming the original preview", async (t) => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const f = fixture(t, async (prompt) => {
    if (prompt === "hold") await gate;
    return "done";
  });
  const source = await f.create();
  await f.wait();
  const preview = await f.call("handoff.preparePreview", {
    taskId: source.task.id, toProviderId: "antigravity",
  });
  const confirm = { handoffId: preview.handoffDraft.id, digest: preview.digest, requestId: "handoff" };
  try {
    await f.create({ initialPrompt: "hold" });
    await assert.rejects(f.call("task.sendPrompt", { taskId: source.task.id, prompt: "follow-up" }),
      { code: "ERR_WORKSPACE_WRITER_BUSY" });
    await assert.rejects(f.call("handoff.confirm", confirm), { code: "ERR_WORKSPACE_WRITER_BUSY" });
    assert.equal((await f.call("handoff.get", { handoffId: confirm.handoffId })).handoff.state, "draft_preview");
    assert.equal((await f.call("task.open", { taskId: source.task.id })).segments.length, 1);
  } finally { finish(); await f.wait(); }
  await f.call("handoff.confirm", confirm);
  await f.wait();
  await f.call("handoff.confirm", confirm);
  assert.equal(f.sent.length, 3);
});
test("macOS firmlinks share a writer across both root spellings and nested projects", async (t) => {
  let finish!: () => void;
  let gate: Promise<void>;
  const f = fixture(t, async (prompt) => {
    if (prompt === "hold") await gate;
    return "done";
  });
  const alias = macDataAlias(f.cwd);
  if (!alias) return t.skip("requires a macOS Data volume firmlink for the temporary directory");
  const child = join(f.cwd, "analysis");
  mkdirSync(child);
  mkdirSync(join(f.cwd, "independent"));
  for (const [writer, conflicts] of [
    [alias, [f.cwd, child]],
    [child, [alias, join(alias, "analysis")]],
  ] as const) {
    gate = new Promise<void>(resolve => { finish = resolve; });
    try {
      await f.create({ cwd: writer, initialPrompt: "hold" });
      for (const cwd of conflicts) {
        await assert.rejects(f.create({ cwd }), { code: "ERR_WORKSPACE_WRITER_BUSY" });
      }
      if (writer === child) await f.create({ cwd: join(alias, "independent") });
    } finally { finish(); await f.wait(); }
  }
});
test("baseline precedes provider open; protections fixed before delivery and opaque to earlier drafts", async (t) => {
  let before = false;
  const f = fixture(
    t,
    async () => {
      assert.equal(before, true);
      return "done";
    },
    () => {
      before = true;
    },
  );
  const dir = join(f.cwd, "raw");
  mkdirSync(dir);
  await f.call("fs.setProtectedPaths", { cwd: f.cwd, protectedPaths: ["raw"] });
  const { task } = await f.create();
  await f.wait();
  assert.deepEqual(f.opened[0].protectedPaths, [realpathSync(dir)]);
  const p = await f.call("handoff.preparePreview", {
    taskId: task.id,
    toProviderId: "antigravity",
  });
  await f.call("fs.setProtectedPaths", { taskId: task.id, protectedPaths: [] });
  await assert.rejects(
    f.call("handoff.confirm", {
      handoffId: p.handoffDraft.id,
      digest: p.digest,
    }),
    /预览/,
  );
  await assert.rejects(
    f.call("fs.setProtectedPaths", { cwd: f.cwd, protectedPaths: [".."] }),
    /之外/,
  );
  assert.deepEqual(
    (await f.call("fs.getProtectedPaths", { workspaceId: task.workspaceId }))
      .protectedPaths,
    [],
  );
});

test("queued messages retain order, reuse one session, and cannot be replayed by the client", async (t) => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const f = fixture(t, async (text) => {
    if (text === "first") await hold;
    return text;
  });
  const { task } = await f.create();
  for (const prompt of ["next", "last"]) {
    const p = {
      taskId: task.id,
      prompt,
      activeBehavior: "queue",
      requestId: prompt,
    };
    assert.equal((await f.call("task.sendPrompt", p)).modeApplied, "queued");
    assert.equal((await f.call("task.sendPrompt", p)).modeApplied, "queued");
  }
  release();
  await f.wait();
  assert.deepEqual(
    f.sent.map((s) => s.text),
    ["first", "next", "last"],
  );
  assert.equal(f.opened.length, 1);
});
test("cold start with a known vendor session expires outstanding approval, discards queue, and keeps writer gated", async (t) => {
  const f = fixture(t, async (_prompt, h) => {
    h.onEvent({
      type: "provider.turn",
      vendorSessionId: "vendor-0",
      vendorTurnId: "native-turn",
    });
    await h.onApproval({ id: "exact-op", method: "command", summary: "wait" });
    return "done";
  });
  const { task, segment } = await f.create();
  for (
    let i = 0;
    i < 100 && !f.published.some((e) => e.type === "approval.requested");
    i++
  )
    await sleep(2);
  await f.call("task.sendPrompt", {
    taskId: task.id,
    prompt: "do not run",
    activeBehavior: "queue",
  });
  const initial = await f.call("task.open", { taskId: task.id }),
    approvalId = initial.pendingApprovals[0].id;
  f.reopen();
  const recovered = await f.call("task.open", { taskId: task.id });
  assert.equal(recovered.task.status, "status_uncertain");
  assert.equal(recovered.pendingApprovals.length, 0);
  assert.ok(
    recovered.events.some(
      (e: any) =>
        e.type === "delivery.rejected" && e.payload.reason === "host_restart",
    ),
  );
  assert.equal(
    (await f.call("approval.resolve", { approvalId, decision: "allow_once" }))
      .decision,
    "expired_on_restart",
  );
  const r = await f.call("task.reconcile", {
    taskId: task.id,
    expectedSegmentId: segment.id,
    confirmedStopped: true,
  });
  assert.equal(r.task.status, "interrupted");
  assert.equal(f.sent.length, 1);
});

test("restart recovers an unsent queue at the terminal boundary and releases the directory", async (t) => {
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const f = fixture(t, async (prompt) => {
    if (prompt === "hold") await gate;
    return "done";
  });
  try {
    const { task, segment } = await f.create({ initialPrompt: "hold" });
    for (let i = 0; i < 100 && !f.sent.length; i++) await sleep(2);
    assert.equal(f.sent.length, 1);
    const queued = await f.call("task.sendPrompt", { taskId: task.id, prompt: "draft", activeBehavior: "queue" });
    // Model a crash between committing the prior terminal receipt and dequeuing.
    const db = new DatabaseSync(join(f.dataDir, "host.sqlite"));
    try { db.prepare("UPDATE segments SET status='completed' WHERE id=?").run(segment.id); }
    finally { db.close(); }
    await assert.rejects(f.create(), { code: "ERR_WORKSPACE_WRITER_BUSY" });
    f.reopen();
    const detail = await f.call("task.open", { taskId: task.id });
    assert.equal(detail.queuedDrafts[0].dispatchId, queued.dispatchId);
    await f.create();
    await f.wait();
    assert.deepEqual(f.sent.map(call => call.text), ["hold", "first"]);
  } finally { finish(); }
});

test("unversioned state is backed up as a consistent SQLite snapshot before migration", (t) => {
  const root = mkdtempSync(join(tmpdir(), "glint-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = new DatabaseSync(join(root, "host.sqlite"));
  old.exec(
    "CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT INTO metadata VALUES('hostId','prior-host')",
  );
  old.close();
  const adapter: TaskAdapter = {
    open: async () => {
      throw Error("unused");
    },
  };
  const db = createTaskService({ dataDir: root, adapter });
  assert.equal(db.hostId, "prior-host");
  db.close();
  const files = readdirSync(join(root, "backups"));
  assert.equal(files.length, 1);
  const backup = new DatabaseSync(join(root, "backups", files[0]), {
    readOnly: true,
  });
  assert.equal(backup.prepare("PRAGMA user_version").get()?.user_version, 0);
  assert.equal(
    backup.prepare("SELECT value FROM metadata").get()?.value,
    "prior-host",
  );
  backup.close();
  const migrated = new DatabaseSync(join(root, "host.sqlite"));
  assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 5);
  migrated.exec("PRAGMA user_version=999");
  migrated.close();
  assert.throws(() => createTaskService({ dataDir: root, adapter }), /更新/);
});

test("explicit host shutdown awaits interrupted vendor turn and rejects new tasks", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "glint-shutdown-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  let stop!: () => void, entered!: () => void;
  const launched = new Promise<void>((r) => (entered = r)),
    stopped = new Promise<void>((r) => (stop = r));
  const adapter: TaskAdapter = {
    open: async () => ({
      vendorSessionId: "native",
      async send() {
        entered();
        await stopped;
        return { status: "interrupted" };
      },
      async interrupt() {
        stop();
      },
      async close() {
        stop();
      },
    }),
  };
  const dataDir = join(cwd, "state"),
    db = createTaskService({ dataDir, adapter });
  const r = await db.call("task.create", {
    cwd,
    providerId: "codex",
    initialPrompt: "test",
  });
  await launched;
  const closing = db.shutdown();
  await assert.rejects(
    db.call("task.create", {
      cwd,
      providerId: "codex",
      initialPrompt: "too late",
    }),
    /停止/,
  );
  await closing;
  const recovered = createTaskService({ dataDir, adapter });
  assert.equal(
    (await recovered.call("task.open", { taskId: r.task.id })).task.status,
    "interrupted",
  );
  recovered.close();
});

test("native multi-question inputs receive individually reviewed keyed answers", async (t) => {
  let native: any;
  const f = fixture(t, async (_p, h) => {
    native = await h.onQuestion({
      id: "req",
      questions: [
        { id: "format", question: "Output format?" },
        { id: "name", question: "Filename?" },
      ],
    });
    return "ok";
  });
  const { task } = await f.create();
  let pending: any[] = [];
  for (let i = 0; i < 50 && pending.length < 2; i++) {
    await sleep(2);
    pending = (await f.call("task.open", { taskId: task.id })).pendingApprovals;
  }
  assert.equal(pending.length, 2);
  for (const q of pending)
    await f.call("approval.resolve", {
      approvalId: q.id,
      decision: "answered",
      answerText: q.detail.id === "format" ? "TSV" : "counts.tsv",
    });
  await f.wait();
  assert.deepEqual(native, {
    answers: {
      format: { answers: ["TSV"] },
      name: { answers: ["counts.tsv"] },
    },
  });
});

test("single-file task approval scope is segment-bound and resolved as one native operation", async (t) => {
  const approvals: string[] = [];
  let requests = 0;
  const f = fixture(t, async (_prompt, hooks) => {
    const file = requests++ < 2 ? "a.txt" : "b.txt";
    const answer = await hooks.onApproval({
      id: String(requests),
      method: "session/request_permission",
      detail: {
        options: [{ kind: "allow_once" }],
        toolCall: { kind: "read", name: "read_file", rawInput: { path: file } },
      },
    });
    approvals.push(String(answer));
    return "done";
  });
  writeFileSync(join(f.cwd, "a.txt"), "a");
  writeFileSync(join(f.cwd, "b.txt"), "b");
  const { task, initialEvents } = await f.create();
  assert.ok(
    initialEvents.length >= 3 && initialEvents.every((e: any) => e.v === 1),
  );
  const next = async () => {
    for (let i = 0; i < 50; i++) {
      const p = (await f.call("task.open", { taskId: task.id }))
        .pendingApprovals;
      if (p.length) return p[0];
      await sleep(10);
    }
    throw Error("missing approval");
  };
  const approval = await next();
  assert.equal(approval.canAllowTask, true);
  assert.ok(
    (await f.call("task.open", { taskId: task.id })).task.attentionReason,
  );
  await f.call("approval.resolve", {
    approvalId: approval.id,
    decision: "allow_session",
  });
  await f.wait();
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "again" });
  await f.wait();
  await f.call("task.sendPrompt", { taskId: task.id, prompt: "other file" });
  const other = await next();
  assert.notEqual(other.id, approval.id);
  await f.call("approval.resolve", { approvalId: other.id, decision: "deny" });
  await f.wait();
  assert.deepEqual(approvals, ["allow_once", "allow_once", "deny"]);
  const ws = (await f.call("workspace.list", {})).workspaces;
  assert.equal(ws[0].id, task.workspaceId);
  assert.equal(ws[0].defaultProviderId, "codex");
});

test("task snapshots identify live text and clear the dispatch after completion", async t => {
  let started!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(t, async (_, hooks) => {
    hooks.onEvent({ type: "agent.delta", text: "正在整理" });
    started();
    await finish;
    return "整理完毕";
  });
  const { task } = await f.create();
  await ready;
  const open = () => f.call("task.open", { taskId: task.id });
  try {
    const live = await open();
    assert.equal(live.liveDraftText, "正在整理");
    assert.ok(live.liveDispatchId);
    assert.equal(live.liveDispatchId, live.events.find((e: any) => e.type === "delivery.dispatching").payload.dispatchId);
  } finally {
    release();
    await f.wait();
  }
  const complete = await open();
  assert.equal(complete.liveDispatchId, null);
  assert.equal(complete.liveDraftText, "");
  assert.equal(complete.events.find((e: any) => e.type === "agent.message").payload.text, "整理完毕");
});

test("stream deltas coalesce with correct offsets and a single durable message", async (t) => {
  const f = fixture(t, async (_prompt, hooks) => {
    for (const text of ["one", "two", "three"])
      hooks.onEvent({ type: "agent.delta", text });
    await sleep(90);
    hooks.onEvent({ type: "agent.delta", text: "four" });
    return "onetwothreefour";
  });
  const { task } = await f.create();
  await f.wait();
  const deltas = f.published
    .filter((e) => e.type === "stream.delta")
    .map((e) => [e.payload.offset, e.payload.delta]);
  assert.deepEqual(deltas, [
    [0, "onetwothree"],
    [11, "four"],
  ]);
  const events = (await f.call("events.list", { taskId: task.id })).events;
  assert.equal(events.filter((e: any) => e.type === "stream.delta").length, 0);
  assert.equal(events.filter((e: any) => e.type === "agent.message").length, 1);
});

test("interrupt replacement waits for native termination and dispatches once", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "glint-replacement-"));
  let release!: () => void, started!: () => void;
  const working = new Promise<void>((r) => {
    started = r;
  });
  const originals: string[] = [];
  const service = createTaskService({
    dataDir: join(root, "state"),
    adapter: {
      async open() {
        return {
          async close() {},
          async interrupt() {
            release();
          },
          async send(prompt) {
            originals.push(prompt);
            if (originals.length === 1) {
              await new Promise<void>((r) => {
                release = r;
                started();
              });
              return { status: "interrupted", text: "stopped" };
            }
            return { status: "completed", text: "new" };
          },
        };
      },
    },
  });
  t.after(async () => {
    await service.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  const first = await service.call("task.create", {
    cwd: root,
    providerId: "codex",
    initialPrompt: "first",
  });
  await working;
  const replacement = {
    taskId: first.task.id,
    activeBehavior: "interrupt",
    prompt: "replacement",
    requestId: "replacement-key",
  };
  const accepted = await service.call("task.sendPrompt", replacement);
  assert.equal(accepted.modeApplied, "interrupted");
  await service.waitForIdle();
  assert.equal(
    (await service.call("task.sendPrompt", replacement)).dispatchId,
    accepted.dispatchId,
  );
  assert.equal(originals.length, 2);
  const history = (await service.call("task.open", { taskId: first.task.id }))
    .events;
  assert.ok(
    history.findIndex((e: any) => e.type === "segment.interrupted") <
      history.findIndex(
        (e: any) =>
          e.type === "delivery.dispatching" &&
          e.payload.dispatchId === accepted.dispatchId,
      ),
  );
  assert.equal(
    history.filter(
      (e: any) =>
        e.type === "delivery.dispatching" &&
        e.payload.dispatchId === accepted.dispatchId,
    ).length,
    1,
  );
});

test("empty environment selection clears the previous segment before launch freeze", async (t) => {
  const f = fixture(t);
  const { task } = await f.create({ envKey: "venv:test" });
  await f.wait();
  const { handoffDraft } = await f.call("handoff.preparePreview", {
    taskId: task.id,
    toProviderId: "opencode",
    envKey: "",
  });
  assert.equal(handoffDraft.launch.envKey, undefined);
  await f.call("handoff.confirm", {
    handoffId: handoffDraft.id,
    digest: handoffDraft.digest,
    requestId: "clear-env",
  });
  await f.wait();
  assert.equal(f.opened.at(-1).frozenLaunch.envKey, undefined);
  assert.equal(f.sent.length, 2);
});

test("workspace defaults, ULID shape and v2 constraints survive reopen", async (t) => {
  const f = fixture(t);
  const saved = await f.call("workspace.update", {
    cwd: f.cwd,
    displayName: "Project archive",
    defaultProfileId: "data-analysis",
    defaultProviderId: "opencode",
    pinned: true,
  });
  assert.match(saved.workspace.id, /^ws_[a-f0-9]{16}$/);
  f.reopen();
  const created = await f.call("task.create", {
    cwd: f.cwd,
    initialPrompt: "Use remembered settings",
  });
  assert.equal(created.segment.providerId, "opencode");
  assert.equal(created.segment.profileId, "data-analysis");
  for (const id of [
    created.task.id,
    created.segment.id,
    ...created.initialEvents.map((e: any) => e.id),
  ])
    assert.match(id, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  await f.wait();
  const db = new DatabaseSync(join(f.dataDir, "host.sqlite"));
  try {
    assert.equal(
      db
        .prepare("SELECT displayName FROM workspaces WHERE id=?")
        .get(saved.workspace.id)?.displayName,
      "Project archive",
    );
    assert.throws(
      () =>
        db
          .prepare("UPDATE events SET payload='{}' WHERE seq=?")
          .run(created.initialEvents[0].seq),
      /immutable/,
    );
    assert.throws(
      () =>
        db
          .prepare("DELETE FROM events WHERE seq=?")
          .run(created.initialEvents[0].seq),
      /immutable/,
    );
    assert.throws(
      () =>
        db
          .prepare(
            "INSERT INTO events(id,taskId,type,payload,ts) VALUES('invalid',?,?,?,?)",
          )
          .run(created.task.id, "sample", "{", "now"),
      /invalid JSON/,
    );
  } finally {
    db.close();
  }
});

test("restart releases a turn that never crossed the dispatch boundary", async (t) => {
  let release!: () => void;
  const waitForSnapshot = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(t, undefined, () => waitForSnapshot);
  try {
    const { task } = await f.create();
    assert.equal(f.sent.length, 0);
    f.reopen();
    const restored = await f.call("task.open", { taskId: task.id });
    assert.equal(restored.task.status, "interrupted");
    const rejected = restored.events.find((e: any) =>
      e.type === "delivery.rejected" && e.payload.reason === "host_restart");
    assert.ok(rejected);
    const { draft } = await f.call("task.recoverDraft", {
      taskId: task.id, dispatchId: rejected.payload.dispatchId,
    });
    assert.equal(draft.text, "first");
    assert.equal(f.sent.length, 0);
  } finally {
    release();
  }
});
