// Locate startup delays in the OS/main/renderer timeline without instrumenting the app.
import { _electron } from "@playwright/test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile,mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";
const [destination,...bundles]=process.argv.slice(2);
if(!destination||bundles.length<2)throw Error("Pass report and at least two native Glint.app bundle paths");
const scratch=await mkdtemp(path.join(os.tmpdir(),"glint-start-trace-"));
const samples=[];const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
async function stop(home){
 const lock=path.join(home,"state/daemon.lock");
 for(let n=0;n<4;n++){
  const raw=await readFile(lock,"utf8").catch(e=>{if(e.code==="ENOENT")return null;throw e;});
  if(!raw)return;
  const {port}=JSON.parse(raw);const c=new HostConnection(port,port,()=>{},()=>{});
  try{
   await c.hello((await readFile(path.join(home,"state/auth-token"),"utf8")).trim());
   await c.call("system.shutdown",{stopRunningTasks:false});
   for(let i=0;i<75;i++){if(!(await readFile(lock).then(()=>true).catch(e=>e.code!=="ENOENT")))return;await sleep(100);}
  }catch(e){if(n===3)throw e;}finally{c.close();}
 }
 throw Error("Trace Host did not stop");
}
try {
 for(const [index,which] of [...bundles.keys(),...[...bundles.keys()].reverse()].entries()){
  const app=path.resolve(bundles[which]),binary=path.join(app,"Contents/MacOS/Glint"),home=path.join(scratch,String(which));
  await mkdir(home,{recursive:true});
  const manifest=JSON.parse(await readFile(path.join(app,"Contents/Resources/runtime/manifest.json"),"utf8"));
  const asar=digest(await readFile(path.join(app,"Contents/Resources/app.asar")));
  const mode=index<bundles.length?"cold":"warm",load=os.loadavg()[0],start=Date.now();
  const desktop=await _electron.launch({executablePath:binary,env:{...process.env,GLINT_HOME:home},timeout:180000});
  try{
   const driverReady=Date.now()-start;
   const main=await desktop.evaluate(({app})=>({origin:performance.timeOrigin,execPath:process.execPath,version:app.getVersion(),arch:process.arch,translated:app.runningUnderARM64Translation,electron:process.versions.electron}));
   const page=await desktop.firstWindow({timeout:180000}),windowSeen=Date.now()-start;
   const ping=page.evaluate(async()=>{while(!window.glint?.rpc)await new Promise(r=>setTimeout(r,5));await window.glint.rpc("local","system.ping",{});return Date.now();});
   const field=page.locator("textarea").first();await field.fill("Trace input",{timeout:180000});assert.equal(await field.inputValue(),"Trace input");
   const input=Date.now()-start;await field.fill("");const host=await ping-start;
   await page.waitForFunction(()=>performance.getEntriesByName("first-contentful-paint").length,{},{timeout:10000});
   const nav=await page.evaluate(()=>{const n=performance.getEntriesByType("navigation")[0], f=performance.getEntriesByName("first-contentful-paint")[0];return {origin:performance.timeOrigin,domInteractive:n.domInteractive,domLoaded:n.domContentLoadedEventEnd,responseStart:n.responseStart,responseEnd:n.responseEnd,load:n.loadEventEnd,fcp:f.startTime};});
   samples.push({bundle:app,version:main.version,hostBuild:manifest.buildId,asarSha256:asar,mode,at:new Date(start).toISOString(),load1:load,arch:main.arch,translated:main.translated,electron:main.electron,
    mainOriginMs:Math.round(main.origin-start),driverReadyMs:driverReady,windowObservedMs:windowSeen,navigationOriginMs:Math.round(nav.origin-start),responseStartInNavigationMs:Math.round(nav.responseStart),responseEndInNavigationMs:Math.round(nav.responseEnd),domInteractiveInNavigationMs:Math.round(nav.domInteractive),domLoadedInNavigationMs:Math.round(nav.domLoaded),loadInNavigationMs:Math.round(nav.load),fcpInNavigationMs:Math.round(nav.fcp),firstPaintMs:Math.round(nav.origin-start+nav.fcp),inputMs:input,hostMs:host});
   await writeFile(destination,JSON.stringify({method:"Counterbalanced order, one private Host per path, separate CDP and performance timeline observations; diagnostic, not the benchmark.",samples},null,2)+"\n");
  }finally{await desktop.close();}
 }
}finally{
 for(const i of bundles.keys())await stop(path.join(scratch,String(i)));
 await rm(scratch,{recursive:true,force:true});
}
