import { _electron as electron } from "@playwright/test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  realpath,
  stat,
  rm,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import WebSocket from "ws";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const binary =
  process.argv[2] ||
  path.join(root, "release", JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version,
    "mac-arm64/Glint.app/Contents/MacOS/Glint");
const temp = await mkdtemp(path.join(os.tmpdir(), "glint-ui-smoke-")),
  data = path.join(temp, "state"),
  work = path.join(temp, "work");
await mkdir(work);
const evidence = path.resolve(process.env.GLINT_EVIDENCE_DIR || path.join(root, "docs/evidence"));
await mkdir(evidence, { recursive: true });
const env = {
  ...process.env,
  GLINT_HOME: data,
  GLINT_DEMO_HOME: path.join(temp, "demo"),
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
};
delete env.ELECTRON_RUN_AS_NODE;
const results = {
  binary: path.basename(binary),
  loadedFrom: process.env.GLINT_SMOKE_SOURCE || "packaged app",
  launchFromDisk: true,
  limitedPath: env.PATH,
  screens: [],
  checks: [],
  hostReadiness: [],
  date: new Date().toISOString(),
};
let smokePassed = false;
async function checkpoint(stage) {
  await writeFile(
    path.join(evidence, "mac-desktop-progress.json"),
    JSON.stringify({ ...results, stage, timestamp: new Date().toISOString() }, null, 2) + "\n",
  );
  console.log("Packaged window check", stage);
}
let desktop;
async function closeTestWindow(app) {
  if (!app) return [];
  const child = app.process();
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  const closing = app.close().catch(() => {});
  let timer;
  await Promise.race([closing, new Promise(resolve => { timer = setTimeout(resolve, 30000); })]);
  clearTimeout(timer);
  const signals = [];
  const commands = new Set([binary, await realpath(binary)].map(
    b => b + " --inspect=0 --remote-debugging-port=0"
  ));
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (closed()) break;
    let row;
    try {
      row = execFileSync("/bin/ps", ["-ww", "-p", String(child.pid), "-o", "ppid=,command="],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch (error) {
      if (error.status === 1) break;
      throw error;
    }
    const match = row.match(/^(\d+)\s+(.+)$/);
    assert(match && Number(match[1]) === process.pid && commands.has(match[2]),
      "The closing window no longer matches this smoke process and packaged executable.");
    if (child.kill(signal)) signals.push({ pid: child.pid, signal });
    const deadline = Date.now() + 5000;
    while (!closed() && Date.now() < deadline) await pause(100);
  }
  assert(closed(), "The final Playwright window failed to exit.");
  return signals;
}
async function closeTestReplay() {
  const marker = "--glint-replay-home=" + env.GLINT_DEMO_HOME;
  const expected = new Set([binary, await realpath(binary)].map(b => b + " " + marker));
  const owned = () => {
    const rows = execFileSync("/bin/ps", ["-ww", "-axo", "pid=,command="], { encoding: "utf8" });
    return rows.split("\n").flatMap(row => {
      const parsed = row.trim().match(/^(\d+)\s+(.+)$/);
      return parsed && expected.has(parsed[2]) ? [Number(parsed[1])] : [];
    });
  };
  const signals = [];
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const pids = owned();
    if (!pids.length) break;
    for (const pid of pids) {
      if (!owned().includes(pid)) continue;
      try {
        process.kill(pid, signal);
        signals.push({ pid, signal });
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && owned().length) await pause(150);
  }
  assert.deepEqual(owned(), [], "The private smoke replay is still running.");
  return signals;
}
const start = async () => {
  desktop = await electron.launch({
    executablePath: binary,
    env,
    args: [],
    timeout: 120000,
  });
  const page = await desktop.firstWindow({ timeout: 90000 });
  page.setDefaultTimeout(120000);
  page.on("pageerror", (e) => console.error("Renderer error", e.message));
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text());
  });
  await page.waitForFunction(
    () =>
      window.glint?.rpc &&
      document.querySelector("#root")?.childElementCount > 0,
    {},
    { timeout: 30000 },
  );
  return page;
};
try {
  let page = await start();
  const rpc = (method, params = {}) =>
    page.evaluate(
      async ([m, p]) => window.glint.rpc("local", m, p),
      [method, params],
    );
  async function awaitHost(phase,method) {
    assert(["host.list","system.ping","provider.list","profile.list","settings.get"].includes(method));
    const started=Date.now(),deadline=started+180000;
    const lock=path.join(data,"state/daemon.lock");
    let attempts=0;const errors=[];
    while(Date.now()<deadline){
      const ready=await stat(lock).then(s=>s.isFile()).catch(e=>{
        if(e.code==="ENOENT")return false;
        throw e;
      });
      if(!ready){await pause(300);continue;}
      attempts++;
      try{
        const value=await rpc(method);
        results.hostReadiness.push({phase,method,waitMs:Date.now()-started,rpcAttempts:attempts,transientErrors:errors});
        await checkpoint(phase + " " + method);
        return value;
      }catch(e){
        const code=String(e.message).match(/\b(ERR_HOST_DISCONNECTED|ERR_LOCAL_HOST_STARTUP|ECONNREFUSED)\b/)?.[1];
        if(!code)throw e;
        errors.push(code);await pause(500);
      }
    }
    throw Error("The "+phase+" Host was not ready after "+(Date.now()-started)+" ms; "+attempts+" read attempts; "+errors.join(","));
  }
  const hosts = await awaitHost("initial","host.list");
  assert.equal(hosts.hosts[0].id, "local");
  results.checks.push("Host RPC from packaged window");
  await page.screenshot({ path: path.join(evidence, "mac-workbench.png") });
  results.screens.push("mac-workbench.png");
  const diag = await awaitHost("diagnostics","provider.list");
  results.providers = diag.providers.map((d) => ({
    id: d.id,
    installed: d.installed,
    version: d.version,
  }));
  assert.equal(results.providers.length, 3);
  const profiles = await awaitHost("profiles","profile.list");
  assert.equal(profiles.profiles.length, 3);
  results.checks.push("three built-in profiles");
  const info = await awaitHost("before settings","system.ping");
  await rpc("settings.update", { values: { fontSize: "16" } });
  await page
    .getByRole("button", { name: /设置|Settings/ })
    .first()
    .click();
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(evidence, "mac-settings.png") });
  results.screens.push("mac-settings.png");
  await checkpoint("settings screenshot and write verified");
  await page.keyboard.press("Escape");
  await desktop.close();
  desktop = undefined;
  page = await start();
  const p2 = await awaitHost("relaunch","system.ping");
  assert.equal(info.instanceId, p2.instanceId);
  assert.equal((await awaitHost("saved settings","settings.get")).settings.fontSize, "16");
  results.checks.push(
    "complete app quit and relaunch, same Host instance and saved settings",
  );
  await page.setViewportSize({ width: 960, height: 620 });
  await page.screenshot({ path: path.join(evidence, "mac-compact.png") });
  results.screens.push("mac-compact.png");
  await checkpoint("window reopened and compact screenshot captured");
  await desktop.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu().getMenuItemById("recorded-relay");
    if (!menu) throw Error("Missing demo menu");
    menu.click();
  });
  const demoData = env.GLINT_DEMO_HOME;
  for (let n = 0; n < 2400; n++) {
    if (await stat(path.join(demoData, "state/daemon.lock")).catch(() => null))
      break;
    await pause(100);
  }
  const demoDb = new DatabaseSync(path.join(demoData, "state/host.sqlite"), {
    readOnly: true,
  });
  try {
    assert.deepEqual(
      { ...demoDb.prepare("SELECT count(*) n FROM tasks").get() },
      { n: 1 },
    );
    assert.equal(
      demoDb.prepare("SELECT id FROM tasks").get().id,
      demoDb.prepare("SELECT value FROM metadata WHERE key='replayTaskId'").get().value,
    );
    assert.equal(demoDb.prepare("SELECT count(*) n FROM segments").get().n, 4);
    assert.equal(demoDb.prepare("SELECT count(*) n FROM handoffs WHERE state='delivered'").get().n, 3);
  } finally {
    demoDb.close();
  }
  assert.equal(
    (await readFile(path.join(demoData, "workspace/counts.tsv"), "utf8"))
      .trim()
      .split("\n").length,
    4,
  );
  results.checks.push(
    "native application menu launched a synthetic four-segment example in a separate Host",
  );

  await checkpoint("native menu and four-segment demo verified");
  console.log(JSON.stringify(results, null, 2));
  await writeFile(
    path.join(evidence, "mac-desktop-smoke.json"),
    JSON.stringify(results, null, 2) + "\n",
  );
  smokePassed = true;
} finally {
  let finalWindowSignals, finalWindowError, replaySignals, replayError;
  try { finalWindowSignals = await closeTestWindow(desktop); } catch (error) { finalWindowError = error; }
  try { replaySignals = await closeTestReplay(); } catch (error) { replayError = error; }
  for (const dir of [data, env.GLINT_DEMO_HOME])
    try {
      const info = JSON.parse(
        await readFile(path.join(dir, "state/daemon.lock"), "utf8"),
      );
      const token = await readFile(path.join(dir, "state/auth-token"), "utf8");
      const ws = new WebSocket("ws://127.0.0.1:" + info.port + "/rpc");
      await new Promise((res) => {
        const t = setTimeout(() => {
          ws.terminate();
          res();
        }, 15000);
        ws.on("error", () => {
          clearTimeout(t);
          res();
        });
        ws.on("open", () =>
          ws.send(
            JSON.stringify({
              id: "s",
              jsonrpc: "2.0",
              method: "system.hello",
              params: { token: token.trim() },
            }),
          ),
        );
        ws.on("message", (v) => {
          const m = JSON.parse(v);
          if (m.id === "s")
            ws.send(
              JSON.stringify({
                id: "end",
                jsonrpc: "2.0",
                method: "system.shutdown",
                params: { stopRunningTasks: true },
              }),
            );
          else if (m.id === "end") {
            ws.close();
            clearTimeout(t);
            res();
          }
        });
      });
    } catch {}
  if (finalWindowError || replayError) throw finalWindowError || replayError;
  if (smokePassed) {
    const alive = async () => Promise.all([data, env.GLINT_DEMO_HOME].map(dir =>
      stat(path.join(dir, "state/daemon.lock")).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      })
    ));
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && (await alive()).some(Boolean)) await pause(150);
    assert.deepEqual(await alive(), [false, false], "Private smoke Hosts still hold their locks.");
    await rm(temp, { recursive: true, force: true, maxRetries: 2 });
    await assert.rejects(stat(temp), { code: "ENOENT" });
    await writeFile(path.join(evidence, "mac-desktop-cleanup.json"), JSON.stringify({
      finalWindowSignals, finalWindowExited: true, replaySignals, replayExited: true,
      privateHostLocksReleased: true, temporaryDirectoryRemoved: true,
    }, null, 2) + "\n");
  }
}
