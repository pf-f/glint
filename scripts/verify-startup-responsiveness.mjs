import { _electron as electron } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [binary, destination] = process.argv.slice(2);
if (process.platform !== "darwin" || !binary || !destination) throw Error("Pass macOS app binary and report JSON");
const executable = path.resolve(binary);
const runtime = path.resolve(path.dirname(executable), "../Resources/runtime");
const data = await mkdtemp(path.join(os.tmpdir(), "glint-suspended-host-"));
const env = { ...process.env, GLINT_HOME: data, GLINT_RUNTIME_DIR: runtime };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(executable, [path.join(runtime, "daemon.cjs")], { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "ignore" });
let app, peer, frozen = false;
try {
  let lock;
  for (let n = 0; n < 300 && !lock; n++) {
    try { lock = JSON.parse(await readFile(path.join(data, "state/daemon.lock"), "utf8")); }
    catch { await delay(50); }
  }
  const key = (await readFile(path.join(data, "state/auth-token"), "utf8")).trim();
  peer = new HostConnection(lock.port, lock.port, () => {}, () => {});
  await peer.hello(key);
  assert.equal(lock.pid, child.pid);
  assert(child.kill("SIGSTOP")); frozen = true;
  const start = Date.now();
  const resume = delay(10000).then(() => { if (frozen) { child.kill("SIGCONT"); frozen = false; } });
  app = await electron.launch({ executablePath: executable, args: [], env });
  const page = await app.firstWindow();
  const input = page.locator("textarea").first();
  await input.fill("Host 延迟期间写入的草稿");
  const inputMs = Date.now() - start;
  assert(frozen && inputMs < 10000, "The editor waited for the suspended Host");
  await resume;
  const pong = await page.evaluate(() => window.glint.rpc("local", "system.ping", {}));
  assert.equal(pong.instanceId, lock.instanceId);
  assert.equal(await input.inputValue(), "Host 延迟期间写入的草稿");
  await mkdir(path.dirname(destination), {recursive:true});
  await writeFile(destination, JSON.stringify({passed:true, inputMs, hostMs:Date.now()-start,
    suspensionMs:10000, realHostProcess:true, retainedDraft:true, sameHostInstance:true}, null, 2));
} finally {
  if (frozen) {child.kill("SIGCONT");frozen=false;}
  if (app) await app.close();
  try { if (peer) await peer.call("system.shutdown", {stopRunningTasks:false}); }
  finally { peer?.close(); }
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([new Promise(r=>child.once("exit",r)),delay(3000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  await rm(data, {recursive:true,force:true});
}
