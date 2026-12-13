import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { digest } from "../packages/core/src/handoff.ts";
import { parseResearch, type ResearchResult } from "../packages/core/src/research.ts";
import { createAttachmentUploads } from "../packages/daemon/src/attachment-upload.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { compareResearch } from "../packages/daemon/src/tasks/research-check.ts";

const data: ResearchResult = {title:"Temperatures", method:"Mean", source:"original.csv", chart:"bar",
  columns:["Label","°C"], rows:[["Quartz",2],["Glass",0],["Nickel",-5],["Cu",null]]};
const output = "```glint-result\n" + JSON.stringify(data) + "\n```";
const csv = "group,temperature_C\nQuartz,4\nQuartz,0\nGlass,0\nNickel,-8\nNickel,\nNickel,-2\nCu,\n";
const check = { group:0, value:1, observed:1, operation:"mean" } as const;

test("decimal aggregation preserves cancellation, medians, zero, missing groups and integer precision", () => {
  const single = (xs: string[], expected: number) => compareResearch({...data,rows:[["A",expected]]},
    xs.map(x=>["A",x]),check)[0];
  assert.equal(single(["0.1",".2","-3e-1"],0).computed,0);
  assert.equal(single(["1000000000000000.05","-1000000000000000"],0).computed,0.025);
  assert.equal(single(["10000000000"],10000000001).status,"different");
  assert.equal(single(["1","1","0"],0.66666666667).status,"close");
  assert.equal(single(["1e-100"],0).status,"different");
  assert.equal(parseResearch(output.replace("-5","1e-999")),null);
  const table = [["Quartz","-8"],["Quartz","3"],["Quartz","5"],["Quartz","  "],["Quartz","-2"],
    ["Nickel","-5"],["Other","1"],["Cu",""]];
  for (const [operation,expected] of [["min",-8],["max",5],["mean",-0.5],["median",0.5],["sum",-2],["count",4]] as const) {
    const rows = compareResearch(data,table,{...check,operation});
    assert.equal(rows[0].computed,expected);
    assert.equal(rows[0].valid,4);
    assert.equal(rows[0].missing,1);
    assert.equal(rows[1].status,"extra");
    assert.equal(rows[3].computed,operation==="count" ? 0 : null);
    assert.equal(rows[4].status,"absent");
  }
  assert.deepEqual(compareResearch({...data,rows:[["01",2],["1",1]]},[["1","1"],["01","2"]],check)
    .map(x=>x.status),["match","match"]);
});

test("malformed data, ambiguous groups, and invalid selections never get a green result", () => {
  for (const raw of ["NA","-","=2+2","1,234","1e1000","1e-999","0x10","NaN","∞","12 °C","2%"])
    assert.throws(()=>compareResearch(data,[["Quartz",raw]],check),{code:"ERR_RESEARCH_VALUE"});
  for (const override of [{group:1},{observed:0},{value:2},{value:-1},{operation:"custom"}])
    assert.throws(()=>compareResearch(data,[["Quartz","1"]],{...check,...override} as any));
  assert.throws(()=>compareResearch(data,[[" ","1"]],check),{code:"ERR_RESEARCH_GROUP"});
  assert.throws(()=>compareResearch({...data,rows:[["A",1],["A",2]]},[["A","1"]],check),{code:"ERR_RESEARCH_GROUP"});
  assert.throws(()=>compareResearch(data,Array.from({length:201},(_,i)=>[String(i),"0"]),check),{code:"ERR_RESEARCH_SIZE"});
});

