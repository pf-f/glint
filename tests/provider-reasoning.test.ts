import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { session } from "../packages/daemon/src/providers/session.ts";

test("ACP reports thought levels for the selected model only and confirms them again after pinning the model", {skip: process.platform === "win32"}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),"glint-acp-levels-")));
  t.after(() => rm(root,{recursive:true,force:true}));
  const cwd=join(root,"project"), cli=join(root,"opencode"), log=join(root,"calls"), mode=join(root,"ack-mode");
  await mkdir(cwd);
  await writeFile(mode,"stale-once");
  const plain="opencode/plain-free", thinking="opencode/thinking-free";
  await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs');
const plain='${plain}', thinking='${thinking}';
let model=plain,effort='default';
let ackCount=0;
function config() {
  const models={id:'model',category:'model',currentValue:model,options:[{value:plain},{value:thinking}]};
  const levels={id:'variant',category:'thought_level',currentValue:effort,options:[{value:'lite'},{value:'deep'},{value:'default'}]};
  return {configOptions:model===thinking?[models,levels]:[models]};
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({method,params})+'\\n');
  let result={};
  if(method==='initialize')result={protocolVersion:1,agentInfo:{name:'OpenCode'}};
  if(method==='session/new')result={sessionId:'demo',...config()};
  if(method==='session/set_config_option'){
    if(params.configId==='model'){model=params.value;effort='default';}
    if(params.configId==='variant'){
      const mode=fs.readFileSync(${JSON.stringify(mode)},'utf8');
      if(mode!=='stale-forever' && (mode!=='stale-once' || ackCount++>0))effort=params.value;
    }
    result=config();
  }
  if(method==='session/prompt')result={stopReason:'end_turn'};
  console.log(JSON.stringify({id,jsonrpc:'2.0',result}));
});
`,{mode:0o700});
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch=async ()=>Response.json({data:["plain-free","thinking-free"].map(id=>({
    id,cost:{text:{input:{price:0},output:{price:0}}},
  }))});
  const params={providerId:"opencode",cwd,binaryPath:cli};
  const catalog=await session(root,params,{},true);
  try {
    assert.deepEqual(catalog.offeredModels.find(m=>m.id===plain)?.reasoningEfforts,[]);
    assert.deepEqual(catalog.offeredModels.find(m=>m.id===thinking)?.reasoningEfforts,["lite","deep"]);
    assert(Number.isFinite(Date.parse(catalog.offeredModels[0].priceCheckedAt)));
  } finally { await catalog.close(); }
  await assert.rejects(session(root,{...params,modelId:plain,reasoningEffort:"deep"}), {code:"ERR_REASONING_UNAVAILABLE"});
  const events:any[]=[];
  const live=await session(root,{...params,modelId:thinking,reasoningEffort:"deep"},{onEvent:e=>events.push(e)});
  try { await live.send("OK"); } finally { await live.close(); }
  const calls=(await readFile(log,"utf8")).trim().split("\n").map(row=>JSON.parse(row));
  assert.equal(calls.filter(c=>c.method==="session/prompt").length,1);
  const last=calls.findLastIndex(c=>c.method==="session/prompt");
  assert.deepEqual(calls[last-1].params,{sessionId:"demo",configId:"variant",value:"deep"});
  assert.equal(events.find(e=>e.type==="provider.session").confirmedReasoningEffort,"deep");
  assert.equal(events.find(e=>e.type==="provider.request_queued").method,"session/prompt");
  await writeFile(mode,"stale-forever");
  await assert.rejects(session(root,{...params,modelId:thinking,reasoningEffort:"deep"}),{code:"ERR_REASONING_UNAVAILABLE"});
  const after=(await readFile(log,"utf8")).trim().split("\n").map(row=>JSON.parse(row)).slice(calls.length);
  assert.equal(after.filter(c=>c.method==="session/set_config_option" && c.params.configId==="variant").length,2);
  assert.equal(after.filter(c=>c.method==="session/prompt").length,0);
});
