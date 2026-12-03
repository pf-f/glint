import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { session } from "../packages/daemon/src/providers/session.ts";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";

test("rescanning an executable records a fresh scan separately from the last Codex sign-in check", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "glint-provider-scan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "codex-fixture");
  await writeFile(cli, `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log("codex 1.2.3");
} else {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const result = method === "account/read" ? { account: { type: "chatgpt" } } :
      method === "model/list" ? { data: [{ model: "sample", isDefault: true }] } : {};
    console.log(JSON.stringify({ id, result }));
  });
}`, { mode: 0o700 });
  const dataDir = join(root, "state"), adapter = createAdapters({ dataDir });
  await adapter.call("provider.setBinaryPath", { providerId: "codex", customPath: cli });
  await adapter.call("provider.listModels", { providerId: "codex", forceRefresh: true });
  const list = async (forceRefresh = false) => {
    const result = await adapter.call("provider.list", { providerId: "codex", forceRefresh }) as { providers: any[] };
    return result.providers[0];
  };
  const before = await list();
  assert.equal(before.authState, "ready");
  const after = await list(true);
  assert.equal(after.version, "1.2.3");
  assert.equal(after.authCheckedAt, before.authCheckedAt);
  assert.ok(Date.parse(after.binaryCheckedAt) > Date.parse(before.binaryCheckedAt));
  assert.ok(Date.parse(after.binaryCheckedAt) > Date.parse(after.authCheckedAt));
  assert.equal(after.checkedAt, after.binaryCheckedAt);
  const reopened = createAdapters({ dataDir });
  const cached = await reopened.call("provider.list", { providerId: "codex", cachedOnly: true }) as { providers: any[] };
  assert.equal(cached.providers[0].authCheckedAt, after.authCheckedAt);
  assert.equal(cached.providers[0].authState, "ready");
  const rescan = await reopened.call("provider.list", { providerId: "codex", forceRefresh: true }) as { providers: any[] };
  assert.equal(rescan.providers[0].authCheckedAt, after.authCheckedAt);
  assert.equal(rescan.providers[0].authState, "ready");
});

