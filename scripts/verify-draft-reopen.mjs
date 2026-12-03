// Exercise the packaged renderer with a seeded task, a paused private Host and a changed Host identity.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron as electron, expect } from "@playwright/test";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { HostConnection } from "../packages/daemon/src/transport.ts";
import { DatabaseSync } from "node:sqlite";

const [binary, out] = process.argv.slice(2);
assert(binary && out && process.platform === "darwin");
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-reopen-")));
const home = join(root, "home"), state = join(home, "state"), cwd = join(root, "research");
await mkdir(cwd);
const title = "Draft restoration " + randomUUID().slice(0, 8);
const text = "留给原任务的草稿 " + randomUUID();
const seed = createTaskService({dataDir: state, adapter: {async open() {
  return {async send() {return {status:"completed",text:"Navigation fixture"};}, async close() {}};
}}});
const {task} = await seed.call("task.create", {cwd, title, initialPrompt:"Seed a local navigation fixture", providerId:"codex", requestId:randomUUID()});
for (let i = 0; i < 500 && (await seed.call("task.open",{taskId:task.id})).task.status !== "completed"; i++) await sleep(50);
await seed.shutdown(); seed.close();
const r = {method:"Real signed desktop; a private seeded SQLite task for navigation. No provider calls during the desktop check.", taskId:task.id, passed:false};
let app, paused, page;
const start = async () => {
  app = await electron.launch({executablePath:resolve(binary),env:{...process.env, GLINT_HOME:home}, timeout:120000});
  page = await app.firstWindow({timeout:120000});
  page.setDefaultTimeout(45000);
};
const lock = async () => JSON.parse(await readFile(join(state,"daemon.lock")));
async function stopIdleHost() {
  const info = await lock();
  const client = new HostConnection(info.port,info.port,()=>{},()=>{});
  try {
    const hello = await client.hello((await readFile(join(state,"auth-token"),"utf8")).trim());
    assert.equal(hello.buildId, info.buildId);
    const s = await client.call("system.ping",{});
    assert.equal(s.instanceId, info.instanceId);
    assert.equal(s.activeTasksCount+s.openTerminalsCount, 0);
    await client.call("system.shutdown",{stopRunningTasks:false});
  } finally { client.close(); }
  for (let i=0;i<150;i++) {
    if (!(await readFile(join(state,"daemon.lock")).catch(()=>null))) return;
    await sleep(80);
  }
  throw Error("Private Host is still active");
}
try {
  await start();
  await page.locator(".sidebar .task-row").filter({hasText:title}).last().click();
  const input = page.locator("#root textarea").first();
  await expect(input).toBeEditable();
  await input.fill(text);
  await page.waitForFunction(id => JSON.parse(localStorage.getItem("glint.last-location.v1") || "{}").selected === id, task.id);
  await app.close(); app = null;
  const meta = await lock();
  r.buildId = meta.buildId;
  process.kill(meta.pid,"SIGSTOP"); paused=meta.pid;
  const began=Date.now();
  await start();
  const draft = page.locator("#root textarea").first();
  await expect(draft).toHaveValue(text,{timeout:45000});
  await draft.fill(text + "，离线续写");
  assert.equal(await draft.inputValue(),text+"，离线续写");
  r.reopenToOfflineEditMs=Date.now()-began;
  await expect(page.locator(".compose-bottom button[type=submit], .compose-bottom .send").last()).toBeDisabled({timeout:8000});
  process.kill(paused,"SIGCONT"); paused=undefined;
  await expect(page.locator(".task-heading h1")).toHaveText(title,{timeout:60000});
  await expect(page.locator(".compose-bottom button[type=submit], .compose-bottom .send").last()).toBeEnabled({timeout:30000});
  r.recoveredSameTargetAndDraft=true;
  await app.close(); app=null;
  await stopIdleHost();
  const db=new DatabaseSync(join(state,"host.sqlite"));
  try { db.prepare("UPDATE metadata SET value=? WHERE key='hostId'").run(randomUUID()); } finally {db.close();}
  await start();
  await expect(page.getByText(/执行机或项目身份已变化|Host or project identity changed/)).toBeVisible({timeout:45000});
  await expect(page.locator("#root textarea").first()).toHaveValue(text+"，离线续写");
  await expect(page.locator(".compose-bottom button[type=submit], .compose-bottom .send").last()).toBeDisabled();
  r.changedHostBlocked=true;
  await page.locator(".sidebar .task-row").filter({hasText:title}).last().click();
  await expect(page.locator(".compose-bottom button[type=submit], .compose-bottom .send").last()).toBeEnabled();
  r.explicitReselection=true;
  const observed=new DatabaseSync(join(state,"host.sqlite"),{readOnly:true});
  try { assert.equal(observed.prepare("SELECT COUNT(*) AS n FROM deliveries").get().n,1); } finally {observed.close();}
  r.desktopDispatches=0;
  r.passed=true;
} catch(e) { r.error=String(e.message).slice(0,1400); process.exitCode=1; }
finally {
  if(paused)process.kill(paused,"SIGCONT");
  if(app)await app.close().catch(()=>{});
  if(await readFile(join(state,"daemon.lock")).catch(()=>null))await stopIdleHost();
  await writeFile(out,JSON.stringify(r,null,2)+"\n");
}
