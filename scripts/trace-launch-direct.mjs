// Time a normal signed executable launch without the Electron automation debugger.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [destination, ...bundles] = process.argv.slice(2);
if (!destination || !bundles.length) throw Error("Pass report and signed Glint.app bundle paths");
const root = await mkdtemp(path.join(os.tmpdir(), "glint-direct-launch-"));
const samples = [];
const timeout = 240000;
const macBackground = process.env.GLINT_LAUNCH_BACKGROUND === "1";
const launchServices = macBackground || process.env.GLINT_LAUNCH_SERVICES === "1";
const coldRuns = Number(process.env.GLINT_DIRECT_COLD || 1);
const warmRuns = Number(process.env.GLINT_DIRECT_WARM || 1);
const alive = pid => {try{process.kill(pid,0);return true;}catch{return false;}};
const ownedPid = (app, marker) => {
  const rows = execFileSync("/bin/ps",["-axo","pid=,comm=,args="],{encoding:"utf8",maxBuffer:8*1024*1024}).split("\n");
  const exec = path.join(app,"Contents/MacOS/Glint");
  const matched = rows.filter(line => line.includes(marker) && line.includes(exec) && !line.includes("/usr/bin/open") && !line.includes("--type="));
  if(matched.length > 1)throw Error("Ambiguous private Glint process identity");
  return matched.length ? Number(matched[0].trim().split(/\s+/)[0]) : null;
};
const hash = value => createHash("sha256").update(value).digest("hex");

async function findPage(origin, app, child) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const targets = await fetch(origin + "/json/list", {signal:AbortSignal.timeout(4000)}).then(r => r.json()).catch(() => []);
    const page = targets.find(t => t.type === "page" && t.url.startsWith("file:") && fileURLToPath(t.url).startsWith(app + path.sep));
    if (page) return page;
    await sleep(20);
  }
  throw Error("Private Glint page target did not start");
}

async function attach(url) {
  const socket = new WebSocket(url, { handshakeTimeout:timeout });
  await once(socket, "open");
  let next = 0;
  const pending = new Map();
  socket.on("message", data => {
    const { id, result, error } = JSON.parse(data);
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (error) entry.reject(Error(error.message));
    else entry.resolve(result);
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error("Private DevTools socket closed"));
    }
    pending.clear();
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => {pending.delete(id);reject(Error(method + " timed out"));}, timeout);
    pending.set(id,{resolve,reject,timer});
    socket.send(JSON.stringify({id,method,params}));
  });
  const evaluate = async expression => {
    const reply = await send("Runtime.evaluate", { expression, awaitPromise:true, returnByValue:true });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || "Renderer evaluation failed");
    return reply.result.value;
  };
  return {socket,send,evaluate};
}

async function stopHost(home) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const raw = await readFile(path.join(home, "state/daemon.lock"),"utf8").catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!raw) return;
    const lock = JSON.parse(raw);
    const connection = new HostConnection(lock.port, lock.port, () => {}, () => {});
    try {
      await connection.hello((await readFile(path.join(home,"state/auth-token"),"utf8")).trim());
      await connection.call("system.shutdown", {stopRunningTasks:false});
    } catch (error) { if(attempt === 3) throw error; }
    finally {connection.close();}
    for (let i = 0; i < 50; i++) {
      if (!await readFile(path.join(home,"state/daemon.lock")).then(()=>true).catch(e => e.code !== "ENOENT")) return;
      await sleep(100);
    }
  }
  throw Error("Private trace Host did not stop");
}

