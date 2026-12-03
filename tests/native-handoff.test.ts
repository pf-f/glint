import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finishCodexGrouping, type NativeGroup } from "../packages/daemon/src/providers/native-groups.ts";
import { externalAgyMessages, externalOpenCodeMessages, externalCodexTurns } from "../packages/daemon/src/providers/native-access.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import type { TaskAdapter } from "../packages/protocol/src/tasks.ts";

test("a Codex writer conflict preserves the original instruction, files and binding through a retry", async t => {
  const root = await mkdtemp(join(tmpdir(), "glint-writer-busy-"));
  const cwd = join(root, "work");
  await mkdir(cwd);
  const file = join(cwd, "note.txt");
  await writeFile(file, "test attachment");
  let held = false;
  const opens: (string | undefined)[] = [], sent: string[] = [];
  const adapter: TaskAdapter = { async open(params) {
    opens.push(params.vendorSessionId);
    if (held) throw Object.assign(new Error("Codex is busy"), {code:"ERR_CODEX_WRITER_BUSY", delivery:"not_sent"});
    return {vendorSessionId:"original", loadSession:true, async close(){}, async interrupt(){}, async send(prompt) {
      sent.push(prompt); return {vendorSessionId:"original", status:"completed", text:"acknowledged"};
    }};
  }};
  let service = createTaskService({dataDir:root, adapter});
  t.after(async () => { await service.shutdown(); await rm(root, {recursive:true, force:true}); });
  const {task} = await service.call("task.create", {cwd, providerId:"codex", initialPrompt:"Start"});
  await service.waitForIdle();
  await service.shutdown();
  service = createTaskService({dataDir:root, adapter});
  const args = {taskId:task.id, expectedSegmentId:task.activeSegmentId};
  held = true;
  await service.call("task.sendPrompt", {...args, prompt:"Retry me", attachments:[file]});
  await service.waitForIdle();
  const state = await service.call("task.open", args), draft = state.queuedDrafts[0];
  assert.equal(sent.length, 1);
  assert.equal(state.segments[0].vendorSessionId, "original");
  assert.equal(state.events.findLast((e:any)=>e.type==="segment.failed").payload.errorCode, "ERR_CODEX_WRITER_BUSY");
  assert.equal(draft.text, "Retry me"); assert.equal(draft.attachments[0].name, "note.txt");
  const recovery = await service.call("task.recoverDraft", {...args, dispatchId:draft.dispatchId, requestId:"recover-once"});
  assert.equal(recovery.draft.text, draft.text);
  assert.equal((await service.call("task.open",args)).queuedDrafts.length, 0);
  held = false;
  await service.call("task.sendPrompt", {...args, prompt:draft.text, attachments:draft.attachments.map((a:any)=>a.path)});
  await service.waitForIdle();
  assert.deepEqual(opens, [undefined, "original", "original"]);
  assert.equal(sent.length, 2);
  assert.equal((await service.call("task.open",args)).segments[0].status, "completed");
});

