// Run on the Mac with the user's normal Codex login: node --import tsx scripts/verify-native-return.ts [receipt.json]
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp,mkdir,realpath,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";

const root=await realpath(await mkdtemp(join(tmpdir(),"glint-native-return-")));
const cwd=join(root,"Glint 官方续接验收"), dataDir=join(root,"host");
await mkdir(cwd);
const first=randomBytes(4).toString("hex"), second=randomBytes(4).toString("hex");
const adapter=createAdapters({dataDir,groupMode:()=>"project"});
const svc=createTaskService({dataDir:join(dataDir,"state"),adapter,inspectNativeSession:adapter.inspectNativeSession,resolveLaunch:adapter.resolveLaunch as any});
const receipt: Record<string,any>={date:new Date().toISOString(),cwd,platform:process.platform,provider:"codex",source:"real Glint service + official Codex CLI"};
async function save() { if (process.argv[2]) await writeFile(process.argv[2],JSON.stringify(receipt,null,2)+"\n",{mode:0o600}); }
async function check(taskId:string) {
  await svc.waitForIdle();
  const detail=await svc.call("task.open",{taskId});
  const segment=detail.segments.find((s:any)=>s.id===detail.task.activeSegmentId)!;
  if (segment.status!=="completed") throw Error("Glint turn did not complete: "+JSON.stringify(detail.events.filter((e:any)=>e.type==="segment.failed").map((e:any)=>e.payload)));
  return {detail,segment};
}
try {
  const { models } = await adapter.call("provider.listModels", { providerId: "codex" }) as { models: Array<{ id:string; isDefault?:boolean }> };
  const modelId = (models.find(m => m.isDefault) || models[0])?.id;
  assert.ok(modelId, "No Codex model available for a live task");
  receipt.modelId = modelId;
  const {task}=await svc.call("task.create",{cwd,title:"Glint 官方双向续接验收",providerId:"codex",modelId,permissionMode:"read_only",
    initialPrompt:"For this chat only, keep this first token: "+first+". Reply with that token only. Do not use tools."});
  receipt.taskId=task.id;
  const {segment}=await check(task.id);
  const params={taskId:task.id,expectedSegmentId:segment.id};
  const route=await svc.call("task.nativeOpen",params);
  receipt.nativeId=route.vendorSessionId;
  await save();
  const open=process.env.GLINT_VERIFY_DEEP_LINK === "1";
  if (open) await promisify(execFile)("/usr/bin/open",["codex://threads/"+route.vendorSessionId],{timeout:10000});
  receipt.deepLinkLaunched=open;
  await promisify(execFile)(route.binary,["exec","--sandbox","read-only","resume","--skip-git-repo-check","--json",route.vendorSessionId,
    "This second token is "+second+". Reply with the first and second tokens only. Do not use tools."],{cwd,timeout:180000,maxBuffer:4*1024*1024});
  const sync=await svc.call("task.nativeReturn",params);
  receipt.sync=sync;
  const history=await svc.call("task.open",{taskId:task.id});
  const externalReply=history.events.find((e:any)=>e.type==="agent.message"&&e.payload.source==="official"&&e.payload.text.includes(first)&&e.payload.text.includes(second));
  assert.ok(externalReply,"Expected the external Codex reply containing both tokens in the Glint timeline");
  await svc.call("task.sendPrompt",{...params,prompt:"Now give both tokens from our conversation, in order. No other text or tools."});
  const end=await check(task.id);
  const final=end.detail.events.filter((e:any)=>e.type==="agent.message").at(-1);
  assert.ok(final.payload.text.includes(first)&&final.payload.text.includes(second));
  assert.equal(end.segment.vendorSessionId,route.vendorSessionId);
  receipt.sessionStable=true;
  receipt.tokensConfirmed=true;
  receipt.group=await adapter.inspectNativeSession("codex",route.vendorSessionId,cwd).then(s=>({projectId:s.projectId,section:s.section}));
  receipt.pass=true;
} catch(e) { receipt.pass=false; receipt.error=String(e); process.exitCode=1; }
finally { await svc.shutdown(); await save(); console.log(JSON.stringify(receipt)); }