test("trusted Codex capability checks keep native sandbox and approval settings and leave no persistent thread", {skip:process.platform==="win32"}, async t => {
  const root=await mkdtemp(join(tmpdir(),"glint-codex-trust-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,"source"), member=join(root,"member"), cli=join(root,"cli"), log=join(root,"calls");
  await Promise.all([mkdir(source),mkdir(member)]);
  await writeFile(cli,`#!${process.execPath}
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id,method,params}=JSON.parse(line);
  require("node:fs").appendFileSync(${JSON.stringify(log)},line+"\\n");
  if(id===undefined)return;
  const result=method==="account/read"?{account:{type:"chatgpt"}}:
    method==="model/list"?{data:[{model:"sample"}]}:
    method==="thread/start"?{thread:{id:"empty"},model:"sample"}:{};
  console.log(JSON.stringify({id,result}));
});`,{mode:0o700});
  for (const [permissionMode,sandbox] of [["read_only","read-only"],["workspace_auto","workspace-write"]]) {
    await writeFile(log,"");
    const handle=await session(join(root,"runtime"),{providerId:"codex",modelId:"sample",cwd:member,
      binaryPath:cli,permissionMode,collaborationProtection:"trusted",parallelSourceRoot:source,capabilityProbe:true});
    await handle.close();
    const calls=(await readFile(log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
    const params=calls.find(call=>call.method==="thread/start")?.params;
    assert.equal(params.ephemeral,true);
    assert.equal(params.sandbox,sandbox);
    assert.equal(params.approvalPolicy,"untrusted");
    assert.ok(!calls.some(call=>call.method==="turn/start"));
  }
});

test("Codex restarts only a pre-thread routing discovery failure and bounds repeated errors", { skip: process.platform === "win32" }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "glint-account-routing-"));
  const cli = join(cwd, "codex-fixture"), log = join(cwd, "methods.log"), config = join(cwd, "mode");
  try {
    await writeFile(cli, `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.readFileSync('mode','utf8');
const attempt = fs.readFileSync('methods.log','utf8').split('spawn\\n').length;
fs.appendFileSync('methods.log','spawn\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {method,id}=JSON.parse(line);
  fs.appendFileSync('methods.log',method+'\\n');
  if (id === undefined) return;
  const routing={code:-32603,message:'workspace routing discovery failed'};
  const error=method==='account/read' && (mode==='persistent' || (mode==='recovers' && attempt===1)) ? routing :
    method==='account/read' && mode==='auth-error' ? {code:-32603,message:'unauthorized'} :
    method==='thread/start' && mode==='thread-error' ? routing : undefined;
  const result=method==='account/read' ? {account:{type:mode==='wrong-account'?'apiKey':'chatgpt'}} :
    method==='model/list' ? {data:[{model:'sample',isDefault:true}]} : method==='thread/start' ? {thread:{id:'test-thread'},model:'sample'} : {};
  console.log(JSON.stringify(error ? {id,error} : {id,result}));
});`, { mode: 0o700 });
    for (const [mode, attempts, threads, code] of [
      ["recovers", 2, 1, null], ["persistent", 3, 0, "ERR_CODEX_ACCOUNT_ROUTING"],
      ["wrong-account", 1, 0, "ERR_PROVIDER_AUTH_REQUIRED"], ["auth-error", 1, 0, "ERR_PROVIDER_AUTH_REQUIRED"],
      ["thread-error", 1, 1, "ERR_PROVIDER_REJECTED"],
    ] as const) {
      await writeFile(config, mode); await writeFile(log, "");
      const opened=session(cwd,{cwd,binaryPath:cli,providerId:"codex",modelId:"sample",permissionMode:"workspace_auto"});
      if (code) await assert.rejects(opened, { code });
      else { const handle=await opened; try { assert.equal(handle.vendorSessionId, "test-thread"); } finally { await handle.close(); } }
      const calls=(await readFile(log,"utf8")).trim().split("\n");
      assert.equal(calls.filter(m=>m==="spawn").length,attempts,mode);
      assert.equal(calls.filter(m=>m==="thread/start").length,threads,mode);
      assert.equal(calls.includes("turn/start"),false,mode);
    }
  } finally { await rm(cwd,{recursive:true,force:true}); }
});

test("Codex reads account and catalogue concurrently but waits for both before exact resume", { skip: process.platform === "win32" }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), "glint-codex-metadata-"));
  const cli = join(cwd, "fixture");
  try {
    await writeFile(cli, `#!${process.execPath}
const fs=require("node:fs");
let accountReported=false, modelReported=false;
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id,method,params}=JSON.parse(line);
  if (id===undefined) return;
  const send=result=>console.log(JSON.stringify({id,result}));
  if (method==="account/read") return setTimeout(()=>{accountReported=true;send({account:{type:"chatgpt"}})},130);
  if (method==="model/list") {
    fs.writeFileSync("overlap",String(!accountReported));
    return setTimeout(()=>{modelReported=true;send({data:[{model:"only-model"}]})},170);
  }
  if (method==="thread/read") return send({thread:{id:params.threadId}});
  if (method==="thread/resume") {
    fs.writeFileSync("resumed",JSON.stringify({id:params.threadId,ready:accountReported&&modelReported}));
    return send({model:"only-model",modelProvider:"openai",thread:{id:params.threadId}});
  }
  if (method!=="initialize") process.exit(2);
  send({});
});`,{mode:0o700});
    const native=await session(cwd,{cwd,providerId:"codex",binaryPath:cli,modelId:"only-model",vendorSessionId:"selected-thread"});
    try {
      assert.equal(native.vendorSessionId,"selected-thread");
      assert.equal(await readFile(join(cwd,"overlap"),"utf8"),"true");
      assert.deepEqual(JSON.parse(await readFile(join(cwd,"resumed"),"utf8")),{id:"selected-thread",ready:true});
    } finally { await native.close(); }
  } finally { await rm(cwd,{recursive:true,force:true}); }
});