test("distinct projects sharing a folder name receive distinct sections and a retry reuses its original one",async(t)=>{
  const dir=await mkdtemp(join(tmpdir(),"glint-native-project-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sections:{id:string;name:string}[]=[], moved:any[]=[];
  const rpc={async call(method:string,p:any){
    if (method==="threadSection/list") return {data:sections};
    if (method==="threadSection/create") {const s={id:String(sections.length+1),name:p.name};sections.push(s);return {section:s};}
    if (method==="thread/section/move") moved.push(p.sectionId);
    return {};
  }};
  for (const [id,root] of [["one","/one/Study"],["two","/two/Study"],["three","/one/Study"]]) {
    await finishCodexGrouping(rpc,{mode:"project",name:"Study",root,title:"Task"},{id,name:"Existing"},dir,"user");
  }
  assert.equal(sections[0].name,"Study"); assert.match(sections[1].name,/^Study · /);
  assert.deepEqual(moved,["1","2","1"]);
});
test("stable section creation is serialized and a manual rename is respected",async(t)=>{
  const dir=await mkdtemp(join(tmpdir(),"glint-native-group-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sections:{id:string;name:string}[]=[], moved:any[]=[];
  const group:NativeGroup={mode:"glint",name:"Project",root:dir,title:"Task"};
  const rpc={async call(method:string,p:any){
    if (method==="threadSection/list") return {data:sections};
    if (method==="threadSection/create") { const s={id:"section",name:p.name};sections.push(s);return {section:s}; }
    if (method==="thread/section/move") moved.push(p.threadId);
    return {};
  }};
  await Promise.all(["one","two"].map(id=>finishCodexGrouping(rpc,group,{id,name:"Existing"},dir,"user")));
  assert.deepEqual(sections,[{id:"section",name:"Glint"}]);
  sections[0].name="My agents";
  await finishCodexGrouping(rpc,group,{id:"three",name:"New"},dir,"user");
  await finishCodexGrouping(rpc,group,{id:"manual",name:"New",section:{id:"mine"}},dir,"user");
  assert.equal(sections.length,1);
  assert.deepEqual(moved,["one","two","three"]);
});
test("external round-trip retires an idle session, rejects concurrent sends and imports only later text",async(t)=>{
  const root=await mkdtemp(join(tmpdir(),"glint-native-roundtrip-")),cwd=join(root,"project");
  await mkdir(cwd); let closes=0,opens=0;
  const turns:any[]=[{id:"turn1",status:"completed",items:[]}];
  const svc=createTaskService({dataDir:root,adapter:{
    async open(){opens++;return {vendorSessionId:"session1",loadSession:true,async close(){closes++;},async interrupt(){},async send(){return {status:"completed",vendorSessionId:"session1",text:"ok"};}};}
  },inspectNativeSession:async(_p,_id,_cwd,after)=>({...externalCodexTurns({turns},after),binary:"/bin/codex"})});
  t.after(async()=>{await svc.shutdown();await rm(root,{recursive:true,force:true});});
  const {task}=await svc.call("task.create",{providerId:"codex",cwd,initialPrompt:"Start"});
  await svc.waitForIdle();
  const args={taskId:task.id,expectedSegmentId:task.activeSegmentId};
  const route=await svc.call("task.nativeOpen",args);
  assert.equal(closes,1);assert.equal(route.vendorSessionId,"session1");
  await assert.rejects(svc.call("task.sendPrompt",{...args,prompt:"During external turn"}),{code:"ERR_NATIVE_SESSION_BUSY"});
  await assert.rejects(svc.call("task.create",{providerId:"codex",cwd,initialPrompt:"Competing writer"}),{code:"ERR_WORKSPACE_WRITER_BUSY"});
  turns.push({id:"turn2",status:"inProgress",items:[]});
  await assert.rejects(svc.call("task.nativeReturn",args),{code:"ERR_NATIVE_SESSION_BUSY"});
  turns[1]={id:"turn2",status:"completed",items:[{type:"userMessage",content:[{type:"text",text:"hello"}]},{type:"agentMessage",text:"world"}]};
  assert.deepEqual(await svc.call("task.nativeReturn",args),{historyGap:false,messages:2});
  const state=await svc.call("task.open",args);
  assert.deepEqual(state.events.filter((e:any)=>e.payload.source==="official").map((e:any)=>e.payload.text),["hello","world"]);
  await svc.call("task.sendPrompt",{...args,prompt:"Continue"});await svc.waitForIdle();
  assert.equal(opens,2);
});

test("ACP history without IDs is appended only when its entire previous prefix matches",()=>{
  const old=[{role:"user" as const,text:"a"},{role:"assistant" as const,text:"b"}];
  const cursor=externalAgyMessages(old).cursor;
  assert.deepEqual(externalAgyMessages([...old,...old],cursor).messages.map(m=>m.historyIndex),[2,3]);
  assert.equal(externalAgyMessages(old.slice(1),cursor).gap,true);
});
test("OpenCode official exports synchronize persisted user and assistant text while omitting reasoning",()=>{
  const data={info:{time:{busy:11,idle:12}},messages:[
    {type:"idle",id:"prev"},{type:"user",id:"u",text:"a"},
    {type:"assistant",id:"r",content:[{type:"reasoning",text:"private"},{type:"text",text:"b"}]},
  ]};
  assert.deepEqual(externalOpenCodeMessages(data,"prev").messages.map(m=>m.text),["a","b"]);
  assert.throws(()=>externalOpenCodeMessages({...data,info:{time:{busy:13,idle:12}}},"prev"),{code:"ERR_NATIVE_SESSION_BUSY"});
  const archived = {...data,info:{title:"User title",time:{archived:99}}};
  assert.throws(()=>externalOpenCodeMessages(archived),{code:"ERR_NATIVE_ARCHIVED"});
  assert.equal(externalOpenCodeMessages(archived,"prev").title, "User title");
});

test("the locator re-reads the current Codex section and never opens protected OpenCode history", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-locator-")));
  const cwd = join(root, "work");
  await mkdir(cwd);
  let section: string | null = "First section";
  let queries = 0;
  const service = createTaskService({
    dataDir: root,
    adapter: {
      async codexSection(id, path) {
        assert.equal(id, "session-codex");
        assert.equal(path, cwd);
        queries++;
        return { section, grouping: null };
      },
      async open(p) {
        const vendorSessionId = "session-" + p.providerId;
        return { vendorSessionId, loadSession:true, async interrupt(){}, async close(){},
          async send(){ return {vendorSessionId, status:"completed", text:"ok"}; } };
      },
    },
    inspectNativeSession: async () => assert.fail("A protected session must stay in its private history"),
  });
  t.after(async () => { await service.shutdown(); await rm(root, {recursive:true, force:true}); });
  const {task} = await service.call("task.create", {cwd, providerId:"codex", initialPrompt:"test"});
  await service.waitForIdle();
  const args = {taskId:task.id, expectedSegmentId:task.activeSegmentId};
  assert.deepEqual(await service.call("task.nativeLocation", args), {kind:"codex", section, grouping:null});
  section = "Moved by the user";
  assert.equal((await service.call("task.nativeLocation", args)).section, section);
  section = null;
  assert.equal((await service.call("task.nativeLocation", args)).section, null);
  await assert.rejects(service.call("task.nativeLocation", {...args, expectedSegmentId:"old"}), {code:"ERR_STALE_SEGMENT"});
  assert.equal(queries, 3);
  const next = await service.call("task.create", {cwd, providerId:"opencode", modelId:"opencode/free", initialPrompt:"test"});
  await service.waitForIdle();
  const other = {taskId:next.task.id, expectedSegmentId:next.task.activeSegmentId};
  assert.deepEqual(await service.call("task.nativeLocation", other), {kind:"protected"});
  await assert.rejects(service.call("task.nativeOpen", other), {code:"ERR_NATIVE_PROTECTED"});
});
