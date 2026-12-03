import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, utimes, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createTurnReview } from "../packages/daemon/src/tasks/review-diff.ts";
import { digest } from "../packages/core/src/handoff.ts";
import type { TaskAdapter } from "../packages/protocol/src/tasks.ts";

test("resuming a branch compares the Host's last observation across restart and sends the exact preview once", async t => {
  const root = await mkdtemp(join(tmpdir(),"glint-file-history-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cwd = join(root,"project");
  await mkdir(cwd);
  const sample = join(cwd,"sample.csv"), restored = join(cwd,"restore.txt"), removed = join(cwd,"deleted.txt");
  const fixed = 1749000000;
  await writeFile(sample,"X,0"); await utimes(sample,fixed,fixed);
  await writeFile(restored,"initial"); await writeFile(removed,"still here");
  await writeFile(join(cwd,".env"),"private fixture");
  const seen: string[] = [];
  const review = createTurnReview(join(root,"host"));
  const adapter: TaskAdapter = {
    async open(p) {
      const id = p.vendorSessionId ?? "session-" + p.branchId;
      return {
        vendorSessionId:id,loadSession:true,async interrupt(){},async close(){},
        async send(body) {
          seen.push(body);
          if (seen.length === 1) {
            await writeFile(sample,"X,1"); await utimes(sample,fixed,fixed);
            await writeFile(restored,"agent-A");
          }
          return {status:"completed",text:"finished",vendorSessionId:id};
        },
      };
    },
  };
  const start = () => createTaskService({
    dataDir:join(root,"state"), adapter, captureReview:review.capture,
    changedFiles:() => ["sample.csv",".env"],
  });
  let svc = start();
  t.after(() => svc.close());
  const {task,segment} = await svc.call("task.create",{cwd,providerId:"codex",modelId:"A",permissionMode:"workspace_auto",initialPrompt:"first"});
  const preview = async (model:string,extra:Record<string,unknown>={}) =>
    svc.call("handoff.preparePreview",{taskId:task.id,toProviderId:"codex",toModelId:model,...extra});
  const confirm = async (p:any) =>
    svc.call("handoff.confirm",{handoffId:p.handoffDraft.id,digest:p.digest});
  await svc.waitForIdle();
  await confirm(await preview("B")); await svc.waitForIdle(); svc.close(); svc=start();
  await writeFile(sample,"X,2"); await utimes(sample,fixed,fixed);
  await writeFile(restored,"initial"); await unlink(removed);
  await assert.rejects(preview("A",{attachments:[".env"]}),{code:"ERR_HANDOFF_MATERIAL"});
  const p=await preview("A");
  assert.equal(p.handoffDraft.branch.id,segment.branchId);
  assert.deepEqual(p.handoffDraft.fileObservation.entries.map((v:any)=>[v.path,v.kind]),[
    ["deleted.txt","deleted"],["restore.txt","restored"],["sample.csv","modified"],
  ]);
  assert.ok(p.handoffDraft.fileObservation.previousSeq>0);
  assert.ok(p.handoffDraft.references.includes("sample.csv"));
  assert.doesNotMatch(p.handoffDraft.compiledPrompt,/private fixture|\.env/);
  await confirm(p); await confirm(p); await svc.waitForIdle();
  assert.equal(seen.length,3); assert.equal(seen[2],p.handoffDraft.compiledPrompt);
  const {events} = await svc.call("task.open",{taskId:task.id});
  assert.equal(events.find((e:any)=>e.type === "delivery.dispatching" && e.payload.handoffId === p.handoffDraft.id).payload.promptSha256,digest(seen[2]));
});

test("a stopped read-only turn records external dirty-file changes without assigning them to the agent", async t => {
  const { execFileSync } = await import("node:child_process");
  const root = await mkdtemp(join(tmpdir(), "glint-read-stop-")), cwd = join(root, "project");
  await mkdir(cwd);
  execFileSync("git", ["init", "-q", cwd]);
  const file = join(cwd, "notes.csv"), fixed = 1750100000;
  await writeFile(file, "A,0");
  execFileSync("git", ["-C", cwd, "add", "notes.csv"]);
  await writeFile(file, "A,1"); await utimes(file, fixed, fixed);
  let startTurn!: () => void, stopTurn!: () => void;
  const entered = new Promise<void>(resolve => { startTurn = resolve; });
  const stopped = new Promise<void>(resolve => { stopTurn = resolve; });
  const review = createTurnReview(join(root, "host"));
  const service = createTaskService({
    dataDir: join(root, "state"), captureReview: review.capture, discardReview: review.discard,
    adapter: { async open() { return {
      vendorSessionId: "readonly-session",
      async send() { startTurn(); await stopped; return { status: "interrupted" }; },
      async interrupt() { stopTurn(); }, async close() { stopTurn(); },
    }; } },
  });
  t.after(async () => { stopTurn(); await service.shutdown(); await rm(root, { recursive: true, force: true }); });
  const { task, segment, dispatchId } = await service.call("task.create", { cwd, providerId: "codex", modelId: "reader",
    permissionMode: "read_only", initialPrompt: "Read only" });
  await entered;
  await writeFile(file, "A,2"); await utimes(file, fixed, fixed);
  await service.call("task.stop", { taskId: task.id, expectedSegmentId: segment.id });
  await service.waitForIdle();
  const detail = await service.call("task.open", {taskId: task.id});
  assert.equal(detail.task.status, "interrupted");
  const audit = detail.events.find((e:any) => e.type === "files.observed" && e.payload.dispatchId === dispatchId);
  assert.ok(audit.payload.readOnly && audit.payload.comparable);
  assert.deepEqual(audit.payload.changes, [{path:"notes.csv",kind:"modified"}]);
  assert.equal(audit.payload.changedCount, 1);
  assert.equal(audit.payload.coverage.hashed, 1);
});
