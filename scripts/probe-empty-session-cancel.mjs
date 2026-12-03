// Observe the installed OpenCode process during cancellation, independently of snapshot completion.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as pause } from "node:timers/promises";
const [out]=process.argv.slice(2);
const root=await realpath(await mkdtemp(join(tmpdir(),"glint-startup-cancel-")));
const cwd=join(root,"project");await mkdir(cwd);await writeFile(join(cwd,"sample.txt"),"unchanged\n");
const controller=new AbortController(), original=cp.spawn, start=performance.now(), ms=()=>Math.round(performance.now()-start);
const attempts=[],groups=[],samples=[];
const alive=()=>groups.filter(p=>{try{process.kill(-p,0);return true;}catch(e){if(e.code!=="ESRCH")throw e;return false;}});
let cancelledAt, sampling;
cp.spawn=function(binary,args,opts){
 const p=original.call(this,binary,args,opts);
 if(opts?.cwd===cwd && opts?.detached && p.stdin){
  groups.push(p.pid);const write=p.stdin.write.bind(p.stdin);
  p.stdin.write=(v,...rest)=>{
   const m=JSON.parse(String(v));if(m.method)attempts.push({method:m.method,t:ms(),afterCancel:controller.signal.aborted});
   assert.notEqual(m.method,"session/prompt");return write(v,...rest);
  };
 }
 return p;
};
syncBuiltinESMExports();
const {createAdapters}=await import("../packages/daemon/src/providers/index.ts");
const provider=createAdapters({dataDir:join(root,"host")}),modelId="opencode/deepseek-v4.1-flash-free";
const result={startedAt:new Date().toISOString(),modelId,verifiedFree:false,groups,attempts,samples};
try{
 const catalog=await provider.call("provider.listModels",{providerId:"opencode",cwd,forceRefresh:true});
 assert(catalog.models.some(m=>m.id===modelId && m.verifiedFree===true));result.verifiedFree=true;
 const config=await provider.resolveLaunch({providerId:"opencode",modelId,cwd,permissionMode:"workspace_auto",protectedPaths:[]});
 let handle;
 try {
  handle=await provider.open({...config,cwd,frozenLaunch:config,storageScopeId:"stop-check",taskId:"fixture",segmentId:"probe"},{
   signal:controller.signal,onStartupStage:stage=>{
    if(stage!=="initialize" || controller.signal.aborted)return;
    cancelledAt=ms();controller.abort();
    sampling=(async()=>{
      for(const deadline of [100,500,1000,2000,5000]){
        await pause(Math.max(1,cancelledAt+deadline-ms()));
        samples.push({sinceCancelMs:ms()-cancelledAt,liveGroups:alive()});
      }
    })();
   }});
  result.nativeSessionCreatedAfterStop=!!handle.vendorSessionId;
 } catch(e){result.openError=e.code??e.message;}
 result.openSettledMs=ms()-cancelledAt;
 if(handle)await handle.close();
 await sampling;
 for(let i=0;i<40 && alive().length;i++)await pause(50);
 result.liveGroupsAfterExplicitClose=alive();
 result.noPrompt=attempts.every(a=>a.method!=="session/prompt");
 result.passedGracefulStartupCancel=!result.nativeSessionCreatedAfterStop && samples.every(s=>s.sinceCancelMs<2000||!s.liveGroups.length);
}finally{
 cp.spawn=original;syncBuiltinESMExports();
 result.finishedAt=new Date().toISOString();
 await writeFile(out,JSON.stringify(result,null,2)+"\n");
}
console.log(JSON.stringify(result));
