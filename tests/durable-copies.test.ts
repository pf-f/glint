import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createParallelFiles } from "../packages/daemon/src/tasks/parallel-files.ts";

async function fixture(t: { after(fn: () => unknown): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(),"glint-durable-")));
  const data = join(root,"host"), cwd = join(root,"documents");
  await mkdir(cwd);
  await mkdir(join(cwd,"private"));
  await mkdir(join(cwd,"drafts"));
  const report = join(cwd,"drafts","report.txt");
  await writeFile(report,"original\n");
  const runs: any[] = [];
  const start = () => createTaskService({
    dataDir: data,
    parallel: {files:createParallelFiles(data), assertIsolation: async () => {}},
    adapter: { async open(p) {
      const session = p.vendorSessionId ?? "native-"+p.segmentId;
      return {vendorSessionId:session, loadSession:true, close:async()=>{}, interrupt:async()=>{},
        async send(prompt) {
          runs.push({...p, session, prompt});
          return {status:"completed", vendorSessionId:session, vendorTurnId:"turn-"+runs.length, text:"test response "+runs.length};
        }};
    }},
  });
  let service = start();
  t.after(async () => { await service.shutdown(); await rm(root,{recursive:true,force:true}); });
  const call = (method: string, params: any) => service.call(method,params) as Promise<any>;
  const {task} = await call("task.create",{cwd, initialPrompt:"start",providerId:"codex",modelId:"parent"});
  await service.waitForIdle();
  const setLocks = (protectedPaths: string[]) => call("fs.setProtectedPaths",{taskId:task.id,protectedPaths});
  await setLocks(["private"]);
  const request = {sourceTaskId:task.id,prompt:"edit report",mode:"write",strategy:"durableCopy",members:[{providerId:"codex",modelId:"alpha"}],requestId:"prepare"};
  const {group} = await call("parallel.prepare",request);
  await call("parallel.confirm",{groupId:group.id,digest:group.digest,requestId:"confirm"});
  for (let i=0;i<100;i++) {
    const state = (await call("parallel.get",{groupId:group.id})).group.members[0];
    if (state.status === "completed") break;
    if (state.errorCode) throw new Error(state.errorCode+" "+state.errorMessage);
    await new Promise(resolve => setTimeout(resolve,25));
  }
  await service.waitForIdle();
  const [member] = (await call("parallel.get",{groupId:group.id})).group.members;
  assert.equal(member.status,"completed");
  return {data,cwd,report,call,runs,group,member,request,setLocks,
    idle:() => service.waitForIdle(), terminal:() => service.checkTerminal(member.taskId),
    async restart(stopped?:()=>unknown) { await service.shutdown(); await stopped?.(); service=start(); }};
}

test("a protected document copy keeps one native session per assistant across handoffs and restart",async t=>{
  const f=await fixture(t);
  const handoff=async (toProviderId:string,toModelId:string) => {
    const {handoffDraft:h}=await f.call("handoff.preparePreview",{taskId:f.member.taskId,toProviderId,toModelId});
    await f.call("handoff.confirm",{handoffId:h.id,digest:h.digest});
    await f.idle();
    return h;
  };
  await writeFile(join(f.member.cwd,"drafts","report.txt"),"member's version\n");
  await handoff("opencode","opencode/fixture-free");
  await f.restart();
  const returned=await handoff("codex","alpha");
  assert.equal(returned.branch.mode,"resume");
  const turns=f.runs.filter(r=>r.cwd===f.member.cwd);
  assert.deepEqual(turns.map(r=>r.providerId),["codex","opencode","codex"]);
  assert.equal(turns[0].session,turns[2].session);
  assert.notEqual(turns[1].session,turns[2].session);
  for (const turn of turns) {
    assert.equal(turn.frozenLaunch.parallelIsolation,true);
    assert.equal(turn.frozenLaunch.parallelSourceRoot,f.cwd);
    assert.deepEqual(turn.frozenLaunch.protectedPaths,[join(f.member.cwd,"private")]);
  }
  assert.equal(await readFile(f.report,"utf8"),"original\n");
  const child=await f.call("task.open",{taskId:f.member.taskId});
  assert.equal(child.task.parentTaskId,f.request.sourceTaskId);
  assert.equal(child.task.cwd,f.member.cwd);
  assert.throws(f.terminal);
  await assert.rejects(f.call("parallel.prepare",{...f.request,requestId:"multi",members:[...f.request.members,...f.request.members]}),{code:"ERR_INVALID"});
  await f.setLocks(["private","drafts"]);
  await assert.rejects(f.call("task.sendPrompt",{taskId:f.member.taskId,prompt:"continue"}),{code:"ERR_PROTECTION_CHANGED"});
  await f.setLocks(["private"]);
  await rename(f.member.cwd,f.member.cwd+".original");
  await mkdir(f.member.cwd);
  await assert.rejects(f.call("task.sendPrompt",{taskId:f.member.taskId,prompt:"continue"}),{code:"ERR_GROUP_STALE"});
  assert.equal(f.runs.length,4);
});

