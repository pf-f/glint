import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { parseResearch, numericColumns, researchTitle, resultTsv } from "../packages/core/src/research.ts";

const data = {title:"Strength", source:"Synthetic readings", method:"Group mean", chart:"bar",
  columns:["Group", "Mean (MPa)", "N"], rows:[["A",0,3],["B",null,0],["C",-1.25,2]]};
const fence = (obj:unknown) => "Before\n\n```glint-result\n"+JSON.stringify(obj)+"\n```\nAfter";
test("research result retains zero, negative and missing readings, title, units and commentary", () => {
  const item = parseResearch(fence(data));
  assert.ok(item);
  assert.deepEqual(item.data,data);
  assert.equal(item.before,"Before");
  assert.equal(item.after,"After");
  assert.deepEqual(numericColumns(item.data),[1,2]);
  assert.match(resultTsv(item.data), /Mean \(MPa\)\tN\nA\t0\t3\nB\t\t0\nC\t-1.25\t2/);
  assert.match(resultTsv({...item.data, rows:[["=1+1",2,1]]}), /'=1\+1/);
});
test("reject malformed, truncated, ambiguous and oversized results instead of guessing", () => {
  for (const bad of [null,{}, {...data,rows:[["a",1]]}, {...data,rows:[["a",false,3]]},
    {...data,rows:Array(201).fill(["A",1,2])}, {...data,columns:["a","a","a"]},
    {...data,source:""}, {...data,method:" "}, {...data,chart:"<script>"}])
    assert.equal(parseResearch(fence(bad)),null);
  const msg=fence(data);
  for (const bad of [msg.split("\n```\n")[0],msg+"\n"+msg,msg.replace("-1.25","1e400"),"no block"]) {
    assert.equal(parseResearch(bad),null);
  }
});
test("research requests are opt-in, pin the original result in this task, and survive history reload",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"glint-research-")), cwd=join(dir,"work");
  mkdirSync(cwd);
  const calls:string[]=[];
  const service=createTaskService({dataDir:join(dir,"home"),adapter:{async open(){return {
    vendorSessionId:"research-fixture", loadSession:true,
    async send(prompt){calls.push(prompt);return {text:fence(data),status:"completed",vendorSessionId:"research-fixture"};},
    async close(){},async interrupt(){}};
  }}});
  try {
    const {task}=await service.call("task.create",{cwd,providerId:"codex",initialPrompt:"Show result",research:{}});
    await service.waitForIdle();
    const {events}=await service.call("task.open",{taskId:task.id});
    const first=events.find((e:any)=>e.type==="agent.message");
    assert.equal(events.find((e:any)=>e.type==="user.message").payload.text,"Show result");
    assert.match(calls[0],/glint-result/);
    assert.deepEqual(first.payload.research,{version:1});
    const request={taskId:task.id,prompt:"Order by mean",research:{sourceSeq:first.seq},requestId:"order"};
    await service.call("task.sendPrompt",request);
    await service.waitForIdle();
    await service.call("task.sendPrompt",request);
    assert.equal(calls.length,2);
    assert.match(calls[1],/Synthetic readings/);
    assert.match(calls[1],/Order by mean/);
    const reopened=await service.call("task.open",{taskId:task.id});
    const all=reopened.events.filter((e:any)=>e.type==="agent.message");
    assert.equal(all.length,2);
    assert.equal(all[1].payload.research.sourceSeq,first.seq);
    assert.equal(all[0].payload.text,first.payload.text);
    for (const sourceSeq of [0,-1,1,1.2,999,"1"]) await assert.rejects(service.call("task.sendPrompt",
      {taskId:task.id,prompt:"bad",research:{sourceSeq}}), /结果/);
    await assert.rejects(service.call("task.create",{cwd,providerId:"codex",initialPrompt:"foreign",research:{sourceSeq:first.seq}}), /结果/);
    await service.call("task.sendPrompt",{taskId:task.id,prompt:"plain"});
    await service.waitForIdle();
    assert.equal(calls[2],"plain");
    const plain=await service.call("task.open",{taskId:task.id});
    const last=plain.events.filter((e:any)=>e.type==="agent.message").at(-1);
    assert.equal(last.payload.research,undefined);
    await assert.rejects(service.call("task.sendPrompt",{taskId:task.id,prompt:"bad",research:{sourceSeq:last.seq}}), /结果/);
    assert.equal(calls.length,3);
  } finally { service.close();rmSync(dir,{recursive:true,force:true}); }
});

test("chart titles keep the measured quantity and ordering when switching views",()=>{
  assert.equal(researchTitle("各组平均温度柱状图"),"各组平均温度");
  assert.equal(researchTitle("各组平均温度折线图（降序）"),"各组平均温度（降序）");
  assert.equal(researchTitle("Bar chart of temperature (°C)"),"temperature (°C)");
  assert.equal(researchTitle("Temperature – line chart (descending)"),"Temperature (descending)");
  assert.equal(researchTitle("Line chart"),"Line chart");
  assert.equal(researchTitle("柱状图与表格的可读性比较"),"柱状图与表格的可读性比较");
});
