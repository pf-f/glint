import { _electron as electron } from "@playwright/test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";

const [binary, destination, coldCount = "10", warmCount = "20"] = process.argv.slice(2);
if (!binary || !destination) throw Error("Pass packaged executable and results JSON path");
const directory = await mkdtemp(path.join(os.tmpdir(), "glint-launch-"));
const samples = [];
let uncertainHostStartup = false;
const launchTimeout = Number(process.env.GLINT_LAUNCH_TIMEOUT_MS || 120000);
const env = { ...process.env, GLINT_HOME: directory };
delete env.ELECTRON_RUN_AS_NODE;
const summarize = () => Object.fromEntries(["cold", "warm"].map(mode => {
  const rows = samples.filter(s => s.mode === mode);
  return [mode, Object.fromEntries(["firstPaintMs", "inputMs", "hostMs"].map(key => {
    const values = rows.map(s => s[key]).filter(Number.isFinite).sort((a, b) => a - b);
    return [key, { count: values.length, p50: values[Math.ceil(values.length / 2) - 1],
      p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1) }];
  }))];
}));
async function save() {
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, JSON.stringify({ binary, method: "Electron process launch under Playwright; cold stops idle Host, warm retains Host; OS file caches retained; input measures a real draft edit.", samples, summary: summarize() }, null, 2));
}
async function measure(mode, stopHost) {
  const start = Date.now(), load1 = os.loadavg()[0];
  const app = await electron.launch({ executablePath: path.resolve(binary), args: [], env, timeout: launchTimeout });
  const child = app.process();
  try {
    const page = await app.firstWindow({ timeout: launchTimeout });
    const host = page.evaluate(async () => {
      while (!window.glint?.rpc) await new Promise(r => setTimeout(r, 5));
      await window.glint.rpc("local", "system.ping", {});
      return Date.now();
    }).then(timestamp => ({timestamp}), error => ({error:error.message}));
    const input = page.locator("textarea").first();
    await input.fill("Glint launch measurement", { timeout: launchTimeout });
    if (await input.inputValue() !== "Glint launch measurement") throw Error("Draft input failed");
    const inputMs = Date.now() - start;
    await input.fill("");
    const hostObservation = await host;
    const hostMs = hostObservation.timestamp ? hostObservation.timestamp-start : null;
    if(hostObservation.error)uncertainHostStartup=true;
    await page.waitForFunction(() => performance.getEntriesByName("first-contentful-paint").length, undefined, { timeout: launchTimeout });
    const paint = await page.evaluate(() => performance.timeOrigin + performance.getEntriesByName("first-contentful-paint")[0].startTime);
    const marks = await page.evaluate(async () => (await window.glint.desktopInfo()).launchClock);
    const stages = marks && Object.fromEntries(Object.entries(marks).map(([key, timestamp]) => [key, timestamp - start]));
    samples.push({ mode, at:new Date(start).toISOString(), load1, stages, firstPaintMs: Math.round(paint - start), inputMs, hostMs, ...(hostObservation.error ? {hostError:hostObservation.error} : {}) });
    await save();
    if(hostObservation.error)throw Error("Private Host ping failed: "+hostObservation.error);
    if (stopHost) {
      // Finish the measured client first: a translated renderer can otherwise
      // keep its Host busy while the independent cleanup channel negotiates.
      await app.close();
      await stopPrivateHost();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) await app.close();
  }
}
async function stopPrivateHost() {
  const { HostConnection } = await import("../packages/daemon/src/transport.ts");
  const lockPath = path.join(directory, "state/daemon.lock");
  let error;
  for (let attempt = 0; attempt < 4; attempt++) {
    const lock = await readFile(lockPath, "utf8").catch(cause => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    });
    if (!lock) return;
    const {port} = JSON.parse(lock);
    const token = (await readFile(path.join(directory, "state/auth-token"), "utf8")).trim();
    const connection = new HostConnection(port, port, () => {}, () => {});
    try {
      await connection.hello(token);
      await connection.call("system.shutdown", {stopRunningTasks:false});
      for (let i = 0; i < 100; i++) {
        try { await readFile(lockPath); }
        catch (cause) { if (cause.code === "ENOENT") return; throw cause; }
        await sleep(50);
      }
    } catch (cause) { error = cause; }
    finally { connection.close(); }
    // The listener closes before the idle daemon removes its lock on disk.
    // Do not exhaust every connection retry in that small teardown interval.
    for (let i = 0; i < 20; i++) {
      try { await readFile(lockPath); }
      catch (cause) { if (cause.code === "ENOENT") return; throw cause; }
      await sleep(100);
    }
  }
  try { await readFile(lockPath); }
  catch (cause) { if (cause.code === "ENOENT") return; throw cause; }
  throw error || Error("Private benchmark Host did not stop");
}
const cold = Number(coldCount), warm = Number(warmCount);
async function runSample(mode, stopHost) {
  if (process.env.GLINT_ORDERED_LAUNCH !== "1") return measure(mode, stopHost);
  if (!process.send) throw Error("Ordered measurement requires its coordinating process");
  const permit = once(process, "message");
  process.send({ state: "waiting", index: samples.length, mode });
  const [message] = await permit;
  if (message !== "launch") throw Error("Ordered measurement canceled before starting a window");
  await measure(mode, stopHost);
}
try {
  for (let i = 0; i < cold; i++) await runSample("cold", i < cold - 1 || warm === 0);
  for (let i = 0; i < warm; i++) await runSample("warm", i === warm - 1);
  console.log(JSON.stringify(summarize()));
} finally {
  if(uncertainHostStartup){
    // A translated Host can publish its lock after the renderer times out.
    const lock=path.join(directory,"state/daemon.lock");
    for(let n=0;n<120;n++){
      if(await readFile(lock).then(()=>true).catch(e=>e.code!=="ENOENT"))break;
      await sleep(250);
    }
  }
  await stopPrivateHost();
  await rm(directory, { force:true, recursive:true });
}
