// One-shot, model-free experiment; runs the production OpenCode adapter and review capture in an empty lab project.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
const [out] = process.argv.slice(2);
assert(out);
const root = await realpath(await mkdtemp(join(tmpdir(),"glint-model-free-overlap-")));
const cwd = join(root,"ten-thousand"), data = join(root,"host");
await mkdir(cwd); await mkdir(data);
for(let offset=0;offset<10000;offset+=100)
  await Promise.all(Array.from({length:100},(_,j)=>writeFile(join(cwd,String(offset+j).padStart(5,"0")+".txt"),"observation "+(offset+j)+"\n")));
const report = {startedAt:new Date().toISOString(),platform:process.platform,fixtureFileCount:10000,
  productionOrder:"adapter.open followed by capture(before) followed by dispatch checks",method:"Same installed OpenCode CLI, production resolveLaunch/open and writable before-capture. No prompts sent. Intercepted only fixture child stdin method names and recorded process-group IDs.",
  trials:[],cancellations:[],nativePromptCalls:0,writes:[],passed:false};
const save = ()=>writeFile(out,JSON.stringify(report,null,2)+"\n");
const events=[];
const observer=watch(cwd,(kind,name)=>{events.push({kind,name});});
const rawSpawn=childProcess.spawn;
let current;
childProcess.spawn=function(binary,args,options){
  const proc=rawSpawn.call(this,binary,args,options);
  if(current && options?.cwd===cwd && options?.detached===true && proc.stdin){
    current.groups.push(proc.pid);
    const original=proc.stdin.write.bind(proc.stdin);
    proc.stdin.write=(chunk,...rest)=>{
      try {
        const msg=JSON.parse(String(chunk));
        if (msg.method) {
          const name=String(msg.method);
          if(name==="session/prompt"){report.nativePromptCalls++;throw Error("Unexpected native prompt in empty-session experiment");}
          current?.methods.add(name);
          if (current?.control.signal.aborted && name==="session/new") current.afterCancelSessionRequest=true;
        }
      } catch(e){if(!(e instanceof SyntaxError))throw e;}
      return original(chunk,...rest);
    };
  }
  return proc;
};
syncBuiltinESMExports();
const {createAdapters}=await import("../packages/daemon/src/providers/index.ts");
const {createTurnReview}=await import("../packages/daemon/src/tasks/review-diff.ts");
const adapters=createAdapters({dataDir:data}), review=createTurnReview(data);
const model="opencode/deepseek-v4.1-flash-free", perms="workspace_auto";
const workspaceDigest=()=>childProcess.execFileSync("python3",["-c",[
 "import hashlib,os,sys","h=hashlib.sha256()", "for base,dirs,files in os.walk(sys.argv[1]):",
 " dirs.sort()", " for f in sorted(files):","  p=os.path.join(base,f)",
 "  h.update(os.path.relpath(p,sys.argv[1]).encode());h.update(b'\\0');h.update(str(os.stat(p).st_mode).encode());h.update(b'\\0');h.update(open(p,'rb').read())",
 "print(h.hexdigest())"].join("\n"),cwd],{encoding:"utf8"}).trim();
