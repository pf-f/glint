// Resume the last worktree relay in an isolated verify-worktree-native fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [bundle, fixture, earlier, out] = process.argv.slice(2);
const app = await realpath(bundle);
const root = await realpath(fixture), temp = await realpath(tmpdir());
assert.equal(dirname(root), temp);
assert(basename(root).startsWith("glint-worktrees-live-"));
const home = join(root,"host"), main = join(root,"main");
const runtime = join(app,"Contents/Resources/runtime");
const previous = JSON.parse(await readFile(earlier,"utf8"));
const report = { build: JSON.parse(await readFile(join(runtime,"manifest.json"),"utf8")).buildId,
  startedAt:new Date().toISOString(), previous:basename(earlier), checks:{}, approvals:[], passed:false };
assert.equal(report.build,previous.build);
assert(previous.checks.children?.nativeWrites && previous.checks.integrated?.originalSession && previous.checks.review?.expectedMarkerInReply);
const child=spawn(join(app,"Contents/MacOS/Glint"),[join(runtime,"daemon.cjs")],{
  env:{...process.env,GLINT_HOME:home,GLINT_RUNTIME_DIR:runtime,ELECTRON_RUN_AS_NODE:"1"},stdio:["ignore","ignore","inherit"]});
const sha = text => createHash("sha256").update(text).digest("hex");
let conn;
async function until(check,ms=180000) {
  for (const end=Date.now()+ms; Date.now()<end;) {const v=await check();if(v)return v;await sleep(350);}
  throw Error("Timed out");
}
const rpc=(m,p={})=>conn.call(m,p);
const send=(m,p)=>rpc(m,{...p,requestId:randomUUID()});
try {
  const lock=await until(async()=>{
    if(child.exitCode!==null) throw Error("Fixture Host exited with code "+child.exitCode);
    return readFile(join(home,"state/daemon.lock"),"utf8").then(JSON.parse).then(v=>v.pid===child.pid && v).catch(()=>null);
  },60000);
  assert.equal(lock.buildId,report.build);
  conn=new HostConnection(lock.port,lock.port,()=>{},()=>{});
  await conn.hello((await readFile(join(home,"state/auth-token"),"utf8")).trim());
  const groups=(await rpc("parallel.list")).groups;
  const ids=new Set(groups.map(g=>g.sourceTaskId));
  assert.equal(ids.size,1);
  const taskId=[...ids][0];
  const open=()=>rpc("task.open",{taskId,limit:300});
  let d=await open();
  const original=d.segments[0], target=d.segments.at(-1), cwd=d.task.cwd;
  assert.equal(d.task.projectCwd,main);assert.notEqual(cwd,main);
  assert(cwd.startsWith(join(home,"worktrees")+"/"));assert.equal(target.status,"interrupted");
  const marker=(await readFile(join(cwd,"handoff.txt"),"utf8")).trim();
  assert.equal((await readFile(join(main,"handoff.txt"),"utf8")).trim(),marker);
  const choices=(await rpc("provider.listModels",{providerId:"opencode",cwd,forceRefresh:true})).models;
  assert([target.modelId,original.modelId].every(id=>choices.some(m=>m.id===id && m.verifiedFree===true)));
  const oldEnd=d.task.lastEventSeq;
  const repaired=await send("task.sendPrompt",{taskId,prompt:"Use the native Read tool directly on this exact file: "+join(cwd,"handoff.txt")+". Return only its contents. A prior lookup was stopped. Use no other files."});
  async function settle(expected,after,directory,allowRead) {
    return until(async()=>{
      const d=await open();
      for(const a of d.pendingApprovals){
        const t=a.detail?.toolCall, raw=t?.rawInput??{};
        const path=raw.filePath??raw.file_path??raw.filepath??raw.path;
        const read=t?.kind==="read" && path===join(directory,"handoff.txt") &&
          (t.locations??[]).every(l=>l.path===join(directory,"handoff.txt"));
        const glob=t?.name==="glob" && t.kind==="search" && raw.pattern==="handoff.txt" &&
          Object.keys(raw).length===1 && !(t.locations??[]).length;
        const allow=allowRead && a.kind==="session/request_permission" && (read || glob);
        report.approvals.push({kind:t?.kind,allow});
        await send("approval.resolve",{taskId,segmentId:a.segmentId,approvalId:a.id,decision:allow?"allow_once":"deny"});
      }
      const events=d.events.filter(e=>e.seq>after);
      if(events.some(e=>e.type==="segment.failed" || e.type==="segment.interrupted"))throw Error("Native task interrupted or failed");
      const reply=events.findLast(e=>e.type==="agent.message");
      if(!reply || d.task.status!=="completed") return false;
      assert(reply.payload.text.includes(expected));
      assert.equal(events.filter(e=>e.type==="delivery.dispatching").length,1);
      return {reply:reply.id,session:d.segments.at(-1).vendorSessionId,last:d.task.lastEventSeq,cwd:d.task.cwd};
    });
  }
  const moved=await settle(marker,oldEnd,cwd,true);
  assert.equal(moved.session,target.vendorSessionId);
  report.checks.readInTarget={markerSha256:sha(marker),sessionRetained:true,replyEvent:moved.reply,dispatchId:repaired.dispatchId};
  const {handoffDraft:h}=await send("handoff.preparePreview",{taskId,toWorktreeCwd:main,toProviderId:"opencode",toModelId:original.modelId,
    userExtraNote:"Reply with RETURNED only. Use no tools."});
  assert.equal(h.branch.mode,"resume");
  const params={handoffId:h.id,digest:h.digest,requestId:randomUUID()};
  const [one,two]=await Promise.all([rpc("handoff.confirm",params),rpc("handoff.confirm",params)]);
  assert.equal(one.newSegment.id,two.newSegment.id);
  const back=await settle("RETURNED",moved.last,main,false);
  assert.equal(back.session,original.vendorSessionId);assert.equal(back.cwd,main);
  report.checks.return={replyEvent:back.reply,originalSession:true,duplicateDispatch:false};
  report.passed=true;
} catch(e){report.error=String(e.stack||e);}
finally {
  if(conn){await rpc("system.shutdown",{stopRunningTasks:true}).catch(()=>{});conn.close();}
  if(child.exitCode===null)child.kill();
  report.finishedAt=new Date().toISOString();
  await writeFile(out,JSON.stringify(report,null,2)+"\n");
}
console.log(JSON.stringify(report));
process.exitCode=report.passed?0:1;