test("closing keeps document copies and audited undo; cleanup resumes with its persisted consent",async t=>{
  const f=await fixture(t), groupId=f.group.id;
  const copy=join(f.member.cwd,"drafts","report.txt");
  await writeFile(copy,"approved\n");
  const preview=await f.call("parallel.compare",{groupId});
  const receipt=await f.call("parallel.apply",{groupId,expectedDigest:preview.digest,requestId:"merge",selections:[{path:"drafts/report.txt",source:f.member.id}]});
  assert.equal(await readFile(f.report,"utf8"),"approved\n");
  await f.call("parallel.close",{groupId,requestId:"close"});
  await f.restart();
  assert.equal((await f.call("task.open",{taskId:f.member.taskId})).task.readOnly,true);
  assert.equal(await readFile(copy,"utf8"),"approved\n");
  assert.deepEqual(await f.call("parallel.storage",{groupId}),{state:"retained",batches:[receipt.mergeId]});
  await assert.rejects(f.call("parallel.purgeFiles",{groupId,confirm:true,batches:[],requestId:"bad"}),{code:"ERR_GROUP_STALE"});
  const undo=()=>f.call("parallel.undo",{groupId,mergeId:receipt.mergeId,requestId:"undo"});
  await f.setLocks(["drafts","private"]);
  await assert.rejects(undo(),{code:"ERR_PROTECTION_CHANGED"});
  await f.setLocks(["private"]);
  await writeFile(f.report,"external edit\n");
  await assert.rejects(undo(),{code:"ERR_PARALLEL_STALE"});
  assert.equal(await readFile(f.report,"utf8"),"external edit\n");
  await writeFile(f.report,"approved\n");
  await undo();
  assert.equal(await readFile(f.report,"utf8"),"original\n");
  const request={groupId,confirm:true,batches:[],requestId:"release"};
  // Model a process exit after the consent transaction and vault rename, before unlinking copies.
  await f.restart(async () => {
    const db=new DatabaseSync(join(f.data,"host.sqlite"));
    try {
      db.prepare("UPDATE parallelGroups SET envelope=json_set(envelope,'$.filesState','purging','$.purgeRequest',json(?)) WHERE id=?").run(JSON.stringify(request),groupId);
    } finally {db.close();}
    const vault=join(f.data,"parallel-files");
    await rename(join(vault,groupId),join(vault,".purging-"+groupId));
  });
  await f.idle();
  await f.call("parallel.purgeFiles",request);
  assert.deepEqual(await f.call("parallel.storage",{groupId}),{state:"released",batches:[]});
  await assert.rejects(readFile(copy),{code:"ENOENT"});
  assert.equal(await readFile(f.report,"utf8"),"original\n");
  assert.ok((await f.call("task.open",{taskId:f.member.taskId})).events.length>0);
});

test("old closed groups report actual disk inventory and preserve an orphaned member when the vault is missing",async t=>{
  const f=await fixture(t), groupId=f.group.id;
  await f.call("parallel.close",{groupId,requestId:"close"});
  await f.restart(async()=>{
    const db=new DatabaseSync(join(f.data,"host.sqlite"));
    try { db.prepare("UPDATE parallelGroups SET envelope=json_remove(envelope,'$.filesState') WHERE id=?").run(groupId); }
    finally { db.close(); }
  });
  assert.equal((await f.call("parallel.get",{groupId})).group.filesState,"unknown");
  assert.equal((await f.call("parallel.storage",{groupId})).state,"retained");
  const vault=join(f.data,"parallel-files",groupId);
  await rename(vault,vault+".preserved");
  assert.equal((await f.call("parallel.storage",{groupId})).state,"unverified");
  await assert.rejects(f.call("parallel.purgeFiles",{groupId,confirm:true,batches:[],requestId:"unsafe"}),{code:"ERR_GROUP_FILES_UNVERIFIED"});
  assert.equal(await readFile(join(f.member.cwd,"drafts","report.txt"),"utf8"),"original\n");
  await rename(vault+".preserved",vault);
  await f.call("parallel.purgeFiles",{groupId,confirm:true,batches:[],requestId:"explicit"});
  assert.equal((await f.call("parallel.storage",{groupId})).state,"released");
});