async function measure(app, home, mode) {
  const {buildId} = JSON.parse(await readFile(path.join(app,"Contents/Resources/runtime/manifest.json"),"utf8"));
  const asarSha256 = hash(await readFile(path.join(app,"Contents/Resources/app.asar")));
  const env = {...process.env, GLINT_HOME:home};
  delete env.ELECTRON_RUN_AS_NODE;
  const start = Date.now();
  const result = {app,buildId,asarSha256,mode,at:new Date(start).toISOString(),load1:os.loadavg()[0]};
  const marker = "--glint-run=" + path.basename(root) + "-" + String(start);
  const flags = ["--remote-debugging-address=127.0.0.1","--remote-debugging-port=0",marker];
  const stderrFile = path.join(home,"devtools-"+start+".log");
  const child = launchServices
    ? spawn("/usr/bin/open",[...(macBackground?["-g"]:[]),"-n","-W","-a",app,"--env","GLINT_HOME="+home,"--stderr",stderrFile,"--args",...flags],{env,stdio:"ignore"})
    : spawn(path.join(app,"Contents/MacOS/Glint"),flags,{env,stdio:["ignore","ignore","pipe"]});
  const exited = once(child,"exit");
  let client, pid = launchServices ? null : child.pid;
  try {
    let browser;
    if (launchServices) {
      const deadline = start + timeout;
      while(Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        const stderr = await readFile(stderrFile,"utf8").catch(()=>"");
        const port = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1];
        if(port){browser="http://127.0.0.1:"+port;break;}
        await sleep(15);
      }
      if(!browser)throw Error("LaunchServices Glint did not publish private DevTools port");
    } else {
      browser = await new Promise((resolve,reject) => {
        let buffer = "";
        const finish = (fn,value) => {clearTimeout(timer);child.stderr.off("data",onData);child.off("exit",onExit);fn(value);};
        const onExit = () => finish(reject,Error("Private Glint exited before DevTools startup"));
        const onData = data => {
          buffer = (buffer + data.toString()).slice(-10000);
          const match = buffer.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
          if (match) finish(resolve,"http://127.0.0.1:" + match[1]);
        };
        const timer = setTimeout(() => finish(reject,Error("Private Glint DevTools did not start")),timeout);
        child.stderr.on("data",onData);child.once("exit",onExit);
      });
    }
    result.browserEndpointMs = Date.now() - start;
    const page = await findPage(browser, app, child);
    result.pageTargetMs = Date.now() - start;
    client = await attach(page.webSocketDebuggerUrl);
    // DevTools can advertise the final file URL while replacing its initial
    // blank execution context. Reattach only the two observations that precede
    // typing; input is sent exactly once and a real browser/Host error stays visible.
    async function observeFirstDocument(stage, expression) {
      for (let attempt = 0; ; attempt++) {
        try { return await client.evaluate(expression); }
        catch (error) {
          if (attempt >= 2 || !/execution context was destroyed|cannot find context with specified id/i.test(error.message))
            throw error;
          (result.initialNavigationRetries ||= []).push({stage, ms: Date.now() - start});
          await sleep(15);
        }
      }
    }
    const host = observeFirstDocument("host-ping", '(async()=>{while(!window.glint?.rpc)await new Promise(r=>setTimeout(r,10));await window.glint.rpc("local","system.ping",{});return Date.now();})()');
    const observedHost=host.then(time=>({time}),error=>({error:error.message}));
    const fieldReady = await observeFirstDocument("find-editor", '('+(async () => {
      while (true) {
        const field=document.querySelector("textarea"), box=field?.getBoundingClientRect();
        if(field && !field.disabled && !field.readOnly && box.width>0 && box.height>0 &&
          getComputedStyle(field).visibility==="visible" &&
          document.elementFromPoint(box.left+box.width/2,box.top+box.height/2)===field) {
          field.focus();field.select();
          window.__glintMeasurementFrame=new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(Date.now()))));
          return Date.now();
        }
        await new Promise(done=>setTimeout(done,10));
      }
    }).toString()+')()');
    result.fieldReadyMs = fieldReady - start;
    await client.send("Input.insertText",{text:"Glint direct launch timing"});
    assert.equal(await client.evaluate('document.querySelector("textarea").value'),"Glint direct launch timing");
    result.inputMs = Date.now() - start;
    await client.evaluate('document.querySelector("textarea").select()');
    await client.send("Input.dispatchKeyEvent", {type:"keyDown",key:"Backspace",code:"Backspace",windowsVirtualKeyCode:8});
    await client.send("Input.dispatchKeyEvent", {type:"keyUp",key:"Backspace",code:"Backspace",windowsVirtualKeyCode:8});
    assert.equal(await client.evaluate('document.querySelector("textarea").value'),"");
    const initialPing=await observedHost;
    if(initialPing.time)result.hostMs=initialPing.time-start;
    else {
      result.hostInitialError=initialPing.error;
      if(process.env.GLINT_DIAG_PARTIAL_HOST!=="1")throw Error(initialPing.error);
      try {result.hostRetryMs=await client.evaluate('(async()=>{await window.glint.rpc("local","system.ping",{});return Date.now();})()')-start;}
      catch(error){result.hostRetryError=error.message;}
    }
    result.draftPaintOpportunityMs=await client.evaluate("window.__glintMeasurementFrame")-start;
    const trace = await client.evaluate('('+ (async () => {
      while (!performance.getEntriesByName("first-contentful-paint").length) await new Promise(r => setTimeout(r,10));
      const n=performance.getEntriesByType("navigation")[0], f=performance.getEntriesByName("first-contentful-paint")[0];
      const localResources = performance.getEntriesByType("resource")
        .filter(entry => entry.name.startsWith("file:"))
        .map(entry => ({
          file: new URL(entry.name).pathname.split("/").at(-1),
          type: entry.initiatorType,
          startMs: Math.round(entry.startTime),
          responseEndMs: Math.round(entry.responseEnd),
        }));
      const startupMarks = Object.fromEntries(performance.getEntriesByType("mark").filter(e => e.name.startsWith("glint:")).map(e => [e.name,Math.round(e.startTime)]));
      return {origin:performance.timeOrigin,responseStart:n.responseStart,responseEnd:n.responseEnd,domInteractive:n.domInteractive,domLoaded:n.domContentLoadedEventEnd,load:n.loadEventEnd,fcp:f.startTime,localResources,startupMarks,arch:typeof window.glint.desktopInfo==="function" ? await window.glint.desktopInfo():null};
    }).toString()+')()');
    result.navigationOriginMs = Math.round(trace.origin - start);
    for (const k of ["responseStart","responseEnd","domInteractive","domLoaded","load","fcp"]) result[k+"InNavigationMs"] = Math.round(trace[k]);
    result.firstPaintMs = Math.round(trace.origin + trace.fcp - start);
    result.localResources = trace.localResources;
    result.rendererMarks = trace.startupMarks;
    result.desktopInfo = trace.arch;
  } catch(error) {result.error=error.message;process.exitCode=1;}
  finally {
    client?.socket.close();
    if(launchServices) {
      pid = ownedPid(app, marker);
      if(pid && alive(pid))process.kill(pid,"SIGTERM");
    } else if(child.exitCode===null && child.signalCode===null)child.kill("SIGTERM");
    await exited;
    result.testProcessId=pid;
    result.closedAt=new Date().toISOString();
    samples.push(result);
    await writeFile(destination,JSON.stringify({launcher:launchServices?(macBackground?"macOS open -g -n":"macOS open -n"):"direct executable",method:"New instance of the named signed bundle; each app uses a distinct empty Glint home. Observe Chromium navigation, FCP, native text insertion and private Host ping over the process's loopback DevTools port, with no Electron main-process debugger. Each warm launch retains only the preceding private Host for that bundle.",samples},null,2)+"\n");
    console.log(result.mode, result.app, result.firstPaintMs, result.inputMs, result.hostMs, result.error || "");
  }
}

try {
  const keys=[...bundles.keys()];
  for(let round=0;round<coldRuns + warmRuns;round++){
    const order=round%2===0?keys:[...keys].reverse();
    for(const which of order){
      const home=path.join(root,String(which));await mkdir(home,{recursive:true});
      await measure(path.resolve(bundles[which]),home,round<coldRuns?"cold":"warm");
      if(round<coldRuns-1)await stopHost(home);
      if(process.exitCode)throw Error("Private direct measurement incomplete; see saved report");
    }
  }
} finally {
  for(const which of bundles.keys()){
    const home=path.join(root,String(which));
    const late=samples.some(s=>s.app===path.resolve(bundles[which]) && s.hostInitialError && s.hostRetryError);
    if(late){
      // Rosetta can start an already-launched detached Host after the app times out.
      const lock=path.join(home,"state/daemon.lock");
      for(let n=0;n<120;n++){
        if(await readFile(lock).then(()=>true).catch(e=>e.code!=="ENOENT"))break;
        await sleep(500);
      }
    }
    await stopHost(home);
  }
  await rm(root,{force:true,recursive:true});
}
