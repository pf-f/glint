// Verify returning through macOS to an existing hidden, private Glint window.
import {_electron as electron} from "@playwright/test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {promisify} from "node:util";
import {HostConnection} from "../packages/daemon/src/transport.ts";
const exec=promisify(execFile);
const [bundle,output,mode]=process.argv.slice(2);
const useMacDefault=mode==="--default";
assert(!mode || useMacDefault);
const root=await mkdtemp(path.join(os.tmpdir(),"glint-return-"));
const copy=path.join(root,"Glint.app"),home=path.join(root,"qa"),helper=path.join(root,"open-one");
const digest=async file=>createHash("sha256").update(await readFile(file)).digest("hex");
const source=String.raw`
#import <AppKit/AppKit.h>
int main(int argc,const char **argv){@autoreleasepool{
 if(argc>4){
  NSWorkspaceOpenConfiguration *cfg=[NSWorkspaceOpenConfiguration configuration];cfg.activates=YES;cfg.createsNewApplicationInstance=YES;cfg.environment=@{@"GLINT_HOME":@(argv[2])};
  [[NSWorkspace sharedWorkspace] openApplicationAtURL:[NSURL fileURLWithPath:@(argv[1]) isDirectory:YES] configuration:cfg completionHandler:^(NSRunningApplication *app,NSError *error){
   if(error || !app)exit(4);printf("%d\n",(int)app.processIdentifier);fflush(stdout);exit(0);
  }];[[NSRunLoop mainRunLoop] run];return 4;
 }
 pid_t pid=atoi(argv[3]);
 NSRunningApplication *target=[NSRunningApplication runningApplicationWithProcessIdentifier:pid];
 if(!target || ![[target.bundleURL URLByResolvingSymlinksInPath].path isEqualToString:[[[NSURL fileURLWithPath:@(argv[1])] URLByResolvingSymlinksInPath] path]])return 2;
 BOOL activated=[target activateWithOptions:NSApplicationActivateIgnoringOtherApps];
 NSAppleEventDescriptor *address=[NSAppleEventDescriptor descriptorWithProcessIdentifier:pid];
 OSStatus permitted=AEDeterminePermissionToAutomateTarget(address.aeDesc,kCoreEventClass,kAEReopenApplication,false);
 if(permitted==noErr){
  NSError *err=nil;
  NSAppleEventDescriptor *event=[NSAppleEventDescriptor appleEventWithEventClass:kCoreEventClass eventID:kAEReopenApplication targetDescriptor:address returnID:kAutoGenerateReturnID transactionID:kAnyTransactionID];
  [event sendEventWithOptions:NSAppleEventSendNoReply|NSAppleEventSendNeverInteract timeout:2 error:&err];
  printf("%d %d %d %ld\n",(int)target.processIdentifier,(int)activated,(int)permitted,(long)err.code);
 }else printf("%d %d %d 0\n",(int)target.processIdentifier,(int)activated,(int)permitted);

}return 0;}
`;
const result={method:(useMacDefault ? "Leave the macOS close preference unset" : "Select Always keep in tray in the real settings")+", close the actual window, and reactivate this private signed bundle via NSWorkspace/LaunchServices. Verify the process, window, previous draft and a new edit.",sourceBundle:bundle};let app;
try{
 await exec("/bin/cp",["-cR",bundle,copy],{timeout:120000});
 const relative="Contents/Resources/app.asar";
 result.asarSha256=await digest(path.join(bundle,relative));
 assert.equal(await digest(path.join(copy,relative)),result.asarSha256);
 await exec("/usr/bin/codesign",["--verify","--deep","--strict",copy]);
 await writeFile(helper+".m",source);
 await exec("/usr/bin/clang",["-fobjc-arc","-framework","AppKit","-framework","Foundation","-framework","CoreServices",helper+".m","-o",helper]);
 app=await electron.launch({executablePath:path.join(copy,"Contents/MacOS/Glint"),env:{...process.env,GLINT_HOME:home},timeout:150000});
 const page=await app.firstWindow(),field=page.locator("#root textarea");
 await field.waitFor();
 if(useMacDefault) {
  assert.equal(await page.evaluate(async()=>(await window.glint.rpc("local","settings.get",{})).settings.closeBehavior), undefined);
  result.preferenceWasUnset=true;
  for(let attempt=0;attempt<50;attempt++){
   result.windowMenuRoles=await app.evaluate(({Menu})=>Menu.getApplicationMenu()?.items
     .find(item=>item.submenu?.items.some(child=>child.role==="zoom"))
     ?.submenu.items.map(item=>item.role).filter(Boolean) || []);
   if(result.windowMenuRoles.includes("zoom"))break;
   await sleep(50);
  }
  for(const role of ["minimize","zoom","front"])assert(result.windowMenuRoles.includes(role));
 } else {
  await page.getByRole("button",{name:/设置|Settings/}).first().click();
  await page.getByRole("combobox",{name:"closeBehavior",exact:true}).selectOption("tray");
  await page.waitForFunction(async()=> (await window.glint.rpc("local","settings.get",{})).settings.closeBehavior==="tray",undefined,{timeout:20000});
  await page.keyboard.press("Escape");
 }
 const initial="未发送的托盘测试草稿";
 await field.fill(initial);assert.equal(await field.inputValue(),initial);
 const host=(await page.evaluate(()=>window.glint.rpc("local","system.ping",{}))).instanceId;
 assert.ok(host);
 const hidden=await app.evaluate(({BrowserWindow})=>{
  const w=BrowserWindow.getAllWindows()[0];const id=w.id,pid=process.pid;
  w.once("show",()=>{globalThis.__glintObservedWindowShow=Date.now();});w.close();
  return {id,pid,visible:w.isVisible(),destroyed:w.isDestroyed()};
 });
 assert.equal(hidden.visible,false);assert.equal(hidden.destroyed,false);
 result.windowHidden=true;result.processPid=hidden.pid;result.windowId=hidden.id;result.load1=os.loadavg()[0];result.at=new Date().toISOString();
 let start=Date.now();
 const activated=await exec(helper,[copy,home,String(hidden.pid)],{timeout:30000});
 result.launchServicesReturnedMs=Date.now()-start;
 const [returnedPid,activationRequested,standardReopenPermission,reopenError]=activated.stdout.trim().split(/\s+/).map(Number);assert.equal(returnedPid,hidden.pid);
 result.activationRequested=Boolean(activationRequested);result.standardReopenPermission=standardReopenPermission;result.reopenError=reopenError;
 const readWindow=()=>app.evaluate(({BrowserWindow})=>{const w=BrowserWindow.getAllWindows()[0];return {id:w.id,pid:process.pid,visible:w.isVisible(),showAt:globalThis.__glintObservedWindowShow};});
 let shown=await readWindow();
 if(!shown.visible && standardReopenPermission!==0){
  result.pidActivationRestoredHiddenWindow=false;
  result.route="macOS launches the same signed copy with its existing private GLINT_HOME; Glint's production single-instance callback restores the retained window";
  start=Date.now();
  const caller=await exec(helper,[copy,home,String(hidden.pid),"notify-single-instance"],{timeout:60000});
  result.requestingPid=Number(caller.stdout.trim());assert.notEqual(result.requestingPid,hidden.pid);
  result.singleInstanceRequestReturnedMs=Date.now()-start;
 }else result.route="direct macOS activation and permitted standard reopen event to the existing PID";
 for(let i=0;i<300;i++){
  shown=await readWindow();
  if(shown.visible&&shown.showAt)break;
  await sleep(30);
 }
 assert.equal(shown.pid,hidden.pid);
 assert.equal(shown.id,hidden.id);assert.ok(shown.visible&&shown.showAt);
 result.reshownMs=shown.showAt-start;result.sameWindow=true;result.samePid=true;
 assert.equal(await field.inputValue(),initial);result.previousDraftPreserved=true;
 await field.evaluate(el=>{el.focus();el.setSelectionRange(el.value.length,el.value.length);});await page.keyboard.insertText(" ✓");assert.equal(await field.inputValue(),initial+" ✓");
 result.verifiedNewInputMs=Date.now()-start;
 const ping=await page.evaluate(()=>window.glint.rpc("local","system.ping",{}));assert.equal(ping.instanceId,host);result.sameHost=true;
 if(useMacDefault) {
  await page.getByRole("button",{name:/设置|Settings/}).first().click();
  await page.getByRole("combobox",{name:"closeBehavior",exact:true}).selectOption("active");
  await page.waitForFunction(async()=> (await window.glint.rpc("local","settings.get",{})).settings.closeBehavior==="active",undefined,{timeout:20000});
  await page.keyboard.press("Escape");
  assert.equal(ping.activeTasksCount+ping.openTerminalsCount,0);
  const exited=app.waitForEvent("close",{timeout:15000});
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].close());
  await exited;
  result.explicitActiveQuitsWhenIdle=true;
  app=null;
 }
} catch(error){result.error=error.message;process.exitCode=1;}
finally{
 await app?.close().catch(()=>{});
 const lock=await readFile(path.join(home,"state/daemon.lock"),"utf8").then(JSON.parse).catch(()=>null);
 if(lock){const c=new HostConnection(lock.port,lock.port,()=>{},()=>{});try{await c.hello((await readFile(path.join(home,"state/auth-token"),"utf8")).trim());await c.call("system.shutdown",{stopRunningTasks:false});}finally{c.close();}}
 for(let i=0;i<100;i++){if(!await readFile(path.join(home,"state/daemon.lock")).then(()=>true).catch(()=>false))break;await sleep(100);}
 await writeFile(output,JSON.stringify(result,null,2)+"\n");
 await rm(root,{recursive:true,force:true});
 console.log(JSON.stringify(result));
}
