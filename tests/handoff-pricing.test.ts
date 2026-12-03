import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { officialFreeModels } from "../packages/daemon/src/providers/free.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { stdioRpc } from "../packages/daemon/src/providers/rpc.ts";

type PricePhase = "warm" | "open" | "prompt";
type PriceObservation = { start: number; end?: number; phase: PricePhase };

test("overlapping official catalogue reads share a request; its settled result cannot authorize the next check", async () => {
  let count = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read: typeof fetch = async () => {
    const first = ++count === 1;
    if (first) await gate;
    return Response.json({ data: [{ id: "qa-free", cost: {
      text: { input: { price: first ? 0 : 1 }, output: { price: 0 } },
    } }] });
  };
  const warm = officialFreeModels(read);
  const opening = officialFreeModels(read);
  assert.equal(count, 1);
  release();
  const [a, b] = await Promise.all([warm, opening]);
  assert.ok(a.has("opencode/qa-free") && b.has("opencode/qa-free"));
  assert.equal((await officialFreeModels(read)).has("opencode/qa-free"), false);
  assert.equal(count, 2);
});

test("committed handoff overlaps a live public price read with retirement; a settled price cannot start ACP or authorize the later prompt", {skip: process.platform === "win32"}, async () => {
  const savedFetch = globalThis.fetch;
  const results: Record<string, any> = {};
  try {
    for (const mode of ["serial","concurrent","settledBeforeOpen","expired","revokedAtSend"] as const) {
      const dir = await mkdtemp(join(tmpdir(),"glint-handoff-price-"));
      const cwd = join(dir,"work"), log = join(dir,"native.jsonl"), cli = join(dir,"fixture");
      await mkdir(cwd); await writeFile(log,"");
      await writeFile(cli, `#!${process.execPath}
const fs=require('node:fs');
if(process.argv.includes('--version')){console.log('1.2.3');process.exit(0);}
if(process.argv[2]==='debug' && process.argv[3]==='paths'){console.log(require('node:path').join(process.cwd(),'fixture.db'));process.exit(0);}
if(process.argv[2]==='models'){console.log('opencode/qa-free');process.exit(0);}
if(process.argv[2]==='debug' && process.argv[3]==='config'){
 const model={providerID:'opencode',model:'qa-free'},agents=Object.fromEntries(['title','summary','compaction'].map(k=>[k,{model}]));
 console.log(JSON.stringify([{type:'document',info:{model,agents}}]));process.exit(0);
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
const m=JSON.parse(line);if(!m.method||m.id===undefined)return;
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({method:m.method,at:Date.now(),id:m.params?.sessionId})+'\\n');
const models={currentModelId:'opencode/qa-free',availableModels:[{modelId:'opencode/qa-free'}]};
const result=m.method==='initialize'?{protocolVersion:1,agentInfo:{name:'OpenCode'}}:
m.method==='session/new'?{sessionId:'exact-test-session',models}:
m.method==='session/set_model'?{modelId:'opencode/qa-free'}:{stopReason:'end_turn'};
console.log(JSON.stringify({id:m.id,result}));
});`,{mode:0o700});
      const adapters=createAdapters({dataDir:join(dir,"vendor")});
      let phase: PricePhase = "open";
      const requests: PriceObservation[]=[];
      let measured=false, retiredAt=0, retireAt=0, sourceSends=0;
      let warmRead: Promise<Set<string>> | undefined;
      let finishRetirement: (() => void) | undefined;
      const expireBeforeOpen = mode === "settledBeforeOpen" || mode === "expired";
      globalThis.fetch=async (input) => {
        assert.equal(String(input),"https://opencode.ai/zen/v1/models");
        const row: PriceObservation={start:Date.now(),phase};
        const call=measured?requests.push(row):0;
        if (call === 1 && !expireBeforeOpen && mode !== "serial") {
          const retired = new Promise<void>((resolve, reject) => {
            const watchdog = setTimeout(() => reject(new Error("The previous adapter never retired")), 30_000);
            finishRetirement = () => { clearTimeout(watchdog); resolve(); };
          });
          // The two simulated costs are for measurement. No assertion relies
          // on which completes first after the source retires.
          await Promise.all([sleep(600), retired]);
        } else if (call === 1 && mode === "serial") {
          await sleep(600);
        }
        row.end=Date.now();
        const revoked=call>0 && (mode==="expired" && row.phase==="open" || mode==="revokedAtSend" && row.phase==="prompt");
        return Response.json({data:[{id:"qa-free",cost:{text:{input:{price:revoked?1:0},output:{price:0}}}}]});
      };
      const host=createTaskService({dataDir:join(dir,"db"),adapter:{
        resolveLaunch: async p=> p.providerId==="opencode" ? adapters.resolveLaunch(p) as any : {
          providerId:"codex",modelId:"source",profileId:"general",permissionMode:"workspace_auto",billingRoute:"native_chatgpt"},
        beginHandoffPriceCheck: mode==="serial"?undefined:p=>{
          phase="warm";
          adapters.beginHandoffPriceCheck(p);
          assert.equal(requests.length,1,"the production hook must initiate the read");
          if (expireBeforeOpen) warmRead=officialFreeModels();
        },
        async open(p,h){
          if(p.providerId==="opencode") {
            phase="open";
            const handle=await adapters.open(p,h as any);
            return {...handle,send: (...args: Parameters<typeof handle.send>) => {
              phase="prompt";
              return handle.send(...args);
            }} as any;
          }
          return {vendorSessionId:"qa-source",async send(){sourceSends++;return {status:"completed",text:"source reply",vendorSessionId:"qa-source"};},
            async interrupt(){},async close(){if(measured){
              retireAt=Date.now();
              if (expireBeforeOpen) await warmRead;
              await sleep(360);
              retiredAt=Date.now();
              finishRetirement?.();
            }}};
        },
      }});
      const db=new DatabaseSync(join(dir,"db","host.sqlite"),{readOnly:true});
      try {
        await adapters.call("provider.setBinaryPath",{providerId:"opencode",customPath:cli});
        await adapters.call("provider.listModels",{providerId:"opencode"});
        await writeFile(log,"");
        const c=await host.call("task.create",{cwd,providerId:"codex",modelId:"source",initialPrompt:"source"});
        const taskId=c.task.id;
        await host.waitForIdle();
        const p=await host.call("handoff.preparePreview",{taskId,toProviderId:"opencode",toModelId:"opencode/qa-free",userExtraNote:"approved frozen instruction"});
        assert.equal(await readFile(log,"utf8"),"");
        const params={handoffId:p.handoffDraft.id,digest:p.digest,requestId:crypto.randomUUID()};
        measured=true;
        const at=Date.now();
        const h=await host.call("handoff.confirm",params);
        const replay=await host.call("handoff.confirm",params);
        assert.equal(replay.newSegment.id,h.newSegment.id);
        await host.waitForIdle();
        const native=(await readFile(log,"utf8")).trim().split("\n").filter(Boolean).map(s=>JSON.parse(s));
        const intents=db.prepare("select * from deliveries where segmentId=?").all(h.newSegment.id);
        const events=db.prepare("select type,ts,payload from events where segmentId=?").all(h.newSegment.id);
        assert.equal(intents.length,1);
        assert.equal(JSON.parse(events.find(e=>e.type==="user.message")!.payload as string).text,p.handoffDraft.compiledPrompt);
        assert.equal(sourceSends,1);
        assert.ok(retiredAt>retireAt);
        if(mode==="serial") assert.ok(requests[0].start>=retiredAt);
        else assert.ok(requests[0].start<=retireAt);
        assert.ok(native.every(r=>r.at>=retiredAt),"source must retire before the first destination RPC");
        const prompts=native.filter(r=>r.method==="session/prompt");
        const started=native.filter(r=>r.method==="session/new");
        assert.equal(started.length,mode==="expired"?0:1);
        const phases=requests.map(row=>row.phase);
        if (mode==="serial") assert.deepEqual(phases,["open","prompt"]);
        else if (mode==="expired") assert.deepEqual(phases,["warm","open"]);
        else if (mode==="settledBeforeOpen") assert.deepEqual(phases,["warm","open","prompt"]);
        else {
          // Under load the warm read can finish while adapter.open checks
          // config and files. A separate live open check is then mandatory.
          assert.deepEqual(phases,phases.includes("open") ? ["warm","open","prompt"] : ["warm","prompt"]);
          assert.ok(requests[0].end!>=retiredAt);
        }
        if (phases[0]==="warm" && phases[1]==="open") assert.ok(requests[0].end!<=requests[1].start);
        if (native.length) {
          const opening=requests.find(r=>r.phase==="open") ?? requests[0];
          assert.ok(opening.end!<=native[0].at,"native process must wait for verified opening price");
          const promptRead=requests.find(r=>r.phase==="prompt");
          assert.ok(promptRead && promptRead.start>=native[0].at);
          if (prompts.length) assert.ok(promptRead.end!<=prompts[0].at);
        }
        if(mode==="serial"||mode==="concurrent"||mode==="settledBeforeOpen"){
          assert.equal(intents[0].vendorSessionId,"exact-test-session");
          assert.equal(intents[0].state,"delivered");
          assert.equal(prompts.length,1);assert.equal(prompts[0].id,"exact-test-session");
          const dispatch=events.filter(e=>e.type==="delivery.dispatching");
          assert.equal(dispatch.length,1);
          results[mode]={confirmToDispatchMs:Date.parse(dispatch[0].ts as string)-at,sourceCloseMs:retiredAt-retireAt,
            priceReadMs:requests[0].end!-requests[0].start,overlapMs:Math.max(0,Math.min(retiredAt,requests[0].end!)-Math.max(retireAt,requests[0].start))};
        }else{
          assert.equal(prompts.length,0);
          if(mode==="expired") assert.equal(native.length,0);
        }
      } finally {finishRetirement?.();await host.shutdown();db.close();await rm(dir,{recursive:true,force:true});}
    }
    assert.equal(results.concurrent.overlapMs,results.concurrent.sourceCloseMs);
    assert.equal(results.serial.overlapMs,0);
    console.log("Controlled handoff timings",JSON.stringify(results));
  } finally {globalThis.fetch=savedFetch;}
});

test("a terminated POSIX leader cannot strand a child which ignores TERM", {skip: process.platform==="win32"}, async ()=>{
  const dir=await mkdtemp(join(tmpdir(),"glint-close-process-group-"));
  const childCode="process.on('SIGTERM',()=>{});require('node:fs').writeFileSync('ready',String(process.pid));setInterval(()=>{},999);";
  const parentCode=`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore'}).unref();process.stdin.resume();process.stdin.on('end',()=>process.exit(0));`;
  const rpc=stdioRpc(process.execPath,["-e",parentCode],dir,process.env,async()=>({}),()=>{});
  let pid=0;
  try{
    for(let i=0;i<100&&!pid;i++){pid=Number(await readFile(join(dir,"ready"),"utf8").catch(()=>""));if(!pid) await sleep(30);}
    assert.ok(pid);
    await rpc.close();
    for(let i=0;i<100;i++){try{process.kill(pid,0);}catch(e:any){assert.equal(e.code,"ESRCH");return;}await sleep(20);}
    assert.fail("QA descendant still alive");
  }finally{await rpc.close();if(pid){try{process.kill(pid,"SIGKILL");}catch{}}await rm(dir,{recursive:true,force:true});}
});
