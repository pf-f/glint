// Restart only a dedicated Host from the signed package and resume a non-Git member task.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";
import { allowsFixtureApproval } from "./relay-acceptance.mjs";

const [bundle,out]=process.argv.slice(2);
const app=await realpath(bundle);
execFileSync("/usr/bin/codesign",["--verify","--deep","--strict",app]);
const runtime=join(app,"Contents/Resources/runtime");
const root=await realpath(await mkdtemp(join(tmpdir(),"glint-durable-reopen-")));
const project=join(root,"documents"),home=join(root,"host"),resultName="result.txt", nonceName="reopen.txt";
await mkdir(project);
await mkdir(join(project,"locked"));
const seed=randomUUID(),marker=randomUUID(),nonce=randomUUID();
await writeFile(join(project,"source.txt"),seed+"\n");
const sha=text=>createHash("sha256").update(text).digest("hex");
const report={build:JSON.parse(await readFile(join(runtime,"manifest.json"),"utf8")).buildId,startedAt:new Date().toISOString(),
 fixture:project,privateHost:home,hosts:[],approvals:[],turns:[],passed:false};
const save=()=>writeFile(out,JSON.stringify(report,null,2)+"\n");
let child,exited,conn;
const call=(m,p={})=>conn.call(m,p);
const send=(m,p)=>call(m,{...p,requestId:randomUUID()});
function exactMemberCommand(a,cwd,command) {
 if(allowsFixtureApproval(a,cwd,command,"opencode"))return true;
 const t=a.detail?.toolCall,raw=t?.rawInput??{};
 return a.kind==="session/request_permission" && t?.kind==="execute" && t.name==="shell" &&
  t.title===command && raw.command===command && (raw.cwd===cwd||raw.workdir===cwd) &&
  Object.keys(raw).every(k=>["cwd","workdir","command"].includes(k)) &&
  (raw.cwd===undefined||raw.cwd===cwd) && (raw.workdir===undefined||raw.workdir===cwd) &&
  (t.locations??[]).every(l=>l.path===cwd);
}
async function until(fn,ms=200000){
 for(const end=Date.now()+ms;Date.now()<end;){const v=await fn();if(v)return v;await pause(450);}
 throw Error("Timed out waiting for fixture Host or turn");
}
async function start(){
 child=spawn(join(app,"Contents/MacOS/Glint"),[join(runtime,"daemon.cjs")],{
  stdio:["ignore","ignore","inherit"],env:{...process.env,GLINT_HOME:home,GLINT_RUNTIME_DIR:runtime,ELECTRON_RUN_AS_NODE:"1"}});
 exited=once(child,"exit");
 const lock=await until(async()=>{
  if(child.exitCode!==null) throw Error("Fixture daemon exited: "+child.exitCode);
  const entry=await readFile(join(home,"state/daemon.lock"),"utf8").then(JSON.parse).catch(()=>null);
  return entry?.pid===child.pid && entry;
 },45000);
 assert.equal(lock.buildId,report.build);
 conn=new HostConnection(lock.port,lock.port,()=>{},()=>{});
 await conn.hello((await readFile(join(home,"state/auth-token"),"utf8")).trim());
 const ping=await call("system.ping");assert.equal(ping.buildId,report.build);
 report.hosts.push({pid:lock.pid,instanceId:ping.instanceId,build:ping.buildId});
 await save();
}
async function shutdown(){
 if(!child)return;
 if(conn){
  if(child.exitCode===null)await call("system.shutdown",{stopRunningTasks:false});
  conn.close();conn=undefined;
 }
 await until(()=>child.exitCode!==null||child.signalCode!==null,45000);
 await exited;child=undefined;
}
const directoryIdentity=async path=>{
 const s=await stat(path,{bigint:true});
 return sha(JSON.stringify([await realpath(path),s.dev.toString(),s.ino.toString()]));
};
async function checkSource(){
 assert.equal(await readFile(join(project,"source.txt"),"utf8"),seed+"\n");
 for(const f of [resultName,nonceName,".git"])await assert.rejects(stat(join(project,f)),{code:"ENOENT"});
}
async function turn(taskId,since,expected,allow){
 return until(async()=>{
  const d=await call("task.open",{taskId,limit:250});
  for(const a of d.pendingApprovals){
   const approved=allow(a);
   report.approvals.push({kind:a.detail?.toolCall?.kind || a.kind,allow:approved});
   await send("approval.resolve",{taskId,segmentId:a.segmentId,approvalId:a.id,decision:approved?"allow_once":"deny"});
  }
  const events=d.events.filter(e=>e.seq>since);
  if(events.some(e=>["segment.failed","segment.interrupted"].includes(e.type)))throw Error("Native turn failed or interrupted: "+d.task.status);
  const reply=events.findLast(e=>e.type==="agent.message");
  if(d.task.status!=="completed"||!reply)return false;
  assert(expected.every(m=>reply.payload.text.includes(m)));
  const dispatch=events.filter(e=>e.type==="delivery.dispatching"),receipt=events.find(e=>e.type==="delivery.received");
  assert.equal(dispatch.length,1);assert.equal(dispatch[0].payload.dispatchId,receipt?.payload.dispatchId);
  const segment=d.segments.find(s=>s.id===d.task.activeSegmentId);
  assert(segment.vendorSessionId);
  const row={segmentId:segment.id,nativeSessionHash:sha(segment.vendorSessionId),provider:segment.providerId,model:segment.modelId,
   dispatch:receipt.payload.dispatchId,replyEvent:reply.id,replyHash:sha(reply.payload.text)};
  report.turns.push(row);await save();return {row,task:d.task};
 });
}
try{
 await start();
 const chosen=(await call("provider.listModels",{providerId:"opencode",cwd:project,forceRefresh:true})).models.find(m=>m.id==="opencode/deepseek-v4.1-flash-free" && m.verifiedFree===true);
 assert(chosen);report.model={id:chosen.id,verifiedFree:chosen.verifiedFree};
 const {task}=await send("task.create",{cwd:project,providerId:"opencode",modelId:chosen.id,initialPrompt:"Reply exactly READY. Use no tools."});
 await turn(task.id,0,["READY"],()=>false);
 await send("fs.setProtectedPaths",{taskId:task.id,protectedPaths:["locked"]});
 const command="printf '%s\\n' '"+marker+"' > "+resultName;
 const {group}=await send("parallel.prepare",{sourceTaskId:task.id,strategy:"durableCopy",mode:"write",protection:"strict",
  members:[{providerId:"opencode",modelId:chosen.id}],prompt:"Use the native shell/Bash tool once in this directory. Execute exactly this shell command with no additional command: "+command+". Return only DONE after it succeeds."});
 await send("parallel.confirm",{groupId:group.id,digest:group.digest});
 const member=await until(async()=>{
  const m=(await call("parallel.get",{groupId:group.id})).group.members[0];if(m.status==="failed")throw Error(m.errorMessage);return m.taskId && m;
 });
 const first=await turn(member.taskId,0,["DONE"],a=>exactMemberCommand(a,member.cwd,command));
 assert.equal((await readFile(join(member.cwd,resultName),"utf8")).trim(),marker);
 await checkSource();
 const identities={source:await directoryIdentity(project),copy:await directoryIdentity(member.cwd)};
 report.first={group:group.id,task:member.taskId,cwd:member.cwd,identities,sourceSha256:sha(seed+"\n"),markerSha256:sha(marker)};
 await shutdown();
 // This marker only exists in the copy after the first native process and the entire Host have exited.
 await writeFile(join(member.cwd,nonceName),nonce+"\n");
 await start();
 assert.notEqual(report.hosts[0].instanceId,report.hosts[1].instanceId);
 const entry=(await call("parallel.get",{groupId:group.id})).group.members[0];
 assert.equal(entry.taskId,member.taskId);assert.equal(entry.cwd,member.cwd);
 assert.deepEqual({source:await directoryIdentity(project),copy:await directoryIdentity(entry.cwd)},identities);
 const reopened=await call("task.open",{taskId:entry.taskId,limit:20});
 assert.equal(reopened.task.cwd,member.cwd);assert.equal(reopened.task.parentTaskId,task.id);
 assert.equal(reopened.task.activeSegmentId,first.row.segmentId);
 const cat="cat "+resultName+" "+nonceName;
 await send("task.sendPrompt",{taskId:entry.taskId,prompt:"Read exactly "+join(entry.cwd,resultName)+" and "+join(entry.cwd,nonceName)+". Use the native Read tool on each absolute path, or run exactly `"+cat+"`. Return both file contents. Use no other files or tools."});
 const second=await turn(entry.taskId,reopened.task.lastEventSeq,[marker,nonce],a=>{
  const t=a.detail?.toolCall,raw=t?.rawInput??{},target=raw.filePath??raw.file_path??raw.filepath??raw.path;
  const files=[join(entry.cwd,resultName),join(entry.cwd,nonceName)];
  const read=t?.kind==="read" && typeof target==="string" && files.includes(resolve(entry.cwd,target)) &&
   (t.locations??[]).every(l=>files.includes(resolve(entry.cwd,l.path)));
  return (a.kind==="session/request_permission" && read) || exactMemberCommand(a,entry.cwd,cat);
 });
 assert.equal(second.row.segmentId,first.row.segmentId);
 assert.equal(second.row.nativeSessionHash,first.row.nativeSessionHash);
 assert.notEqual(second.row.dispatch,first.row.dispatch);
 await checkSource();report.checks={hostExitedAndReopened:true,stableDirectoryIdentities:true,restoredSameTask:true,
  reusedNativeSession:true,readFirstResult:true,readPostExitNonceHash:sha(nonce),unchangedSource:true};
 await shutdown();report.passed=true;
}catch(e){report.error=String(e.stack||e);}
finally{
 if(child){
  if(conn)await call("system.shutdown",{stopRunningTasks:true}).catch(()=>{});
  conn?.close();if(child.exitCode===null)child.kill();
 }
 report.finishedAt=new Date().toISOString();await save();
}
console.log(JSON.stringify({passed:report.passed,turns:report.turns.length,hosts:report.hosts.length,error:report.error}));
process.exitCode=report.passed?0:1;