function fixture(t:TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),"glint-check-"))), cwd = join(dir,"work");
  mkdirSync(cwd);
  const uploads = createAttachmentUploads(dir);
  let count = 0;
  const service = createTaskService({ dataDir:join(dir,"state"), attachmentDataDir:dir, resolveAttachments:uploads.read,
    adapter:{async open(p) {
      const vendorSessionId = p.vendorSessionId || crypto.randomUUID();
      return { vendorSessionId, loadSession:true, async send() {
        count++;
        return {text:output,status:"completed",vendorSessionId};
      }, async close(){}, async interrupt(){} };
    }} });
  t.after(()=>{ service.close(); uploads.close(); rmSync(dir,{recursive:true,force:true}); });
  async function turn(initialPrompt:string, attachments:string[]=[], previous?: {taskId:string;seq:number}) {
    const taskId = previous?.taskId ?? (await service.call("task.create",{
      initialPrompt,cwd,providerId:"codex",research:{},attachments,
    })).task.id;
    if (previous) await service.call("task.sendPrompt", {taskId,prompt:initialPrompt,research:{sourceSeq:previous.seq},attachments});
    await service.waitForIdle();
    const {events} = await service.call("task.open",{taskId});
    return {taskId,seq:events.findLast((e:any)=>e.type==="agent.message").seq};
  }
  return {cwd,turn,dir,uploads, sends:()=>count, call:(args:object)=>service.call("task.researchCheck",args)};
}

test("check uses the frozen CSV, follows an explicit revision and never sends, reopens a path or crosses tasks",async t=>{
  const {cwd,turn,call,sends}=fixture(t);
  const path=join(cwd,"original.csv");
  writeFileSync(path,csv);
  const first=await turn("Compare",["original.csv"]);
  writeFileSync(path,"group,temperature_C\nQuartz,999\n");
  const {sources}=await call(first);
  const sha256=digest(csv);
  assert.deepEqual(sources,[{seq:first.seq,name:"original.csv",inline:false,sha256}]);
  const current=await turn("Sort",[],first);
  const args={...current,source:0,sha256,check};
  const result=await call(args);
  assert.deepEqual(result.sources,sources);
  assert.deepEqual(result.comparison.map((r:any)=>r.status),Array(4).fill("match"));
  assert.deepEqual(result.comparison[2],{group:"Nickel",valid:2,missing:1,reported:-5,computed:-5,status:"match"});
  assert.ok(!JSON.stringify(result).includes(cwd));
  const other=await turn("Unrelated");
  assert.deepEqual((await call(other)).sources,[]);
  for(const override of [{seq:0},{seq:first.seq-1},{source:1},{sha256:digest("other")},other])
    await assert.rejects(call({...args,...override}),{code:"ERR_RESEARCH_SOURCE"});
  assert.equal(sends(),3);
});

test("multiple message tables, UTF-8 BOM, mixed separators, malformed inputs and ambiguous headers",async t=>{
  const {turn,call}=fixture(t);
  const block=(kind:string,body:string)=>"```"+kind+"\n"+body+"\n```";
  const turn1=await turn(["Compute",block("tsv","\uFEFFgroup\tvalue\nQuartz\t2"),block("csv","a,a\nx,2"),
    block("csv","a,b\nz"),block("csv","a,b\n\"Quartz\",2")].join("\n"));
  const {sources}=await call(turn1);
  assert.equal(sources.length,4);
  const read=(source:number)=>call({...turn1,source,sha256:sources[source].sha256,check});
  assert.deepEqual((await read(0)).columns,["group","value"]);
  assert.equal((await read(3)).comparison[0].status,"match");
  for (const index of [1,2]) await assert.rejects(read(index),{code:"ERR_RESEARCH_TABLE"});
  const next=await turn(block("csv","a,b\nQuartz,3"),[],turn1);
  assert.deepEqual((await call(next)).sources.map((s:any)=>s.seq),[next.seq]);
});

test("host snapshot is checked on the open descriptor and refused if any byte has changed",async t=>{
  const {cwd,turn,call,dir}=fixture(t);
  const source="label,value,metadata\n"+("Quartz,2,"+"x".repeat(35)+"\n").repeat(8000);
  writeFileSync(join(cwd,"large.csv"),source);
  const first=await turn("Compute",["large.csv"]);
  const args={...first,source:0,sha256:digest(source),check};
  assert.equal((await call(args)).comparison[0].valid,8000);
  const root=join(dir,"uploads");
  const copies=readdirSync(root);
  assert.equal(copies.length,1);
  const target=join(root,copies[0],"content");
  writeFileSync(target,source.replace("Quartz,2","Quartz,3"));
  await assert.rejects(call(args),{code:"ERR_ATTACHMENT_CHANGED"});
});
