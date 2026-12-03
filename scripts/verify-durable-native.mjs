// Run against an installed, authenticated Glint Host. Only the dedicated fixture is mutated.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";
import { allowsFixtureApproval } from "./relay-acceptance.mjs";

const [runtime, output] = process.argv.slice(2);
assert(runtime && output, "Pass installed runtime directory and new receipt JSON");
const build = JSON.parse(await readFile(join(runtime,"manifest.json"),"utf8")).buildId;
const state = join(homedir(),".glint","state");
const root = await realpath(await mkdtemp(join(tmpdir(),"glint-durable-live-")));
const project = join(root,"documents"), rel = "drafts/report.txt";
const file = cwd => join(cwd,rel);
const sha = s => createHash("sha256").update(s).digest("hex");
const id = () => randomUUID();
const markers = Array.from({length:4}, () => id());
const report = {build, startedAt:new Date().toISOString(), fixture:project, passed:false, runs:[], checks:{}, approvals:[]};
await mkdir(project);
await mkdir(join(project,"private"));
await mkdir(join(project,"drafts"));
await writeFile(file(project),markers[0]+"\n");
const save = () => writeFile(output,JSON.stringify(report,null,2)+"\n",{mode:0o600});
let conn;
async function connect() {
  const lock=JSON.parse(await readFile(join(state,"daemon.lock"),"utf8"));
  assert.equal(lock.buildId,build,"Installed Host and runtime must have the same build");
  const c=new HostConnection(lock.port,lock.port,()=>{},()=>{});
  try { await c.hello((await readFile(join(state,"auth-token"),"utf8")).trim()); }
  catch(e){ c.close(); throw e; }
  conn=c;
  assert.equal((await rpc("system.ping",{})).buildId,build);
}
const rpc=(m,p)=>conn.call(m,p);
const send=(m,p)=>rpc(m,{...p,requestId:id()});
async function until(fn,timeout=240000) {
  for(const end=Date.now()+timeout;Date.now()<end;) {const value=await fn();if(value)return value;await sleep(480);}
  throw Error("Fixture timed out");
}
async function settle(taskId, marker, command, cwd, provider) {
  const result=await until(async()=>{
    const d=await rpc("task.open",{taskId,limit:300});
    for(const a of d.pendingApprovals) {
      const tool=a.detail?.toolCall, input=tool?.rawInput ?? {};
      const target=input.filePath ?? input.file_path ?? input.filepath ?? input.path;
      const allow=(provider==="opencode" && tool?.kind==="read" && typeof target==="string" &&
        resolve(cwd,target)===file(cwd) && (tool.locations??[]).every(l=>!l.path||resolve(cwd,l.path)===file(cwd))) ||
        allowsFixtureApproval(a,cwd,command,provider);
      report.approvals.push({kind:a.kind,tool:tool?.kind,allow});
      await send("approval.resolve",{taskId,approvalId:a.id,segmentId:a.segmentId,decision:allow?"allow_once":"deny"});
    }
    if(["failed","interrupted","status_uncertain"].includes(d.task.status))
      throw Error(d.events.findLast(e=>e.type==="segment.failed")?.payload?.message||d.task.status);
    return d.task.status==="completed" && d;
  });
  const seg=result.segments.find(s=>s.id===result.task.activeSegmentId) ?? result.segments.at(-1);
  const events=result.events.filter(e=>e.segmentId===seg.id);
  const dispatches=events.filter(e=>e.type==="delivery.dispatching");
  const reply=events.findLast(e=>e.type==="agent.message");
  const sent=events.find(e=>e.type==="user.message");
  const receipt=events.find(e=>e.type==="delivery.received");
  assert(reply?.payload?.text?.includes(marker),"Native reply did not contain expected marker");
  assert(seg.vendorSessionId && dispatches.length===1,"Expected one native dispatch and a native session ID");
  assert.equal(receipt?.payload?.dispatchId,dispatches[0].payload.dispatchId);
  const run={provider,model:seg.modelId,cwd,sessionHash:sha(seg.vendorSessionId),dispatch:dispatches[0].payload.dispatchId,
    sentTextHash:sha(sent.payload.text),replyEvent:reply.id,replyHash:sha(reply.payload.text),markerHash:sha(marker),
    dispatchedAt:dispatches[0].ts,receivedAt:receipt.ts,repliedAt:reply.ts};
  report.runs.push(run);await save();
  return run;
}
try {
  await connect();
  const [c,o]=await Promise.all(["codex","opencode"].map(providerId=>rpc("provider.listModels",{providerId,cwd:project,forceRefresh:true})));
  const a=c.models.find(m=>m.id==="gpt-6.2-sol")||c.models[0];
  const available=o.models.filter(m=>m.verifiedFree===true && m.id.startsWith("opencode/"));
  const b=available.find(m=>m.id==="opencode/deepseek-v4.1-flash-free")||available[0];
  assert(a && b,"Native Codex and a verified free official OpenCode model required");
  report.models={codex:a.id,opencode:b.id,verifiedFree:b.verifiedFree};await save();
  const parent=await send("task.create",{cwd:project,providerId:"opencode",modelId:b.id,
    title:"Glint 1.4 · 文稿副本验收",initialPrompt:"Reply exactly READY. Do not use tools."});
  await settle(parent.task.id,"READY","",project,"opencode");
  const locks=paths=>send("fs.setProtectedPaths",{taskId:parent.task.id,protectedPaths:paths});
  await locks(["private"]);
  const writeCommand="printf '%s\\n' '"+markers[1]+"' > "+rel;
  const {group}=await send("parallel.prepare",{sourceTaskId:parent.task.id,strategy:"durableCopy",mode:"write",protection:"strict",
    members:[{providerId:"codex",modelId:a.id,title:"Document revision"}],
    prompt:"In this working copy execute exactly this single shell command: "+writeCommand+
      ". Do not use apply_patch or any other command. After it succeeds return exactly "+markers[1]+"."});
  report.group=group.id;
  await send("parallel.confirm",{groupId:group.id,digest:group.digest});
  const member=await until(async()=>{
    const m=(await rpc("parallel.get",{groupId:group.id})).group.members[0];
    if(m.status==="failed")throw Error(m.errorMessage||m.errorCode);return m.taskId && m;
  });
  const first=await settle(member.taskId,markers[1],writeCommand,member.cwd,"codex");
  assert.equal(await readFile(file(member.cwd),"utf8"),markers[1]+"\n");
  assert.equal(await readFile(file(project),"utf8"),markers[0]+"\n");
  const readCommand="cat "+rel;
  async function handoff(provider,model,marker) {
    const {handoffDraft:draft}=await send("handoff.preparePreview",{taskId:member.taskId,toProviderId:provider,toModelId:model,
      userExtraNote:"A person has independently edited "+rel+". Run exactly `"+readCommand+"` or use the native Read tool on that file. Return only its current contents; do not infer them from the conversation."});
    const key={handoffId:draft.id,digest:draft.digest,requestId:id()};
    const [x,y]=await Promise.all([rpc("handoff.confirm",key),rpc("handoff.confirm",key)]);
    assert.equal(x.newSegment.id,y.newSegment.id);
    const run=await settle(member.taskId,marker,readCommand,member.cwd,provider);
    assert.equal(run.sentTextHash,sha(draft.compiledPrompt));
    return {run,branch:draft.branch.mode,observation:draft.fileObservation?.entries??[],compiledPromptHash:sha(draft.compiledPrompt),
      deltaText:draft.fileObservation?.text,compiledHasObservation:draft.compiledPrompt.includes(draft.fileObservation?.text??"NO OBSERVATION")};
  }
  await writeFile(file(member.cwd),markers[2]+"\n");
  report.checks.B=await handoff("opencode",b.id,markers[2]);
  conn.close();conn=undefined;await connect();
  await writeFile(file(member.cwd),markers[3]+"\n");
  const back=await handoff("codex",a.id,markers[3]);
  report.checks.return=back;
  assert.equal(back.run.sessionHash,first.sessionHash);
  assert.equal(back.branch,"resume");
  assert(back.compiledHasObservation && back.observation.some(e=>e.path===rel && e.kind==="modified"),"Missing repeated-path content evidence in resume payload");
  assert.equal(await readFile(file(project),"utf8"),markers[0]+"\n");
  const groupId=group.id;
  const preview=await rpc("parallel.compare",{groupId});
  const receipt=await send("parallel.apply",{groupId,expectedDigest:preview.digest,selections:[{path:rel,source:member.id}]});
  assert.equal(await readFile(file(project),"utf8"),markers[3]+"\n");
  await send("parallel.close",{groupId});
  const inventory=await rpc("parallel.storage",{groupId});
  assert(inventory.batches.includes(receipt.mergeId));
  assert.equal(await readFile(file(member.cwd),"utf8"),markers[3]+"\n");
  const undo=()=>send("parallel.undo",{groupId,mergeId:receipt.mergeId});
  await locks(["private","drafts"]);
  await assert.rejects(undo(),e=>/ERR_PROTECTION_CHANGED|目录锁/.test(String(e.code)+" "+e.message));
  await locks(["private"]);
  await undo();assert.equal(await readFile(file(project),"utf8"),markers[0]+"\n");
  report.checks.files={sourceChangedOnlyByConfirmedApply:true,closeRetained:inventory,lateLockStoppedUndo:true,restoredOriginal:true};
  await send("task.update",{taskId:member.taskId,archived:true});
  await send("task.update",{taskId:parent.task.id,archived:true});
  report.passed=true;
} catch(e) { report.error=String(e.stack||e); }
finally {conn?.close();report.finishedAt=new Date().toISOString();await save();}
console.log(JSON.stringify({build,passed:report.passed,runs:report.runs.length,error:report.error}));
process.exitCode=report.passed?0:1;
