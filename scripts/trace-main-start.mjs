// Compare supportable main-process ordering changes on copies of the actual release assets.
import { _electron } from "@playwright/test";
import { mkdtemp,readFile,readdir,writeFile,mkdir,cp,rm,symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { build } from "esbuild";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [bundle,output]=process.argv.slice(2);
const require=createRequire(import.meta.url);
const deps=path.resolve("node_modules/.pnpm");
const asar=require(path.join(deps,(await readdir(deps)).find(k=>k.startsWith("@electron+asar@")),"node_modules/@electron/asar"));
const root=await mkdtemp(path.join(os.tmpdir(),"glint-main-path-"));
const base=path.join(root,"release");
const archive=path.resolve(bundle,"Contents/Resources/app.asar");
asar.extractAll(archive,base);
const runtime=path.resolve(bundle,"Contents/Resources/runtime");
const manifest=JSON.parse(await readFile(path.join(runtime,"manifest.json"),"utf8"));
const original=await readFile(path.join(base,"main.cjs"),"utf8");
const exe=require("electron");
const variants=(process.env.GLINT_MAIN_VARIANTS || "original,window-first,document-filter,both").split(",");
const data={method:"The same Electron 45.5.0 development executable loads an independent copy of the installed app.asar contents and its original Host runtime. Only the marked main-process operations below differ. This is a diagnostic comparison; it does not replace signed installed-app timing.",hostBuild:manifest.buildId,variants,samples:[]};
const mark=k=>"globalThis.__glintStart.push(["+JSON.stringify(k)+", Date.now()]);\n";
function before(src,needle,key){
 assert.equal(src.split(needle).length,2,needle);return src.replace(needle,mark(key)+needle);
}
async function closeHost(home){
 const lock=await readFile(path.join(home,"state/daemon.lock"),"utf8").then(JSON.parse).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
 if(!lock)return;const c=new HostConnection(lock.port,lock.port,()=>{},()=>{});
 try{await c.hello((await readFile(path.join(home,"state/auth-token"),"utf8")).trim());await c.call("system.shutdown",{stopRunningTasks:false});}finally{c.close();}
 for(let n=0;n<100;n++){if(!await readFile(path.join(home,"state/daemon.lock")).then(()=>true).catch(()=>false))return;await sleep(100);}
 throw Error("Private path experiment Host did not stop");
}
try{
 for(const which of variants){
  const dest=path.join(root,which);await cp(base,dest,{recursive:true});await symlink(runtime,path.join(dest,"runtime"),"dir");
  let src=original;
  if(which==="source"){
   const compiled=await build({entryPoints:["packages/desktop/src/main.ts"],bundle:true,platform:"node",format:"cjs",target:"node22",external:["electron","bufferutil","utf-8-validate"],write:false});
   src=compiled.outputFiles[0].text;
  }
  if(["window-first","both","after-load","both-after"].includes(which)){
   const needle="    const imgPath = import_node_path.default.join(runtime(), process.platform === \"win32\" ? \"icon.ico\" : \"tray.png\");";
   assert.equal(src.split(needle).length,2);
   assert.equal(src.split("    await makeWindow();").length,2);
   if(which==="after-load" || which==="both-after")src=src.replace("    await makeWindow();","").replace(needle,"    await makeWindow();\n"+needle);
   else src=src.replace("    await makeWindow();","    await windowLoad;").replace(needle,"    const windowLoad = makeWindow();\n"+needle);
  }
  if(["document-filter","both","both-after"].includes(which)){
   const needle='{ urls: ["file://*/*"] }';assert.equal(src.split(needle).length,2);
   src=src.replace(needle,'{ urls: ["file://*/*"], types: ["mainFrame"] }');
  }
  src="globalThis.__glintStart = [[\"mainEntered\", Date.now()]];\n"+src;
  for(const [needle,key] of [
   ["prefs = await (0, import_promises.readFile)","appReady"],["import_electron.session.defaultSession.setPermissionRequestHandler(","preferencesRead"],["import_electron.session.defaultSession.webRequest.onHeadersReceived(","sessionReady"],['import_electron.protocol.handle("glint-media", mediaResponse);',"requestFilterReady"],
   ['const imgPath = import_node_path.default.join(runtime(), process.platform === "win32" ? "icon.ico" : "tray.png");',"trayStart"],["import_electron.Menu.setApplicationMenu(","menuStart"],["win = new import_electron.BrowserWindow({","windowStart"],["win.webContents.setWindowOpenHandler(","windowConstructed"],["await win.loadFile(web());","loadRequested"]
  ])src=before(src,needle,key);
  src=src.replace("await win.loadFile(web());","await win.loadFile(web());\n"+mark("loaded"));
  await writeFile(path.join(dest,"main.cjs"),src);
  await mkdir(path.join(root,"home-"+which),{recursive:true});
 }
 const rounds=Number(process.env.GLINT_MAIN_ROUNDS||2);
 for(let r=0;r<rounds;r++){
  const order=r%2?[...variants].reverse():variants;
  for(const v of order){
   const start=Date.now(),load=os.loadavg()[0];
   const app=await _electron.launch({executablePath:exe,args:[path.join(root,v)],env:{...process.env,GLINT_HOME:path.join(root,"home-"+v)},timeout:120000});
   try{
    const page=await app.firstWindow(),field=page.locator("textarea").first();
    const ping=page.evaluate(async()=>{await window.glint.rpc("local","system.ping",{});return Date.now();});
    await field.fill("Performance probe");assert.equal(await field.inputValue(),"Performance probe");const input=Date.now()-start;
    await field.fill("");const host=await ping-start;
    await page.waitForFunction(()=>performance.getEntriesByName("first-contentful-paint").length);
    const nav=await page.evaluate(()=>{const n=performance.getEntriesByType("navigation")[0];return {origin:performance.timeOrigin,bodyEnd:n.responseEnd,dom:n.domContentLoadedEventEnd,fcp:performance.getEntriesByName("first-contentful-paint")[0].startTime};});
    const marks=await app.evaluate(()=>Object.fromEntries(globalThis.__glintStart));
    data.samples.push({variant:v,round:r,mode:r===0?"cold":"warm",at:new Date(start).toISOString(),load1:load,inputMs:input,hostMs:host,firstPaintMs:Math.round(nav.origin-start+nav.fcp),navOriginMs:Math.round(nav.origin-start),responseEndInNavMs:Math.round(nav.bodyEnd),domInNavMs:Math.round(nav.dom),mainMarksMs:Object.fromEntries(Object.entries(marks).map(([k,ts])=>[k,ts-start]))});
    if(v==="source" && r===0){
     const response=await page.reload();await page.locator("textarea").first().waitFor();
     const policy=(await response.allHeaders())["content-security-policy"];
     assert.ok(policy.includes("default-src 'self'"));assert.ok(policy.includes("script-src 'self'"));
     const before=await app.evaluate(({BrowserWindow,Menu})=>({ids:BrowserWindow.getAllWindows().map(w=>w.id),hasReplay:!!Menu.getApplicationMenu().getMenuItemById("recorded-relay"),hasQuit:Menu.getApplicationMenu().items.flatMap(m=>m.submenu?.items||[]).some(i=>i.role==="quit")}));
     assert.equal(before.ids.length,1);assert.ok(before.hasReplay&&before.hasQuit);
     const other=spawn(exe,[path.join(root,v)],{env:{...process.env,GLINT_HOME:path.join(root,"home-"+v)},stdio:"ignore"});assert.equal((await once(other,"exit"))[0],0);
     const after=await app.evaluate(({app,BrowserWindow})=>{app.emit("activate");return BrowserWindow.getAllWindows().map(w=>w.id);});assert.deepEqual(before.ids,after);
     data.desktopVerification={oneWindow:true,secondInstanceExited:true,activationKeptWindow:true,menuHasReplay:before.hasReplay,menuHasQuit:before.hasQuit,csp:policy,realTypedDraft:true};
    }
    await writeFile(output,JSON.stringify(data,null,2)+"\n");
    console.log(v,r,input,host);
   }finally{await app.close();}
  }
 }
}finally{
 for(const v of variants)await closeHost(path.join(root,"home-"+v));
 await rm(root,{recursive:true,force:true});
}
