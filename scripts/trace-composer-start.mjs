// Signed-bundle renderer experiment; alter only this private CDP page, never the app archive.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {setTimeout as sleep} from "node:timers/promises";
import {_electron as electron} from "@playwright/test";
import {HostConnection} from "../packages/daemon/src/transport.ts";

const [binary,output]=process.argv.slice(2);
const home=await mkdtemp(path.join(os.tmpdir(),"glint-composer-trace-"));
const desktop=await electron.launch({executablePath:binary,env:{...process.env,GLINT_HOME:home},timeout:120000});
const data={method:"A signed, unmodified installed Glint 1.1 running with a fresh Host and private data. Navigation-stage measurements after reloading the same local packaged page, alternating the regular composer and an optimistic isolated new-task composer. No model call. Initial app startup is measured separately.",binary,samples:[]};
try {
 const page=await desktop.firstWindow();
 await page.locator("#root textarea").waitFor({timeout:120000});
 const errors=[];page.on("pageerror",error=>errors.push(error.message));
 const probe=()=>{
  const config=JSON.parse(sessionStorage.getItem("glint.qa.composerStart")||"null");if(!config)return;
  const {early,holdUntilEdited}=config;
  const now=()=>performance.now();
  const mark=window._composerTiming={};
  const selected=()=>{try{return JSON.parse(sessionStorage.getItem("glint.window.v1")||"{}").selected;}catch{return null;}};
  const draftKey=()=>{let view={};try{view=JSON.parse(sessionStorage.getItem("glint.window.v1")||"{}");}catch{} const host=view.host||"local", cwd=view.cwd??JSON.parse(localStorage.getItem("glint.recent."+host)||'""');return "glint.draft.v2."+JSON.stringify([host,"new",cwd]);};
  let boot,dirty=false,installed=false;
  function persist(){
   dirty=true;
   const k=draftKey(),v=JSON.parse(localStorage.getItem(k)||"{}");v.text=boot.value;
   if(v.text||v.attachments?.length||v.reference)localStorage.setItem(k,JSON.stringify(v));else localStorage.removeItem(k);
  }
  function promote(real){
   if(boot&&dirty){
    const start=boot.selectionStart,end=boot.selectionEnd;
    const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;
    setter.call(real,boot.value);real.dispatchEvent(new Event("input",{bubbles:true}));
    if(boot===document.activeElement){real.focus();real.setSelectionRange(start,end);}
   }
   boot?.remove();
   if(real){mark.live=now();installed=true;observer.disconnect();}
  }
  function inspect(){
   if(installed)return;
   if(document.body && mark.body===undefined)mark.body=now();
   if(early && !selected() && document.body && !boot){
    boot=document.createElement("textarea");boot.setAttribute("data-start-editor","");boot.setAttribute("aria-label","Task message");
    boot.value=JSON.parse(localStorage.getItem(draftKey())||"{}").text||"";
    boot.addEventListener("input",()=>{persist();});
    document.body.prepend(boot);mark.earlyEditorMs=now();
   }
   const real=document.querySelector('#root textarea');
   if(real && (!holdUntilEdited || dirty))promote(real);
   if(real && mark.reactField===undefined)mark.reactField=now();
  }
  const observer=new MutationObserver(inspect);observer.observe(document,{subtree:true,childList:true});
  document.addEventListener("input",()=>queueMicrotask(inspect));
  document.addEventListener("DOMContentLoaded",()=>{mark.dom=now();inspect();},{once:true});
  inspect();
 };
 await page.addInitScript({content:'globalThis.__name ||= (f)=>f; ('+probe.toString()+')()'});
 for(const [early,holdUntilEdited] of [[false,false],[true,false],[true,false],[false,false],[true,true]]){
  await page.evaluate(v=>sessionStorage.setItem("glint.qa.composerStart",JSON.stringify(v)),{early,holdUntilEdited});
  const started=Date.now();const load=os.loadavg()[0];
  await page.reload({waitUntil:"commit",timeout:60000});
  let retained;
  if(holdUntilEdited){
   const first=page.locator("[data-start-editor]");await first.fill("Composer experiment 草稿");
   const real=page.locator("#root textarea");await real.waitFor();assert.equal(await real.inputValue(),"Composer experiment 草稿");
   await page.waitForFunction(()=>!document.querySelector("[data-start-editor]"));
   retained=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith("glint.draft.v2.")).some(k=>JSON.parse(localStorage[k]).text==="Composer experiment 草稿"));
   assert.equal(retained,true);
  }
  try{await page.waitForFunction(()=>window._composerTiming?.live>=0,undefined,{timeout:30000});}
  catch(error){data.partial=await page.evaluate(()=>({timing:window._composerTiming??null,textarea:!!document.querySelector("#root textarea"),ready:document.readyState}));data.errors=errors;await writeFile(output,JSON.stringify(data,null,2)+"\n");throw error;}
  const capture=await page.evaluate(()=>{
   const n=performance.getEntriesByType("navigation")[0];
   return {...window._composerTiming,navigationOrigin:performance.timeOrigin,responseStart:n.responseStart,responseEnd:n.responseEnd,domInteractive:n.domInteractive,domContentLoaded:n.domContentLoadedEventEnd};
  });
  data.samples.push({preinserted:early,holdUntilEdited,load1:load,at:new Date(started).toISOString(),...capture,persisted:retained});
  await writeFile(output,JSON.stringify(data,null,2)+"\n");

 }
 await page.evaluate(()=>sessionStorage.removeItem("glint.qa.composerStart"));
 await page.reload();assert.equal(await page.locator("#root textarea").inputValue(),"Composer experiment 草稿");
 data.diskDraftRestoredOnOrdinaryPage=true;
 await writeFile(output,JSON.stringify(data,null,2)+"\n");
} finally {
 await desktop.close();
 const lock=await readFile(path.join(home,"state/daemon.lock"),"utf8").then(JSON.parse).catch(()=>null);
 if(lock){
  const c=new HostConnection(lock.port,lock.port,()=>{},()=>{});
  try{await c.hello((await readFile(path.join(home,"state/auth-token"),"utf8")).trim());await c.call("system.shutdown",{stopRunningTasks:false});}finally{c.close();}
  for(let i=0;i<80;i++){if(!await readFile(path.join(home,"state/daemon.lock")).then(()=>true).catch(()=>false))break;await sleep(100);}
 }
 await rm(home,{recursive:true,force:true});
}
