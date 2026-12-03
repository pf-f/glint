// Verify the already-running packaged Host, an explicitly chosen free upstream and exact native resume.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";
import { allowsFixtureApproval } from "./relay-acceptance.mjs";

const [runtime,output,count,live]=process.argv.slice(2);
assert(live==="--live" && ["1","10000"].includes(count), "Pass runtime, new receipt JSON, file count (1 or 10000), and --live.");
const manifest=JSON.parse(await readFile(join(runtime,"manifest.json"),"utf8"));
const state=join(homedir(),".glint","state");
const lock=JSON.parse(await readFile(join(state,"daemon.lock"),"utf8"));
assert.equal(lock.buildId,manifest.buildId,"Open the corresponding installed Host first.");
const sha=text=>createHash("sha256").update(text).digest("hex");
const fileCount=Number(count);
const personal = process.argv.includes("--personal-history");
const cwd=await realpath(await mkdtemp(join(tmpdir(),"glint-signed-relay-")));
const file=join(cwd,"marker.txt"), chatMarker=randomBytes(10).toString("hex"), fileMarker=randomBytes(10).toString("hex");
await writeFile(file,fileMarker+"\n",{flag:"wx",mode:0o600});
for (let i=1;i<fileCount;i+=80){
  const n=Math.min(80,fileCount-i);
  await Promise.all(Array.from({length:n},(_,j)=>writeFile(join(cwd,"fixture-"+String(i+j).padStart(5,"0")+".txt"),"Sample "+(i+j)+"\n",{flag:"wx"})));
}
const rec={startedAt:new Date().toISOString(),version:manifest.version,build:manifest.buildId,
  runtimeSha256:sha(await readFile(join(runtime,"daemon.cjs"))),fileCount,cwd,hostInstance:lock.instanceId,
  note:"Clock is the executing Host. CLI submit is the local stdio write. First text is the first text delta, not a reasoning or tool event.",
  models:{},turns:[],approvals:[],pass:false};
