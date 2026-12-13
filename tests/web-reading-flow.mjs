// Real production renderer in Electron, deterministic Host transport. No provider or user data.
import { _electron, expect } from "@playwright/test";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const out = resolve(process.argv[2] || ".glint-build/reading-flow");
const web = resolve(process.env.GLINT_TEST_WEB || "dist/app/web");
const source = (await readFile(join(web, "index.html"), "utf8")).match(/index-[\w-]+\.js/)?.[0];
const temp = await mkdtemp(join(tmpdir(), "glint-reading-"));
const result = {source, errors: [], checks: {}};
const check = (name, ok) => result.checks[name] = Boolean(ok);
const env = {...process.env, GLINT_HOME: temp};
delete env.ELECTRON_RUN_AS_NODE;
await mkdir(out,{recursive:true});
let app, page;
try {
  await writeFile(join(temp, "main.cjs"), `
    const { app, BrowserWindow, session } = require('electron');
    app.setPath("userData", __dirname);
    app.whenReady().then(() => {
      session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','wss://*/*','ws://*/*']},(_,cb)=>cb({cancel:true}));
      const w = new BrowserWindow({ width:1280,height:800,useContentSize:true,show:false,
        webPreferences:{backgroundThrottling:false} });
      w.loadURL('about:blank');
    });
  `);
  app = await _electron.launch({executablePath:createRequire(import.meta.url)("electron"),args:[join(temp,"main.cjs")],env});
  page = await app.firstWindow();
  page.setDefaultTimeout(6500);
  page.on("pageerror",e=>result.errors.push(e.message));
  await page.addInitScript(() => {
    const wait = ms=>new Promise(r=>setTimeout(r,ms));
    const cwd="/fixture/数据核对";
    const task = (id,title)=>({id,title,cwd,hostId:"local",status:"completed",providerId:"codex",profileId:"general",
      modelId:"codex-fixture",activeSegmentId:id+"-s",lastEventSeq:0,updatedAt:"2026-12-12T01:00:00Z"});
    const tasks = [task("a","月度进度复盘"),task("b","下月交付清单")];
    const items = {a:[],b:[]};
    const add = (id,type,payload)=>{
      const row=tasks.find(t=>t.id===id), seq=++row.lastEventSeq;
      const e={taskId:id,segmentId:row.activeSegmentId,id:id+seq,ts:row.updatedAt,seq,type,payload};
      items[id].push(e);
      return e;
    };
    for(let i=1;i<=100;i++){
      add("a","user.message",{text:"请核对第 "+i+" 项进度和预算的差异。"});
      add("a","agent.message",{text:"**进度记录 "+i+"**\n\n已对照本月清单，计划的 34 项工作里有 29 项按期完成。剩余项目的负责人已确认，周五前补交记录。\n\n- 预算执行率为 85%\n- 周一复查缺失记录"});
    }
    add("b","agent.message",{text:"下月清单单独讨论。"});
    sessionStorage.setItem("glint.window.v1",JSON.stringify({host:"local",selected:"a",cwd,sidebar:true}));
    const f=window.fixture={items,tasks,wait,add,opens:0,pending:0,maxPending:0,latency:0,live:"",dispatch:null,
      emit:(event)=>f.notify({hostId:"local",method:"events.push",params:event}),
      delta:(text,offset=f.live.length,dispatchId=f.dispatch)=>{
        f.live=f.live.slice(0,offset)+text;
        f.notify({hostId:"local",method:"stream.delta",params:{taskId:"a",segmentId:"a-s",payload:{dispatchId,channel:"text",offset,delta:text}}});
      }
    };
    window.glint={
      onEvent:cb=>{f.notify=cb;return ()=>{}},badge(){},
      async rpc(host,method,p={}){
        if(method==="host.list")return {hosts:[{id:"local",label:"本机",status:"connected"}]};
        if(method==="settings.get")return {settings:{language:"zh",theme:"light"}};
        if(method==="task.list"){
          if(f.rejectList){f.refused++;await wait(20);throw Error("Offline fixture");}
          return {tasks:structuredClone(tasks)};
        }
        if(method==="fs.listDir")return {entries:Array.from({length:32},(_,n)=>{
          const name="第"+(n+1)+"项$&.csv";
          return {name,path:name,kind:"file"};
        })};
        if(method==="workspace.list")return {workspaces:[{id:"w",cwd}]};
        if(method==="provider.list")return {providers:[{id:"codex",installed:true,status:"ready"}]};
        if(method==="profile.list")return {profiles:[{id:"general"}]};
        if(method==="provider.listModels")return {models:[{id:"codex-fixture",label:"Codex"}]};
        if(method==="task.open"||method==="events.list"){
          const t=tasks.find(t=>t.id===p.taskId);
          let events=items[t.id].filter(e=>e.seq>(p.afterSeq||0)&&e.seq<(p.beforeSeq||Infinity));
          const tail=p.tail||!!p.beforeSeq, over=events.length>p.limit;
          events=tail?events.slice(-p.limit):events.slice(0,p.limit);
          const a=t.id==="a";
          const value=structuredClone({task:{...t,lastSeenSeq:t.lastEventSeq},events,hasOlder:tail&&over,hasMore:!tail&&over,
            nextSeq:events.at(-1)?.seq??p.afterSeq??0,segments:[{...t,id:t.activeSegmentId}],
            liveDraftText:a?f.live:"",liveDispatchId:a?f.dispatch:null,pendingApprovals:[],handoffs:[],queuedDrafts:[]});
          if(method==="events.list") await wait(f.olderDelay||0);
          if(method==="task.open"){
            f.opens++; f.maxPending=Math.max(++f.pending,f.maxPending);
            await wait(f.latency);
            f.pending--;
          }
          return value;
        }
        if(method==="task.sendPrompt"||method==="task.create")throw Error("Unexpected send");
        return {};
      }
    };
  });
  await page.goto(pathToFileURL(join(web,"index.html")).href);
  const shot = name=>page.screenshot({path:join(out,name+".png")});
  const editor = page.locator(".composer textarea").first();
  const scroll = page.locator(".conversation-scroll");
  const last = page.locator(".message.agent").last();
  await expect(last).toContainText("进度记录 100");
  await page.waitForTimeout(350);
  const gap = ()=>scroll.evaluate(el=>Math.round(el.scrollHeight-el.clientHeight-el.scrollTop));
  check("opens at newest",Math.abs(await gap())<=1);
  await scroll.evaluate(el=>el.scrollTop=0);
  await page.waitForTimeout(110);
  const y = loc=>loc.evaluate(el=>el.getBoundingClientRect().top);
  await page.evaluate(()=>window.fixture.olderDelay=380);
  await page.locator(".older-events").click();
  const reading=page.locator(".message.agent").filter({hasText:"进度记录 65"}).first();
  await reading.evaluate(el=>el.scrollIntoView({block:"start"}));
  await page.waitForTimeout(80);
  const top=await y(reading);
  await expect(page.locator(".message.agent").first()).toContainText("进度记录 1");
  await page.waitForTimeout(250);
  result.prependDrift = (await y(reading))-top;
  check("older page keeps visible row",Math.abs(result.prependDrift)<2);
  const old=page.locator(".message.agent").filter({hasText:"进度记录 23"}).first();
  await old.evaluate(el=>el.scrollIntoView({block:"start"}));
  await page.waitForTimeout(110);
  const loc=await y(old);
  await editor.fill("请对照预算明细。");
  await shot("history");
  await page.locator(".task-row").filter({hasText:"下月交付清单"}).click();
  await expect(last).toContainText("下月清单");
  await expect(editor).toHaveValue("");
  await page.locator(".workspace-tab-title").filter({hasText:"月度进度复盘"}).click();
  await expect(last).toContainText("进度记录 100");
  await page.waitForTimeout(350);
  result.returnDrift=await old.count()?await y(old)-loc:null;
  check("tab restores historical page and position",result.returnDrift!==null&&Math.abs(result.returnDrift)<2);
  await expect(editor).toHaveValue("请对照预算明细。");
  await shot("returned");
  if(await page.locator(".jump-bottom").count())await page.locator(".jump-bottom").click();
  await page.waitForTimeout(900);
  check("jump reaches bottom",Math.abs(await gap())<=1);
  await page.evaluate(()=>{
    const f=window.fixture;
    f.tasks[0].status="working";f.dispatch="turn-1";
    f.emit(f.add("a","delivery.dispatching",{dispatchId:f.dispatch}));
  });
  await page.waitForTimeout(270);
  await page.evaluate(()=>window.fixture.delta("正在核对清单。\n\n已确认总额"));
  await expect(last).toContainText("已确认总额");
  result.stream=await page.evaluate(async()=>{
    const f=window.fixture;
    const sample={frames:0,missing:0,duplicate:0,regressed:0,maxGap:0};
    f.latency=260;
    f.emit(f.add("a","tool.finished",{title:"核对清单完成"}));
    await f.wait(175);
    f.delta("为 3560 元。");
    await f.wait(120);
    let stop=false;
    const frame=()=>{
      const bodies=Array.from(document.querySelectorAll(".message.agent .message-content"),item=>item.textContent);
      const found=bodies.filter(v=>v.includes("已确认总额"));
      if(!found.length)sample.missing++;
      else if(!found.some(v=>v.includes("3560")))sample.regressed++;
      if(found.length>1)sample.duplicate++;
      sample.frames++;
      const el=document.querySelector(".conversation-scroll");
      sample.maxGap=Math.max(sample.maxGap,el.scrollHeight-el.clientHeight-el.scrollTop);
      if(!stop)requestAnimationFrame(frame);
    };
    frame();
    await f.wait(250);
    f.tasks[0].status="completed";
    f.emit(f.add("a","agent.message",{dispatchId:f.dispatch,text:f.live}));
    f.emit(f.add("a","segment.completed",{dispatchId:f.dispatch}));
    f.live="";f.dispatch=null;
    await f.wait(850);
    stop=true;
    return sample;
  });
  check("stream stays visible and monotonic",result.stream.frames>5&&!(result.stream.missing+result.stream.regressed+result.stream.duplicate));
  check("following keeps the newest line visible",result.stream.maxGap<=2);
  await expect(last).toContainText("3560");
  await expect(page.locator(".live-message")).toHaveCount(0);
  await shot("completed");
  result.burst=await page.evaluate(async()=>{
    const f=window.fixture;
    const start=f.opens; f.maxPending=0;
    for(let n=1;n<=9;n++){
      f.emit(f.add("a","tool.finished",{title:"处理明细 "+n}));
      await f.wait(150);
    }
    const visible=document.querySelector(".tool-row:last-child")?.textContent;
    await f.wait(650);
    f.latency=0;
    return {requests:f.opens-start,maxPending:f.maxPending,progress:visible||null};
  });
  check("slow host keeps showing progress",result.burst.progress?.includes("处理明细"));
  check("only one detail request at a time",result.burst.maxPending===1);
  await expect(page.locator(".tool-row").last()).toContainText("处理明细 9");
  await shot("finished");
  // The user reads history while the Host continues writing. A missed prefix
  // and a final reply produced offline must be reconciled without losing place.
  await reading.evaluate(el=>el.scrollIntoView({block:"start"}));
  await page.waitForTimeout(100);
  const previous=await y(reading);
  await page.evaluate(async()=>{
    const f=window.fixture;
    f.latency=260;
    f.tasks[0].status="working";
    f.dispatch="turn-2";
    f.live="已核对";
    f.delta("前两份原件");
    await f.wait(90);
    f.delta("，准备核对第三份。");
  });
  await page.waitForTimeout(520);
  check("suffix waits for missed prefix",(await last.textContent()).includes("已核对前两份原件，准备核对第三份。"));
  await page.evaluate(()=>{
    const f=window.fixture;
    f.latency=0;
    f.add("a","agent.message",{text:"三份原件均核实。",dispatchId:f.dispatch});
    f.add("a","segment.completed",{dispatchId:f.dispatch});
    f.tasks[0].status="completed";
    f.live="";f.dispatch=null;
    f.notify({hostId:"local",method:"host.connectionState",params:{state:"connected"}});
  });
  await page.waitForTimeout(260);
  check("connected catches the missed completion",(await last.textContent()).includes("三份原件均核实。")&&await page.locator(".live-message").count()===0);
  result.readingDrift=(await y(reading))-previous;
  check("stream and reconnect leave history in place",Math.abs(result.readingDrift)<2);
  await shot("while-reading");
  if(await page.locator(".jump-bottom").count())await page.locator(".jump-bottom").click();
  // A repeated task-list rejection must not cause a tight IPC retry loop.
  result.offline=await page.evaluate(async()=>{
    const f=window.fixture;
    f.rejectList=true; f.refused=0;
    f.notify({hostId:"local",method:"host.connectionState",params:{}});
    await f.wait(340);
    f.rejectList=false;
    f.tasks[1].title="恢复后的交付清单";
    f.notify({hostId:"local",method:"host.connectionState",params:{}});
    await f.wait(250);
    return {refused:f.refused,reconnected:document.querySelector(".sidebar").textContent.includes("恢复后的交付清单")};
  });
  check("list rejection is bounded and reconnects",result.offline.refused===1&&result.offline.reconnected);
  await editor.fill("核对  应收金额");
  await editor.evaluate(el=>el.setSelectionRange(3,3));
  await editor.pressSequentially("@");
  const entries=page.locator(".compose-menu button");
  await expect(entries).toHaveCount(32);
  await editor.press("ArrowDown");
  for(let k=0;k<23;k++)await page.keyboard.press("ArrowDown");
  result.menuInView=await page.evaluate(()=>{
    const rect=document.activeElement.getBoundingClientRect();
    const panel=document.querySelector(".compose-menu").getBoundingClientRect();
    return rect.top>=panel.top-1 && rect.bottom<=panel.bottom+1;
  });
  check("keyboard keeps menu selection visible",result.menuInView);
  await shot("file-keyboard");
  await page.keyboard.press("Enter");
  await expect(page.locator(".compose-menu")).toHaveCount(0);
  await page.waitForTimeout(100);
  await editor.pressSequentially("+");
  result.insert=await editor.inputValue();
  check("literal file and caret survive insertion",result.insert==="核对 @第24项$&.csv + 应收金额");
  await editor.fill("原会话未发草稿");
  await page.locator(".sidebar .new-task").click();
  await expect(editor).toHaveValue("");
  await editor.fill("下周核对交付范围，保留所有原件。");
  await page.locator('.workspace-tab[data-active="true"] .icon-button').click();
  const undo=page.locator(".toast-action");
  const undoShown=await undo.count()>0;
  if(undoShown){
    await page.locator(".task-row").filter({hasText:"恢复后的交付清单"}).click();
    await undo.click();
    await expect(editor).toHaveValue("下周核对交付范围，保留所有原件。");
    await shot("undo");
  }
  check("closed unsent draft can be restored",undoShown);
  await page.locator(".task-row").filter({hasText:"月度进度复盘"}).click();
  await expect(editor).toHaveValue("原会话未发草稿");
  check("following keeps the newest line visible",result.stream.maxGap<=2);
  await expect(last).toContainText("三份原件均核实。");
  await page.evaluate(()=>{
    const f=window.fixture;
    for(const [name,payload] of [
      ["已送达", {dispatchId:"confirmed"}], ["拒送内容", {dispatchId:"failed"}],
      ["交接内部内容", {handoffId:"generated"}], ["并行内部内容",{parallelGenerated:true}]])
      f.emit(f.add("a","user.message",{text:name,...payload}));
    f.emit(f.add("a","delivery.received",{dispatchId:"confirmed"}));
    f.emit(f.add("a","delivery.rejected",{dispatchId:"failed"}));
  });
  await expect(page.locator(".message.user").filter({hasText:"已送达"})).toHaveCount(1);
  await page.locator(".workspace-tools .icon-button").last().click();
  await page.getByRole("button",{name:"自选引用材料"}).click();
  const list=page.locator(".reference-events");
  await expect(list).toContainText("已送达");
  check("only eligible references",!/拒送内容|交接内部内容|并行内部内容/.test(await list.textContent()));
  await page.keyboard.press("Escape");
  await editor.fill("");
  // Concurrent typing and tool events. Use verified input-to-animation-frame
  // times as a responsiveness indicator, not as a screen latency measurement.
  await page.evaluate(()=>{
    const field=document.querySelector(".composer textarea"),f=window.fixture;
    f.samples=[];
    let start;
    field.addEventListener("keydown",()=>start=performance.now(),true);
    field.addEventListener("input",()=>{
      const value=field.value,at=start;
      requestAnimationFrame(()=>{if(field.value.startsWith(value))f.samples.push(performance.now()-at);});
    });
    f.timer=setInterval(()=>f.emit(f.add("a","tool.finished",{title:"核对中"})),80);
  });
  const typing="abcdefghijklmnopqrstuvwxyz0123456789".repeat(3);
  await editor.pressSequentially(typing,{delay:17});
  await expect(editor).toHaveValue(typing);
  await page.waitForTimeout(125);
  result.keys=await page.evaluate(()=>{
    const f=window.fixture; clearInterval(f.timer);
    const a=f.samples.sort((a,b)=>a-b);
    return {count:a.length,median:a[Math.floor(a.length/2)],p95:a[Math.floor(a.length*.95)],max:a.at(-1)};
  });
  check("typing during updates",result.keys.count>=100&&result.keys.p95<=80);
  // Deterministic renderer checks for the exact values printed on figures.
  await editor.fill("");
  await page.evaluate(async()=>{
    const f=window.fixture;
    const result={title:"样本强度柱状图（降序）",source:"模拟数据",method:"原始测量值",chart:"bar",
      columns:["材料","强度 (MPa)","原始读数"],rows:[["D",104999,1.000002],["B",100001,1.000001],["C",18,0],["A",0,-1.2]]};
    f.emit(f.add("a","agent.message",{research:{version:1},text:"```glint-result\n"+JSON.stringify(result)+"\n```"}));
    f.emit(f.add("a","files.observed",{readOnly:true,comparable:true,changedCount:0,coverage:{hashed:0,metadata:0,omitted:0}}));
  });
  const card=page.locator(".research-result");
  const labels=card.locator(".mark-label");
  await expect(card.locator("h3")).toHaveText("样本强度（降序）");
  await expect(labels).toHaveText(["104999","100001","18","0"]);
  await card.locator('button[data-view="line"]').click();
  await card.locator("select").selectOption("2");
  await expect(labels).toHaveText(["1.000002","1.000001","0","-1.2"]);
  await expect(card.getByRole("img")).toHaveAccessibleName("样本强度（降序） · 折线图 · 原始读数");
  await expect(card.locator(".research-measure span")).toHaveText("4 个有效值 · 0 个缺失");
  check("screen reader follows the selected chart and numeric column",true);
  await expect(page.locator(".event-note summary").last()).toContainText("工作区文件变更");
  check("chart marks use exact readings",true);
  await app.evaluate(({ BrowserWindow })=>BrowserWindow.getAllWindows()[0].setContentSize(960,640));
  await page.waitForFunction(()=>innerWidth===960);
  await card.evaluate(el=>el.scrollIntoView({block:"center"}));
  await page.waitForTimeout(240);
  await expect(card.locator("h3")).toBeInViewport();
  await expect(card.locator(".research-measure")).toBeInViewport();
  await expect(labels).toHaveText(["1.000002","1.000001","0","-1.2"]);
  await shot("research-precision");
  await card.locator('button[data-view="table"]').click();
  await expect(card.locator("h3")).toHaveText("样本强度（降序）");
  await expect(card.locator("tbody tr").first()).toContainText("104999");
  check("chart and table preserve ordering in the view-neutral title",true);
  await shot("research-table");
  result.pass = !result.errors.length && Object.values(result.checks).every(Boolean);
  console.log(JSON.stringify(result));
  assert.ok(result.pass);
} catch(e) {
  if(page)await page.screenshot({path:join(out,"failure.png")}).catch(()=>{});
  throw e;
} finally {
  await writeFile(join(out,"reading.json"),JSON.stringify(result,null,2));
  if(app) await app.close();
  await rm(temp,{recursive:true,force:true,maxRetries:5});
}
