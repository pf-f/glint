// Launched with the installed Glint.exe in Electron's Node mode on the Windows test machine.
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: sleep } = require("node:timers/promises");
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const run = promisify(execFile);
const reportFile = path.join(__dirname, "windows-install.json");
const result = { date: new Date().toISOString(), host: os.hostname(), platform: process.platform,
  arch: process.arch, osRelease: os.release(), electron: process.versions.electron, checks: {} };
const version = process.env.GLINT_ACCEPTANCE_VERSION || "1.1.0";
assert.match(version, /^\d+\.\d+\.\d+$/);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
let child, socket, directory;
async function until(get, seconds = 35) {
  const limit = Date.now() + seconds * 1000;
  let last;
  do {
    try { const value = await get(); if (value) return value; } catch (e) { last = e; }
    await sleep(200);
  } while (Date.now() < limit);
  throw last || Error("Timed out waiting for " + get.name);
}
async function main() {
  assert.equal(process.platform, "win32"); assert.equal(process.arch, "x64");
  result.installedExecutable = await fs.realpath(process.execPath);
  assert.equal(result.installedExecutable.toLowerCase(),
    (await fs.realpath(path.join(__dirname, "Installed", "Glint.exe"))).toLowerCase());
  // Empty-session probes must run on the same volume as the installed Host's
  // member copies. The user TEMP directory may be on a different volume.
  env.GLINT_HOME = path.resolve(process.env.GLINT_ACCEPTANCE_STATE || path.join(__dirname, "acceptance-state"));
  await fs.mkdir(path.dirname(env.GLINT_HOME), {recursive:true});
  directory = await fs.mkdtemp(path.join(path.dirname(env.GLINT_HOME), "Glint-Win-"));
  const workspace = path.join(directory, "workspace");
  await fs.mkdir(workspace);
  result.installerSha256 = sha(await fs.readFile(path.join(__dirname, `Glint-Setup-${version}-x64.exe`)));
  const runtime = path.join(path.dirname(process.execPath), "resources", "runtime");
  result.installedAsarSha256 = sha(await require("original-fs").promises.readFile(path.join(runtime, "..", "app.asar")));
  const expectedAsar = await fs.readFile(path.join(__dirname, "expected-asar.txt"), "utf8")
    .catch(error => { if (error.code === "ENOENT") return null; throw error; });
  if (expectedAsar !== null) {
    assert.match(expectedAsar.trim(), /^[a-f0-9]{64}$/i);
    assert.equal(result.installedAsarSha256, expectedAsar.trim().toLowerCase());
  }
  const manifest = JSON.parse(await fs.readFile(path.join(runtime, "manifest.json")));
  result.runtimeBuildId = manifest.buildId;
  const expectedBuild = (await fs.readFile(path.join(__dirname, "expected-build.txt"), "utf8")).trim();
  assert.equal(result.runtimeBuildId, expectedBuild, "Installed Host build differs from the release");
  for (const [name, hash] of Object.entries(manifest.files))
    assert.equal(sha(await fs.readFile(path.join(runtime, name))), hash, name);
  result.checks.installedRuntimeFiles = Object.keys(manifest.files).length;
  // Simulate a GUI launch with a minimal PATH and the user's normal CLI configuration.
  for (const name of Object.keys(env)) if (name.toLowerCase() === "path") delete env[name];
  env.Path = path.join(process.env.SystemRoot, "System32");
  const portFile = path.join(env.GLINT_HOME, "desktop", "DevToolsActivePort");
  const previous = await fs.readFile(portFile, "utf8").catch(error => { if (error.code === "ENOENT") return null; throw error; });
  child = spawn(process.execPath, ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"], { env, stdio: "ignore" });
  child.on("error", () => {});
  const endpoint = await until(async () => {
    const published = await fs.readFile(portFile, "utf8");
    if (published === previous) return;
    const [port] = published.split(/\r?\n/);
    return (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()).find((v) => v.type === "page" && v.url.startsWith("file:"));
  });
  socket = new WebSocket(endpoint.webSocketDebuggerUrl);
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
  const pending = new Map(); let sequence = 0;
  socket.onmessage = ({data}) => {
    const m = JSON.parse(data); if (pending.has(m.id)) pending.get(m.id)(m);
  };
  async function protocol(method, params, timeoutMs=90000) {
    const id = ++sequence;
    const response = new Promise((ok, no) => {
      const timer = setTimeout(() => { pending.delete(id); no(Error("Renderer RPC timed out")); }, timeoutMs);
      pending.set(id, m => { pending.delete(id); clearTimeout(timer); ok(m); });
    });
    socket.send(JSON.stringify({id,method,params}));
    const message = await response;
    if (message.error || message.result?.exceptionDetails) throw Error(message.result?.exceptionDetails?.exception?.description || message.error?.message || "Renderer error");
    return message.result;
  }
  async function evaluate(expression, timeoutMs) { return (await protocol('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},timeoutMs)).result.value; }
  const rpc = (method, params={}) => evaluate("window.glint.rpc('local'," + JSON.stringify(method) + "," + JSON.stringify(params) + ")", method==="parallel.probe" || params.checkTaskSession ? 300000 : undefined);
  await until(() => evaluate("Boolean(window.glint && document.querySelector('#root')?.childElementCount)"));
  result.rendererTitle = await evaluate("document.title");
  const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  assert.ok(Number.isSafeInteger(child.pid));
  const titleCommand = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
    "$p = Get-Process -Id " + child.pid + "; " +
    "for ($i=0; $i -lt 30 -and !$p.MainWindowTitle; $i++) { Start-Sleep -Milliseconds 200; $p.Refresh() }; " +
    "[Console]::Write($p.MainWindowTitle)";
  result.windowsTitle = (await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", titleCommand],
    {encoding:"utf8", windowsHide:true, timeout:15000})).stdout.trim();
  assert.ok(result.windowsTitle, "The new installed desktop process did not expose a visible window title");
  result.checks.renderedWorkbench = true;
  assert.equal(await evaluate("window.glint.version()"), version);
  assert.equal(await evaluate("typeof window.require"), "undefined");
  result.checks.isolatedRenderer = true;
  const ping = await rpc("system.ping");
  assert.equal(ping.buildId, result.runtimeBuildId);
  assert.equal((await rpc("profile.list")).profiles.length, 3);
  result.checks.threeProfiles = true;
  result.providers = (await rpc("provider.list")).providers.map(p => ({ id:p.id, installed:p.installed, version:p.version }));
  assert.equal(result.providers.length, 3);
  if (process.env.GLINT_REQUIRE_WINDOWS_PROVIDERS === "all") {
    for (const id of ["codex", "antigravity", "opencode"]) {
      const provider = result.providers.find((item) => item.id === id);
      assert.ok(provider?.installed && provider.version, "Installed CLI not detected: " + id);
    }
    result.checks.threeInstalledProviders = true;
  }
  const login = await rpc("provider.loginEnvironment", {providerId:"codex"});
  assert.deepEqual(login.args, ["login"]);
  assert.notEqual(login.env.CODEX_HOME, path.join(env.GLINT_HOME, "provider-state", "codex"));
  result.checks.personalCodexLogin = true;
  let provider = process.env.GLINT_WINDOWS_ONLY_FREE === "1" ? "opencode" : "codex";
  let models;
  try {
    models = (await rpc("provider.listModels", { providerId: provider, forceRefresh: true })).models;
    if(provider === "opencode") models=models.filter(m=>m.verifiedFree===true && m.id.startsWith('opencode/'));
    if (!models?.length) throw Error("Empty verified model catalog");
  } catch (e) {
    if(provider === "opencode") throw e;
    result.codexDiagnostic = String(e.message).slice(0, 280);
    // The independent system/terminal tests can run on an explicitly free native model during enrollment.
    provider = "opencode";
    models = (await rpc("provider.listModels", { providerId: provider, forceRefresh: true })).models
      .filter(model => model.verifiedFree === true);
  }
  assert.ok(models?.length, "No verified model available");
  const chosen = models.find(v => v.id === "opencode/big-pickle") || models.find(v => v.isDefault) || models[0];
  const marker = "glint-win-" + crypto.randomUUID();
  const task = await rpc("task.create", {cwd:workspace, profileId:"general", providerId:provider,
    modelId:chosen.id, permissionMode:"workspace_auto", requestId:crypto.randomUUID(),
    initialPrompt:"Reply with exactly this string, without using any tools: " + marker});
  const open = await until(async () => {
    const r=await rpc("task.open",{taskId:task.task.id,limit:500});
    if(r.pendingApprovals.length)throw Error("Unexpected tool request in text-only fixture");
    return ["completed","failed","interrupted","no_output","status_uncertain"].includes(r.segments.at(-1)?.status) && r;
  },300);
  assert.equal(open.segments.at(-1).status,"completed");
  assert.ok(open.events.some(e=>e.type==="agent.message" && e.payload?.text?.includes(marker)));
  result.checks.textTask = {provider, taskId:task.task.id, segmentId:task.segment.id, model:open.segments[0].modelId};
  const segment = open.segments.at(-1), events = open.events.filter(e=>e.segmentId===segment.id);
  result.checks.delivery = {dispatches:events.filter(e=>e.type==='delivery.dispatching').length,received:events.filter(e=>e.type==='delivery.received').length,vendorSessionId:segment.vendorSessionId,verifiedFree:chosen.verifiedFree===true};
  assert.equal(result.checks.delivery.dispatches,1);assert.equal(result.checks.delivery.received,1);assert.ok(segment.vendorSessionId);
  const term = await rpc("terminal.open",{taskId:task.task.id,cols:90,rows:20});
  const terminalMarker = "GLINT_PTY_" + crypto.randomBytes(5).toString("hex");
  await rpc("terminal.write",{terminalId:term.terminalId,data:"echo " + terminalMarker + "> glint-pty.txt\r"});
  assert.equal((await until(()=>fs.readFile(path.join(workspace,"glint-pty.txt"),"utf8"))).trim(), terminalMarker);
  await rpc("terminal.close",{terminalId:term.terminalId});
  result.checks.windowsConPty = true;
  result.checks.codexTextVerified = provider === "codex";
  if(process.env.GLINT_WINDOWS_PARALLEL==="1") {
    const outcomes=[];
    const protectionMode=process.env.GLINT_WINDOWS_PARALLEL_PROTECTION || "strict";
    if (protectionMode === "trusted") {
      const exact = models.find(m => m.verifiedFree === true && m.id.startsWith("opencode/"));
      assert.ok(exact, "A currently verified-free model is needed for Windows probes");
      result.checks.compatibility = [];
      if (version === "1.4.0") {
        result.checks.singleTaskSessions = [];
        for (const locked of [false, true]) {
          const cwd = await fs.mkdtemp(path.join(path.dirname(workspace), "glint-single-check-"));
          if (locked) {
            await fs.mkdir(path.join(cwd, "locked"));
            await rpc("fs.setProtectedPaths", {cwd, protectedPaths:["locked"]});
          }
          const response = await rpc("provider.listModels", {providerId:"opencode", modelId:exact.id, cwd,
            forceRefresh:true, checkTaskSession:true, permissionMode:"workspace_auto"});
          const sample = response.taskSession;
          assert.equal(sample.locked, locked);
          assert.equal(sample.modelDispatches, 0);
          result.checks.singleTaskSessions.push(sample);
          await fs.writeFile(reportFile, JSON.stringify(result, null, 2) + "\n");
        }
      }
      for (const protection of ["trusted", "strict"]) {
        if (protection === "trusted") {
          await rpc("parallel.setProjectPolicy", {taskId:task.task.id, protection, requestId:crypto.randomUUID()});
        }
        for (const mode of ["review", "write"]) {
          const query={taskId:task.task.id,providerId:"opencode",modelId:exact.id,mode,protection,forceRefresh:true};
          try {
            const probe=await rpc("parallel.probe",query);
            assert.equal(probe.providerId,query.providerId);
            assert.equal(probe.protection,protection);
            assert.equal(probe.mode,mode);
            assert.equal(probe.modelDispatches,0);
            assert.ok(probe.checkedAt);
            if(probe.state==="ready") assert.equal(probe.modelId,exact.id);
            result.checks.compatibility.push(probe);
          } catch(error) {
            result.checks.compatibility.push({providerId:query.providerId,mode,protection,state:"unverified",reason:String(error.message).slice(0,280)});
          }
          await fs.writeFile(reportFile,JSON.stringify(result,null,2)+"\n");
        }
      }
    }
    for (const mode of ['review','write']) {
      const check=await require('./verify-windows-parallel.cjs').verifyWindowsParallel({rpc,evaluate,protocol,directory:workspace,sourceTaskId:task.task.id,models,mode,protectionMode,receipt:path.join(__dirname,'receipts','windows-parallel-'+mode+'.json')});
      outcomes.push({mode,passed:check.passed,groupId:check.groupId || null,error:check.error || null});
    }
    result.checks.parallel=outcomes;
    assert.ok(outcomes.every(c=>c.passed),JSON.stringify(outcomes));
    if(result.checks.compatibility) {
      const assessed=result.checks.compatibility.every(probe=>
        (probe.state==="ready" && probe.stage==="session") ||
        (probe.protection==="strict" && probe.state==="blocked" && probe.stage==="session" && probe.errorCode==="ERR_PROVIDER_NETWORK"));
      assert.ok(assessed,"An empty-session probe remains unverified; inspect compatibility alongside the independent live results.");
    }
  }
}
main().then(()=>{ result.passed=true; }).catch(e=>{
  result.passed=false; result.error=String(e.message).slice(0,500); process.exitCode=1;
}).finally(async()=>{
  socket?.close();
  if(child?.pid) child.kill();
  if (env.GLINT_HOME && directory) {
    try {
      const dbLock=JSON.parse(await fs.readFile(path.join(env.GLINT_HOME,"state","daemon.lock"),"utf8"));
      const key=(await fs.readFile(path.join(env.GLINT_HOME,"state","auth-token"),"utf8")).trim();
      const ws=new WebSocket("ws://127.0.0.1:"+dbLock.port+"/rpc");
      try {
        await new Promise((ok,no)=>{
          const timer=setTimeout(()=>no(Error("Dedicated Host shutdown timed out")),10000);
          const helloId=crypto.randomUUID(), shutdownId=crypto.randomUUID();
          let pingId;
          const send=(id,method,params)=>ws.send(JSON.stringify({jsonrpc:"2.0",id,method,params}));
          const checkIdle=()=>{
            if(ws.readyState!==WebSocket.OPEN)return;
            pingId=crypto.randomUUID(); send(pingId,"system.ping",{});
          };
          ws.onopen=()=>send(helloId,"system.hello",{token:key});
          ws.onmessage=({data})=>{
            const reply=JSON.parse(data);
            if(reply.id===helloId){
              if(!dbLock.instanceId || reply.result?.instanceId!==dbLock.instanceId){
                clearTimeout(timer); no(Error("Dedicated Host identity mismatch")); return;
              }
              checkIdle(); return;
            }
            if(pingId && reply.id===pingId){
              const state=reply.result;
              if(!state || state.instanceId!==dbLock.instanceId){
                clearTimeout(timer); no(Error("Dedicated Host ping identity mismatch")); return;
              }
              result.cleanupProbe={instanceId:state.instanceId,activeTasksCount:state.activeTasksCount,openTerminalsCount:state.openTerminalsCount};
              if(state.activeTasksCount===0 && state.openTerminalsCount===0){
                send(shutdownId,"system.shutdown",{stopRunningTasks:false});
              }else setTimeout(checkIdle,125);
              return;
            }
            if(reply.id===shutdownId){
              clearTimeout(timer);
              if(reply.result?.accepted===true) ok();
              else no(Error("Dedicated Host declined shutdown"));
            }
          };
          ws.onerror=()=>{clearTimeout(timer); no(Error("Dedicated Host shutdown connection failed"));};
        });
      } finally { ws.close(); }
      await until(()=>fs.stat(path.join(env.GLINT_HOME,"state","daemon.lock")).then(()=>false,e=>{
        if(e.code==="ENOENT")return true; throw e;
      }),10);
      result.checks.dedicatedHostStopped=true;
    }catch (e) {
      if (e.code!=="ENOENT") {
        result.passed=false; result.cleanupError=e.message; process.exitCode=1;
      }
    }
  }
  await fs.writeFile(reportFile,JSON.stringify(result,null,2)+"\n");
  process.stdout.write(JSON.stringify(result)+"\n",()=>process.exit(process.exitCode || 0));
}).catch(e=>{console.error(e.message);process.exit(1);});