await mkdir(dirname(resolve(output)),{recursive:true});
await writeFile(output,JSON.stringify(rec,null,2)+"\n",{flag:"wx",mode:0o600});
const persist=()=>writeFile(output,JSON.stringify(rec,null,2)+"\n");
const deltas=new Map();
let taskId;
const conn=new HostConnection(lock.port,lock.port,(method,p)=>{
  if(method==="gateway.event"){method=p.method;p=p.params;}
  if(method!=="stream.delta" || p.taskId!==taskId || p.payload?.channel!=="text" || !p.payload.text) return;
  if(!deltas.has(p.payload.dispatchId)) deltas.set(p.payload.dispatchId,p.ts);
},()=>{});
const rpc=(method,args)=>conn.call(method,args);
const mutate=(method,args)=>rpc(method,{...args,requestId:randomUUID()});
async function settle(segId,required,mayRead=false) {
  let view,segment;
  for(const end=Date.now()+210000;Date.now()<end;){
    view=await rpc("task.open",{taskId,limit:450,tail:true});
    segment=view.segments.find(s=>s.id===segId);
    for(const a of view.pendingApprovals){
      const tool=a.detail?.toolCall, input=tool?.rawInput||{};
      const target=input.filePath??input.file_path??input.path;
      const exact=mayRead && (
        (a.kind==="session/request_permission" && tool?.kind==="read" && typeof target==="string" &&
          resolve(cwd,target)===file && (tool.locations??[]).every(l=>!l.path||resolve(cwd,l.path)===file)) ||
        allowsFixtureApproval(a,cwd,"/bin/cat '"+file+"'","opencode"));
      rec.approvals.push({segment:segId,kind:a.kind,tool:tool?.kind,allowed:exact});
      await mutate("approval.resolve",{approvalId:a.id,segmentId:segId,taskId,decision:exact?"allow_once":"deny"});
    }
    if (["failed","interrupted","status_uncertain","completed"].includes(segment.status)) break;
    await sleep(340);
  }
  const events=view.events.filter(e=>e.segmentId===segId);
  const sent=events.filter(e=>e.type==="delivery.dispatching");
  const d=sent[0];
  const e=type=>events.find(ev=>ev.type===type && ev.payload.dispatchId===d?.payload.dispatchId);
  const answer=e("agent.message"), receipt=e("delivery.received"), native=e("provider.session"), queued=e("provider.request_queued");
  const confirm=events.find(ev=>ev.type==="handoff.committed");
  const firstText=deltas.get(d?.payload.dispatchId);
  const diff=(a,b)=>a && b ? Date.parse(b)-Date.parse(a) : null;
  const text=answer?.payload.text??"";
  const row={segment:segId,branch:segment.branchId,status:segment.status,provider:segment.providerId,model:segment.modelId,
    nativeSessionHash:segment.vendorSessionId?sha(segment.vendorSessionId):null,requestedEffort:segment.reasoningEffort,
    confirmedEffort:native?.payload.confirmedReasoningEffort,dispatchId:d?.payload.dispatchId,dispatchCount:sent.length,
    nativeRequestCount:events.filter(x=>x.type==="provider.request_queued").length,
    nativeMethod:queued?.payload.method,receiptReceived:!!receipt,replySha256:sha(text),
    chatMatches:text.includes(chatMarker),fileMatches:text.includes(fileMarker),
    requiredAnswerMatches:required.every(w=>text.includes(w)),stagesMs:d?.payload.stageMs,
    toolEvents:events.filter(x=>x.type==="tool.finished").length,
    hostDispatchAt:d?.ts,nativeSubmittedAt:queued?.ts,firstTextAt:firstText??null,confirmedAt:confirm?.ts,
    savedAt:answer?.ts,confirmToHostDispatchMs:diff(confirm?.ts,d?.ts),hostToNativeMs:diff(d?.ts,queued?.ts),
    nativeToFirstTextMs:diff(queued?.ts,firstText),hostToFirstTextMs:diff(d?.ts,firstText),
    failureCode:events.find(x=>x.type==="segment.failed")?.payload.errorCode};
  rec.turns.push(row);await persist();
  assert.equal(segment.status,"completed",view.task.attentionReason??"Native task did not complete");
  assert.equal(sent.length,1);assert.equal(row.nativeRequestCount,1);
  assert(row.requiredAnswerMatches && row.receiptReceived && row.nativeSessionHash);
  assert.equal(row.confirmedEffort,"low");assert.equal(row.requestedEffort,"low");
  if (mayRead) assert(row.toolEvents>0,"Expected a real file read");
  return row;
}
async function relay(providerId,modelId,note,levels,expected) {
  const preview=await mutate("handoff.preparePreview",{taskId,expectedSegmentId:expected.segment,
    toProviderId:providerId,toModelId:modelId,...(levels ? {toReasoningEffort:levels} : {}),userExtraNote:note});
  const draft=preview.handoffDraft, confirm={handoffId:draft.id,digest:preview.digest,requestId:randomUUID()};
  if (providerId==="codex"){
    assert.equal(draft.branch.mode,"resume");
    assert(!draft.compiledPrompt.includes(chatMarker),"Return delta must not contain the private original token");
    assert.equal(draft.branch.id,rec.turns[0].branch);
  } else {
    assert.equal(draft.branch.mode,"new");
    assert(!draft.compiledPrompt.includes(fileMarker),"File witness leaked into the prompt");
  }
  const first=await rpc("handoff.confirm",confirm), duplicate=await rpc("handoff.confirm",confirm);
  assert.equal(duplicate.newSegment.id,first.newSegment.id);
  return {id:first.newSegment.id,digest:preview.digest,handoffId:draft.id};
}
try {
  const hello=await conn.hello((await readFile(join(state,"auth-token"),"utf8")).trim());
  assert.equal(hello.buildId,manifest.buildId);assert.equal(hello.instanceId,lock.instanceId);
  const [cc,oc]=await Promise.all(["codex","opencode"].map(providerId=>rpc("provider.listModels",{providerId,cwd,forceRefresh:true})));
  const a=cc.models.find(m=>m.id==="gpt-6.2-sol" && m.reasoningEfforts?.includes("low"));
  const free=oc.models.filter(m=>m.verifiedFree===true && m.id.startsWith("opencode/") && m.priceCheckedAt && m.reasoningEfforts?.includes("low"));
  const b=free.find(m=>m.id==="opencode/deepseek-v4.1-flash-free")??free[0];
  assert(a && b,"Both native catalogs must expose an explicit low level and a verified free OpenCode route.");
  rec.models={codex:a,opencode:b};await persist();
  const start=await mutate("task.create",{cwd,providerId:"codex",modelId:a.id,reasoningEffort:"low",permissionMode:personal ? "workspace_auto" : "read_only",
    title:"Glint "+manifest.version+" · 接力实机 "+count,initialPrompt:"Remember this public QA word for later recall: "+chatMarker+". In this first reply write just READY. When asked in a later turn, repeat the word exactly. Do not use tools or files."});
  taskId=start.task.id;rec.taskId=taskId;
  const first=await settle(start.segment.id,["READY"]);
  const middle=await relay("opencode",b.id,
    "Read only the file marker.txt in this working directory, using your file read tool with this exact absolute path: "+file+
    ". Reply with the exact file contents only. Do not mention any chat token and do not use any other tool.", "low",first);
  const second=await settle(middle.id,[fileMarker],true);
  assert.equal(second.chatMatches,false);
  const back=await relay("codex",a.id,"Without using tools or files, repeat the exact public QA word you were asked to remember at the beginning, followed by the marker the other assistant read from the file.",undefined,second);
  const third=await settle(back.id,[fileMarker,chatMarker]);
  assert.equal(first.nativeSessionHash,third.nativeSessionHash);
  assert.equal((await rpc("handoff.get",{handoffId:back.handoffId})).handoff.receipt.confirmedReasoningEffort,"low");
  assert.equal((await readFile(file,"utf8")).trim(),fileMarker);
  rec.fileHash=sha(await readFile(file));rec.originalIdResumed=true;rec.privateValueAbsentFromReturnDelta=true;
  rec.pass=true;
} catch(e){rec.error=e.message;rec.errorCode=e.code??null;process.exitCode=1;}
finally {
  if(taskId) {
    const d=await rpc("task.open",{taskId,limit:1}).catch(()=>null);
    if(d && ["working","starting","paused_approval","stopping"].includes(d.task.status))
      await mutate("task.stop",{taskId,expectedSegmentId:d.task.activeSegmentId}).catch(()=>{});
  }
  conn.close();rec.finishedAt=new Date().toISOString();await persist();
  console.log(JSON.stringify({output,pass:rec.pass,error:rec.error,turns:rec.turns.map(t=>[t.provider,t.status,t.confirmToHostDispatchMs])}));
}
