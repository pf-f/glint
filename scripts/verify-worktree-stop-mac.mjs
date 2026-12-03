import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {mkdir,mkdtemp,readFile,realpath,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join,resolve} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {_electron as electron} from "@playwright/test";
import {chooseModel} from "./relay-acceptance.mjs";

const [exe, output] = process.argv.slice(2);
assert(exe && output && process.platform==="darwin","Pass macOS executable and receipt path");
const prev = process.argv[4] === "--resume" ? JSON.parse(await readFile(output,"utf8")) : null;
const root = prev ? await realpath(prev.fixture) : await realpath(await mkdtemp(join(tmpdir(),"glint-worktree-stop-")));
const cwd = join(root,"main"), home = join(root,"host");
const runGit = (dir,...args) => execFileSync("/usr/bin/git",["-C",dir,...args],{encoding:"utf8"}).trim();
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
if (!prev) {
  const seed = randomUUID() + "\n";
  await mkdir(cwd);
  await writeFile(join(cwd,"seed.txt"),seed);
  runGit(cwd,"init","-b","main");
  runGit(cwd,"add","seed.txt");
  runGit(cwd,"-c","user.name=Glint QA","-c","user.email=fixture@invalid.test","commit","-m","Fixture");
}
await mkdir(dirname(resolve(output)),{recursive:true});
const report = {startedAt:new Date().toISOString(),entry:"signed desktop group panel",fixture:root,passed:false,stage:"launch"};
const save = () => writeFile(output,JSON.stringify(report,null,2)+"\n");
async function wait(fn,limit=300000) {
  for (const end = Date.now()+limit; Date.now()<end;) {
    const r = await fn();
    if (r) return r;
    await sleep(350);
  }
  throw Error("Timed out at " + report.stage);
}
function live(pid) {
  try { process.kill(pid,0); return true; }
  catch(error) { if (error.code === "ESRCH") return false; throw error; }
}
async function disk(dir) {
  return {head:runGit(dir,"rev-parse","HEAD"),branch:runGit(dir,"branch","--show-current"),
    status:runGit(dir,"status","--porcelain=v1"),sha256:sha(await readFile(join(dir,"seed.txt")))};
}
const env = {...process.env,GLINT_HOME:home};
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({executablePath:resolve(exe),env,timeout:120000});
let closeHost;
try {
  const page = await app.firstWindow({timeout:120000});
  page.setDefaultTimeout(60000);
  await app.evaluate(({BrowserWindow}) => { for (const w of BrowserWindow.getAllWindows()) w.setFocusable(false); });
  await page.waitForFunction(() => !!window.glint?.rpc);
  const rpc = (method,params={}) => page.evaluate(([m,p]) => window.glint.rpc("local",m,p),[method,params]);
  const send = (method,params={}) => rpc(method,{...params,requestId:randomUUID()});
  const ping = await rpc("system.ping"), manifest = JSON.parse(await readFile(join(dirname(resolve(exe)),"../Resources/runtime/manifest.json"),"utf8"));
  assert.equal(ping.buildId,manifest.buildId);
  assert.equal(ping.capabilities.parallelTurnResults,true);
  closeHost = async () => {
    const current = await rpc("system.ping");
    if (current.hostId === ping.hostId && current.instanceId === ping.instanceId)
      await rpc("system.shutdown",{stopRunningTasks:true});
  };
  report.buildId = ping.buildId;
  report.hostId = ping.hostId;
  const detail = taskId => rpc("task.open",{taskId,limit:180});
  const baseline = await disk(cwd), title = "工作树 · 停止第二轮", markers = [randomUUID(),randomUUID()];
  let task, draft;
  if (prev) {
    assert.equal(prev.hostId,ping.hostId);
    assert.equal(prev.model.verifiedFree,true);
    report.previousAttempt = {stage:prev.stage,error:prev.error};
    report.model = prev.model;
    report.priceAttempts = prev.priceAttempts;
    report.group = prev.group;
    task = (await detail(prev.group.parentTaskId)).task;
    draft = (await rpc("parallel.get",{groupId:prev.group.groupId})).group;
  } else {
    report.stage = "price";
    await save();
    let model;
    report.priceAttempts = [];
    for (let i=0;i<3 && !model;i++) {
      try {
        const catalog = await rpc("provider.listModels",{providerId:"opencode",cwd,forceRefresh:i===0});
        model = chooseModel("opencode",catalog.models);
        report.priceAttempts.push({verifiedFree:model?.verifiedFree === true,at:new Date().toISOString()});
      } catch (error) { report.priceAttempts.push({error:error.message}); }
      if (!model && i<2) await sleep(5000);
    }
    assert.equal(model?.verifiedFree,true);
    report.model = {id:model.id,verifiedFree:true};
    report.stage = "source";
    await save();
    ({task} = await send("task.create",{cwd,providerId:"opencode",modelId:model.id,permissionMode:"workspace_auto",
      title:"Glint 1.4 · 工作树停止验收",initialPrompt:"Reply only READY. Do not use tools."}));
    await wait(async () => {
      const source = await detail(task.id);
      if (["failed","interrupted","status_uncertain"].includes(source.task.status)) throw Error("Source " + source.task.status);
      return source.task.status === "completed";
    });
    await send("parallel.setProjectPolicy",{taskId:task.id,protection:"trusted"});
    ({group:draft} = await send("parallel.prepare",{sourceTaskId:task.id,strategy:"worktree",protection:"trusted",mode:"write",
      title,prompt:"Two independent QA tasks",members:markers.map((v,i) => ({providerId:"opencode",modelId:model.id,title:"Stop fixture " + i,
        prompt:"Reply only " + v + ". Do not read or write files or use any tools."}))}));
    report.group = {groupId:draft.id,parentTaskId:task.id};
    report.stage = "first assignments";
    await save();
    await send("parallel.confirm",{groupId:draft.id,digest:draft.digest});
  }
  const group = async () => (await rpc("parallel.get",{groupId:draft.id})).group;
  const assignments = await wait(async () => {
    const g = await group();
    for (const m of g.members) if (["failed","partial","unknown","no_output","interrupted"].includes(m.status))
      throw Error("Initial member " + JSON.stringify([m.status,m.errorCode,m.errorMessage]));
    return g.members.every(m => m.turns[0]?.terminal) && g.members;
  });
  const [target,peer] = assignments;
  for (const [i,m] of assignments.entries()) {
    const required = prev ? m.prompt.match(/[a-f0-9-]{36}/)?.[0] : markers[i];
    assert(required && m.turns[0].outputText.includes(required));
  }
  const peerBefore = {disk:await disk(peer.cwd),dispatch:peer.dispatchId,event:peer.turns[0].outputEventId,session:peer.turns[0].vendorSessionId};
  assert.notEqual(target.cwd,peer.cwd);
  const beforeTarget = await disk(target.cwd);
  await page.getByRole("button",{name:/任务总览|Task overview/}).click();
  const row = page.locator("details.overview-group").filter({hasText:title});
  if (!await row.evaluate(el => el.open)) await row.locator("summary").click();
  await row.getByRole("button",{name:/打开任务组|Open group/}).click();
  const panel = page.locator("[data-member-id]").filter({has:page.locator("code",{hasText:target.cwd})});
  await panel.waitFor();
  report.stage = "native action";
  await save();
  if (!prev) await send("task.sendPrompt",{taskId:target.taskId,expectedSegmentId:target.segmentId,
    prompt:"For this dedicated cancellation fixture, call the shell tool exactly once with /bin/sleep 45 in the current working directory. Do not change any files. Wait for that tool to finish before replying DONE."});
  const active = await wait(async () => {
    const [m] = (await group()).members;
    const turn = m.turns[1];
    if (!turn) return false;
    if (turn.terminal) throw Error("Second round ended before the click: " + turn.outcomeKind);
    const d = await detail(m.taskId), events = d.events.filter(e=>e.payload.dispatchId===turn.dispatchId);
    const tool = events.find(e=>e.type==="tool.started");
    const approval = d.pendingApprovals.find(a => !a.decision && a.dispatchId === turn.dispatchId);
    if (!tool && !approval) return false;
    assert.equal(m.liveActivity.dispatchId,turn.dispatchId);
    return {m,turn,tool,approval,session:events.find(e=>e.type==="provider.session")?.payload};
  });
  report.stop = {dispatchId:active.turn.dispatchId,initialDispatch:target.dispatchId,initialResult:target.turns[0].outputEventId,
    targetId:target.id,taskId:target.taskId,preClickStatus:active.m.status,providerSession:active.session?.vendorSessionId,
    processId:active.session?.processId,nativeTool:active.tool?.payload?.name,approvalId:active.approval?.id};
  report.stage = "group stop button";
  await save();
  await panel.getByRole("button",{name:/停止此成员|Stop this member/}).click();
  report.stop.clickedAt = new Date().toISOString();
  const finished = await wait(async () => {
    const d = await detail(target.taskId);
    const evts = d.events.filter(e=>e.payload.dispatchId===active.turn.dispatchId);
    const stopped = evts.find(e=>e.type==="segment.stopping");
    const end = evts.find(e=>["segment.interrupted","segment.completed","segment.failed","segment.status_uncertain"].includes(e.type));
    return stopped && end && {d,stopped,end,events:evts};
  },90000);
  report.stop.stoppingEvent = finished.stopped.id;
  report.stop.terminal = {id:finished.end.id,type:finished.end.type,payload:finished.end.payload};
  const fromPanel = (await detail(task.id)).events.find(e=>e.type==="parallel.member_stopped" && e.payload.dispatchId===active.turn.dispatchId && e.payload.memberId===target.id);
  assert(fromPanel);
  report.stop.panelEvent = fromPanel.id;
  const complete = (await group()).members;
  assert.equal(complete[0].turns[0].outputEventId,target.turns[0].outputEventId);
  assert.equal(complete[0].turns.length,2);
  assert.equal(finished.events.filter(e=>e.type==="delivery.dispatching").length,1);
  const peerAfter = {disk:await disk(peer.cwd),dispatch:complete[1].dispatchId,event:complete[1].turns[0].outputEventId,session:complete[1].turns[0].vendorSessionId};
  assert.deepEqual(peerAfter,peerBefore);
  assert.deepEqual(await disk(cwd),baseline);
  assert.deepEqual(await disk(target.cwd),beforeTarget);
  report.peer = {taskId:peer.taskId,verifiedUnchanged:true,...peerAfter};
  report.main = baseline;
  if (report.stop.processId) {
    for (const end = Date.now()+8000; live(report.stop.processId) && Date.now()<end;) await sleep(250);
    report.stop.nativeProcessGone = !live(report.stop.processId);
  }
  report.stop.providerAcknowledged = finished.end.type === "segment.interrupted" && finished.end.payload.outcome?.kind === "interrupted";
  assert(report.stop.providerAcknowledged || (report.stop.nativeProcessGone && finished.end.type==="segment.status_uncertain"),
    "Neither a provider interruption nor an exited native process was verified");
  report.stage = "finished";
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString();
  await save();
  await closeHost?.().catch(() => {});
  await app.close();
}