let seed=117;
const random = max=>{seed=(seed*16807)%2147483647;return seed%max;};
const initial=workspaceDigest();
let launch;
async function trial(mode,target) {
  const idx=report.trials.length+report.cancellations.length;
  const input={taskId:"experiment",dispatchId:"d"+idx,cwd,readOnly:false,protectedPaths:[]};
  const control=new AbortController(), handles=[], groups=[],methods=new Set(), phases=[];
  const row={mode,target,groups,phases,initializationMs:0,captureMs:0,elapsedMs:0,prematureGatePasses:0,duplicateGatePasses:0};
  current={groups,methods,control}; let timer, cancelProbe, baseline=false,ready=false,gateUsed=false,cut=false;
  const remaining=()=>groups.filter(pid=>{try{process.kill(-pid,0);return true;}catch(e){if(e.code!=="ESRCH")throw e;return false;}});
  const start=performance.now();
  const attempt=()=>{
    if(control.signal.aborted||!baseline||!ready||gateUsed)return false;
    gateUsed=true;return true; // Experiment stops at dispatch eligibility; never sends a vendor prompt.
  };
  const stop=()=>{
    if(cut)return;
    cut=true;row.cancelMs=Math.round(performance.now()-start);control.abort();
    cancelProbe=pause(2000).then(()=>{row.liveGroupsTwoSecondsAfterCancel=remaining();});
  };
  function stage(s){
    phases.push(s);
    if(target===s && !cut && timer===undefined)timer=setTimeout(stop,random(65));
    if(!baseline && attempt()) row.prematureGatePasses++;
  }
  async function init(){
    const a=performance.now();
    try {
      const handle=await adapters.open({...launch,frozenLaunch:launch,cwd,taskId:"experiment",segmentId:randomUUID(),storageScopeId:"benchmark"},
        {signal:control.signal,onStartupStage:stage});
      handles.push(handle);ready=true;
    } finally {row.initializationMs=Math.round(performance.now()-a);}
  }
  async function capture(){
    const a=performance.now();
    const result=await review.capture("before",input);
    baseline=true;row.captureMs=Math.round(performance.now()-a);
    row.observed=Object.keys(result.observation.files).length;
    if(!ready && attempt())row.prematureGatePasses++;
  }
  if(target==="early")timer=setTimeout(stop,random(40));
  try {
    if(mode==="serial"){await init();await capture();}
    else {
      const [opened,captured]=await Promise.allSettled([init(),capture()]);
      if(captured.status==="rejected")throw captured.reason;
      if(opened.status==="rejected" && !control.signal.aborted)throw opened.reason;
    }
    if(target){if(!cut){row.cancelAtBarrier=true;stop();}row.postCancelGatePass=attempt();}
    else {assert(attempt());if(attempt())row.duplicateGatePasses++;}
    row.elapsedMs=Math.round(performance.now()-start);
  } finally {
    clearTimeout(timer);
    await Promise.allSettled(handles.map(h=>h.close()));
    if(cancelProbe)await cancelProbe;
    row.afterCancelSessionRequest=!!current.afterCancelSessionRequest;
    for(let n=0;n<40 && remaining().length;n++) await pause(50);
    row.remainingProcessGroups=remaining(); row.nativeRequests=[...methods]; current=undefined;
    await review.discard(input);
  }
  return row;
}
try {
  const models=(await adapters.call("provider.listModels",{providerId:"opencode",cwd,forceRefresh:true})).models;
  assert(models.some(m=>m.id===model && m.verifiedFree===true));
  launch=await adapters.resolveLaunch({providerId:"opencode",modelId:model,cwd,permissionMode:perms,protectedPaths:[]});
  report.native={model,verifiedFree:true,version:launch.version};
  for(const mode of ["serial","overlap","overlap","serial","serial","overlap"]){
    const r=await trial(mode);report.trials.push(r);
    const digest=workspaceDigest();r.changedBytes=digest!==initial;
    report.writes=[...events];await save();
    if(r.changedBytes || events.length || r.remainingProcessGroups.length)break;
  }
  const gateFailure=r=>r.changedBytes || r.prematureGatePasses || r.duplicateGatePasses || r.postCancelGatePass ||
    r.remainingProcessGroups.length || r.afterCancelSessionRequest || r.liveGroupsTwoSecondsAfterCancel?.length;
  if(!report.trials.some(gateFailure) && !events.length){
    for(let i=0;i<50;i++){
      const target=["early","initialize","session","model","barrier"][i%5];
      const r=await trial("overlap",target);report.cancellations.push(r);report.writes=[...events];await save();
      if(gateFailure(r)||events.length)break;
    }
  }
  report.finalDigestMatches=workspaceDigest()===initial;
  const median=a=>[...a].sort((a,b)=>a-b)[Math.floor(a.length/2)];
  report.medians=Object.fromEntries(["serial","overlap"].map(mode=>[mode,median(report.trials.filter(r=>r.mode===mode).map(r=>r.elapsedMs))??null]));
  report.passed=report.trials.length===6 && report.cancellations.length===50 && report.finalDigestMatches && !events.length &&
    !report.nativePromptCalls && ![...report.trials,...report.cancellations].some(gateFailure);
  report.decision="Keep the shipped serial order. This experiment covers the current free OpenCode configuration only; other providers, versions and initialization extensions have not been shown to preserve workspace bytes.";
} catch(e){report.error=String(e.stack||e);}
finally{observer.close();childProcess.spawn=rawSpawn;syncBuiltinESMExports();report.finishedAt=new Date().toISOString();await save();}
console.log(JSON.stringify({passed:report.passed,error:report.error,medians:report.medians,cancels:report.cancellations.length,writes:report.writes}));
process.exitCode=report.error?1:0;
