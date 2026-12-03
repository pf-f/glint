// Installed Mac acceptance. Uses a separate Glint host/window and the user's official Codex CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron, expect } from "@playwright/test";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [appArg, outputArg, liveFlag] = process.argv.slice(2);
assert(process.platform === "darwin" && appArg?.endsWith(".app") && outputArg && liveFlag === "--live",
  "Pass the installed Glint.app, the receipt JSON path and --live");
const app = await realpath(appArg), output = resolve(outputArg);
const manifest = JSON.parse(await readFile(join(app,"Contents/Resources/runtime/manifest.json"),"utf8"));
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
const recovery=process.argv.includes("--resume") ? JSON.parse(await readFile(output,"utf8")) : null;
if(recovery) assert(!recovery.pass && recovery.build===manifest.buildId);
const home = recovery ? await realpath(recovery.home) : await realpath(await mkdtemp(join(tmpdir(),"glint-installed-scratch-")));
assert.equal(dirname(home),await realpath(tmpdir()));
assert(basename(home).startsWith("glint-installed-scratch-"));
const lockFile = join(home, "state/daemon.lock");
const outputFile = "glint-note.txt";
const hash = value => createHash("sha256").update(value).digest("hex");
const approvals = [];
const report = { pass:false, version:manifest.version, build:manifest.buildId, app, home, launches:[], chats:[], approvals };
if(recovery) report.recoveredEarlierAttempt={launches:recovery.launches,approvals:recovery.approvals,earlierVerifiedChats:recovery.chats.length};
const persist = () => writeFile(output,JSON.stringify(report,null,2)+"\n",{mode:0o600});
await mkdir(dirname(output),{recursive:true});
await mkdir(join(home,"config"),{recursive:true,mode:0o700});
await writeFile(join(home,"config/device-settings.json"),JSON.stringify({language:"zh",nativeGrouping:"project"}),{mode:0o600});
let desktop, page, host, lock;
async function until(read, ready, label, timeout=120000, delay=500) {
  for (const end=Date.now()+timeout; Date.now()<end;) {
    const value=await read();
    if (ready(value)) return value;
    await sleep(delay);
  }
  throw Error("Timed out waiting for "+label);
}
const button = name => page.getByRole("button",{name,exact:true});
const rpc = (method,params={}) => host.call(method,params);
async function start() {
  const env={...process.env,GLINT_HOME:home};
  delete env.ELECTRON_RUN_AS_NODE;
  desktop=await _electron.launch({executablePath:join(app,"Contents/MacOS/Glint"),env,timeout:60000});
  assert.equal(await desktop.evaluate(({app})=>app.getPath("userData")),join(home,"desktop"));
  page=await desktop.firstWindow();
  page.setDefaultTimeout(20000);
  await button("新建无项目聊天").waitFor();
  lock=await until(async()=>readFile(lockFile,"utf8").then(JSON.parse,err=>{if(err.code!=="ENOENT")throw err;}),Boolean,"test host");
  host=new HostConnection(lock.port,lock.port,()=>{},()=>{});
  const hello=await host.hello((await readFile(join(home,"state/auth-token"),"utf8")).trim());
  assert.equal(lock.instanceId,hello.instanceId);
  assert.equal(hello.buildId,manifest.buildId);
  const ping=await page.evaluate(()=>window.glint.rpc("local","system.ping",{}));
  assert.equal(ping.instanceId,hello.instanceId);
  report.launches.push({pid:desktop.process().pid,hostInstance:hello.instanceId});
}
async function close() {
  if(desktop){ await desktop.close(); desktop=undefined; }
  if(host){
    try {
      if(await stat(lockFile).then(()=>true,()=>false)) {
        const ping=await rpc("system.ping");
        assert.equal(ping.instanceId,lock.instanceId);
        if(ping.activeTasksCount || ping.openTerminalsCount) {
          // Only interrupt this script's own isolated host if a QA assertion failed.
          assert.equal(dirname(dirname(lockFile)),home);
          await rpc("system.shutdown",{stopRunningTasks:true});
        } else await rpc("system.shutdown");
      }
    } finally { host.close(); host=undefined; }
  }
  await until(()=>stat(lockFile).then(()=>true,e=>{if(e.code!=="ENOENT")throw e;return false;}),v=>!v,"QA host shutdown",30000);
}
const nativeSkill=join(homedir(),".codex/plugins/cache/openai-curated-remote/superpowers/7.0.1/skills/using-superpowers");
function allowApproval(a,cwd,token) {
  const d=a.detail || {}, dest=join(cwd,outputFile);
  if(a.kind==="item/fileChange/requestApproval")
    return d.touchedFiles?.length===1 && resolve(cwd,d.touchedFiles[0])===dest;
  if(a.kind!=="item/commandExecution/requestApproval" || d.cwd!==cwd) return false;
  const reads=[
    "pwd","ls","ls -a","ls -la","cat "+outputFile,"cat ./"+outputFile,
    "sed -n '1,240p' "+nativeSkill+"/SKILL.md",
    "sed -n '1,220p' "+nativeSkill+"/references/codex-tools.md",
  ];
  const commands=[...reads,"printf '%s\\n' "+token+" | cmp - "+outputFile,"printf '%s\\n' '"+token+"' > "+outputFile];
  return commands.some(c=>[c,"/bin/zsh -lc "+JSON.stringify(c),"/bin/zsh -lc '"+c+"'"].includes(d.command));
}
async function completed(id, turns, token) {
  return until(async()=>{
    const info=await rpc("task.open",{taskId:id});
    for(const a of info.pendingApprovals) {
      const allowed=allowApproval(a,info.task.cwd,token);
      approvals.push({kind:a.kind,allowed});
      await rpc("approval.resolve",{taskId:id,approvalId:a.id,decision:allowed?"allow_once":"deny"});
      if(!allowed) throw Error("Unexpected approval for QA task: "+a.kind+" "+JSON.stringify(a.detail).slice(0,1000));
    }
    const failed=info.events.find(e=>e.type==="segment.failed");
    if(failed) throw Error("Live task failed: "+JSON.stringify(failed.payload));
    return info;
  },info=>info.task.status==="completed" && info.events.filter(e=>e.type==="delivery.received").length===turns,
  "native turn "+turns,240000);
}
async function createChat(label) {
  const title="Glint "+manifest.version+" 无项目验收 "+label;
  const existing=recovery && (await rpc("task.list")).tasks.find(task=>task.title===title);
  let token, task, expectedTurns=1;
  if(existing){
    task=existing;
    assert(task.isScratch && dirname(task.cwd)===join(home,"drafts"));
    const old=await rpc("task.open",{taskId:task.id});
    token=old.events.find(e=>e.type==="user.message")?.payload.text.match(/GLINT-[0-9A-F]{14}/)?.[0];
    assert.ok(token);
    expectedTurns=old.events.filter(e=>e.type==="delivery.received").length;
    if(old.task.status!=="completed"){
      assert(["interrupted","failed"].includes(old.task.status));
      assert.equal(await readFile(join(task.cwd,outputFile),"utf8"),token+"\n");
      await (await scratchList()).getByText(title,{exact:true}).click();
      await page.getByRole("textbox",{name:"任务消息",exact:true}).fill("Your requested file was saved. Finish by replying with the original token for this conversation, without using any more tools.");
      await button("发送消息").click();
      expectedTurns++;
    }
  } else {
    await button("新建无项目聊天").click();
    const welcome=page.locator(".welcome");
    await expect(welcome.locator(".folder-choice")).toHaveText("无项目聊天");
    const selector=page.getByRole("combobox",{name:"选择助理",exact:true});
    await expect(selector).toHaveValue("codex",{timeout:45000});
    const editor=page.getByRole("textbox",{name:"任务消息",exact:true});
    token="GLINT-"+randomBytes(7).toString("hex").toUpperCase();
    const prompt=title+"\nUse the apply_patch tool to create exactly one file named "+outputFile+
      " in your current working directory. Its entire contents must be "+token+" and a trailing newline. "+
      "After the patch succeeds, reply with the token immediately. The acceptance harness will independently compare the file bytes. No other tool calls or changes are needed.";
    await editor.fill(prompt);
    await button("发送消息").click();
    const list=await until(()=>rpc("task.list"),out=>out.tasks.some(t=>t.title===title),"new "+label);
    task=list.tasks.find(t=>t.title===title);
  }
  assert.equal(task.isScratch,true);
  assert.equal(dirname(task.cwd),join(home,"drafts"));
  const info=await completed(task.id,expectedTurns,token);
  const seg=info.segments.at(-1);
  assert.equal(seg.providerId,"codex");
  assert.ok(seg.vendorSessionId && seg.vendorTurnId);
  const reply=info.events.findLast(e=>e.type==="agent.message").payload.text;
  assert.ok(reply.includes(token));
  assert.equal(await readFile(join(task.cwd,outputFile),"utf8"),token+"\n");
  const location=await until(()=>rpc("task.nativeLocation",{taskId:task.id,expectedSegmentId:seg.id}),
    loc=>loc.kind==="codex" && loc.section==="Glint","native Glint section",65000,1100);
  const data={taskId:task.id,title,cwd:task.cwd,token,native:seg.vendorSessionId};
  report.chats.push({title,workspaceId:task.workspaceId,directoryName:basename(task.cwd),
    rawTokenSha256:hash(token),fileSha256:hash(await readFile(join(task.cwd,outputFile))),
    replyMatched:true,model:seg.modelId,nativeIdSha256:hash(data.native),section:location.section,
    dispatches:info.events.filter(e=>e.type==="delivery.dispatching").length});
  await persist();
  console.log("Verified live chat "+label+" and official section "+location.section);
  return data;
}
async function scratchList() {
  const sidebar=page.locator("[data-scratch-group]");
  if(await sidebar.getByRole("button",{name:"无项目聊天",exact:true}).getAttribute("aria-expanded")!=="true")
    await sidebar.getByRole("button",{name:"无项目聊天",exact:true}).click();
  return sidebar;
}
try {
  await start();
  await persist();
  console.log("Ready on installed build "+manifest.buildId);
  assert.equal((await rpc("settings.get")).settings.nativeGrouping,"project");
  const first=await createChat("A"), second=await createChat("B");
  assert.notEqual(first.cwd,second.cwd);
  assert.notEqual(first.native,second.native);
  assert.ok((await readdir(first.cwd)).includes(outputFile));
  assert.equal(await readFile(join(first.cwd,outputFile),"utf8"),first.token+"\n");
  assert.notEqual(first.token,second.token);
  const sidebar=await scratchList();
  await expect(sidebar.getByText(first.title,{exact:true})).toBeVisible();
  await expect(sidebar.getByText(second.title,{exact:true})).toBeVisible();
  assert.equal(await page.locator(".projects-group .project-line").count(),0);
  await sidebar.screenshot({path:join(dirname(output),"scratch-sidebar.png")});
  await sidebar.getByText(first.title,{exact:true}).click();
  const show=button("查看聊天文件夹");
  await expect(show).toHaveAttribute("title",first.cwd);
  // Observe the real Electron → Finder call and still invoke the original.
  await desktop.evaluate(({shell})=>{
    const reveal=shell.showItemInFolder.bind(shell);
    shell.showItemInFolder=path=>{globalThis.__scratchRevealed=path;return reveal(path);};
  });
  await show.click();
  await until(()=>desktop.evaluate(()=>globalThis.__scratchRevealed),v=>v===first.cwd,"Finder reveal");
  report.revealedCorrectDirectory=true;
  await button("归档此任务").click();
  await until(()=>rpc("task.list",{archived:true}),r=>r.tasks.some(t=>t.id===first.taskId),"archive");
  assert.equal(await readFile(join(first.cwd,outputFile),"utf8"),first.token+"\n");
  await close();
  await start();
  assert.notEqual(report.launches[0].hostInstance,report.launches[1].hostInstance);
  assert.notEqual(report.launches[0].pid,report.launches[1].pid);
  const archived=(await rpc("task.list",{archived:true})).tasks;
  assert.ok(archived.find(t=>t.id===first.taskId && t.isScratch));
  await button("已归档任务").click();
  const dialog=page.getByRole("dialog");
  await dialog.locator(".archive-row").filter({hasText:first.title}).getByRole("button",{name:"还原",exact:true}).click();
  await expect(dialog.locator(".archive-row").filter({hasText:first.title})).toHaveCount(0);
  await dialog.getByRole("button",{name:"关闭",exact:true}).click();
  await (await scratchList()).getByText(first.title,{exact:true}).click();
  const editor=page.getByRole("textbox",{name:"任务消息",exact:true});
  await editor.fill("Recall the token from your previous reply in this conversation. Reply with that token only. Do not use any tools or read files.");
  await button("发送消息").click();
  const end=await completed(first.taskId,2,first.token);
  assert.equal(end.task.cwd,first.cwd);
  assert.equal(end.segments.at(-1).vendorSessionId,first.native);
  assert.ok(end.events.findLast(e=>e.type==="agent.message").payload.text.includes(first.token));
  assert.equal(await readFile(join(first.cwd,outputFile),"utf8"),first.token+"\n");
  assert.equal(await readFile(join(second.cwd,outputFile),"utf8"),second.token+"\n");
  assert.equal((await rpc("task.list")).tasks.length,2);
  report.resumedSameIdAfterRestore=true;
  report.distinctWorkspaceAndNativeIds=true;
  report.filesSurvivedArchiveAndRestart=true;
  report.witnessRecalled=true;
  report.resumeDispatches=end.events.filter(e=>e.type==="delivery.dispatching").length;
  report.pass=true;
} catch(error) {
  report.error=String(error);
  process.exitCode=1;
} finally {
  await close().catch(error=>{report.closeError=String(error);report.pass=false;process.exitCode=1;});
  await persist();
  console.log(JSON.stringify(report,null,2));
}
