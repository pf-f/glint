// Exercise the installed bundle twice using a temporary Host and a separate window profile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron, expect } from "@playwright/test";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [bundleArg, evidenceArg] = process.argv.slice(2);
assert(process.platform === "darwin" && bundleArg?.endsWith(".app") && evidenceArg,
  "Pass the installed Glint.app and an evidence directory");
const bundle = await realpath(bundleArg), evidence = resolve(evidenceArg);
const manifest = JSON.parse(await readFile(join(bundle, "Contents/Resources/runtime/manifest.json"), "utf8"));
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
const home = await realpath(await mkdtemp(join(tmpdir(), "glint-installed-settings-")));
const file = join(home, "config/device-settings.json");
const lockFile = join(home, "state/daemon.lock");
await mkdir(join(home, "config"), {recursive:true});
await mkdir(evidence, {recursive:true});
await writeFile(file, JSON.stringify({language:"zh",nativeGrouping:"off"}));
const instances = [];
let desktop;
async function open() {
  const env = {...process.env, GLINT_HOME:home};
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await _electron.launch({executablePath:join(bundle,"Contents/MacOS/Glint"), env, timeout:60000});
  assert.equal(await desktop.evaluate(({app}) => app.getPath("userData")), join(home,"desktop"));
  const page = await desktop.firstWindow();
  await page.locator(".sidebar-foot button").filter({hasText:"设置"}).click();
  await page.getByRole("dialog").getByRole("button",{name:"助理与模型",exact:true}).click();
  const cards = page.getByRole("dialog").locator(".setting-card");
  await expect(cards).toHaveCount(3, {timeout:45000});
  const picker = page.getByRole("combobox",{name:"新会话分区",exact:true});
  await expect(picker).toBeEnabled();
  await expect(picker).toHaveCount(1);
  assert.deepEqual(await picker.locator("option").allTextContents(),["按项目名","统一到 Glint"]);
  assert.match(await picker.evaluate(el=>el.closest(".setting-card").querySelector("strong").textContent),/Codex/);
  const lock = JSON.parse(await readFile(lockFile,"utf8"));
  const ping = await page.evaluate(()=>window.glint.rpc("local","system.ping",{}));
  assert.equal(ping.buildId,manifest.buildId);
  assert.equal(ping.instanceId,lock.instanceId);
  instances.push(lock.instanceId);
  assert.equal((await page.evaluate(()=>window.glint.rpc("local","task.list",{}))).tasks.length,0);
  return {page,picker,cards};
}
async function close() {
  if (desktop) { await desktop.close(); desktop = undefined; }
  const lock = await readFile(lockFile,"utf8").then(JSON.parse).catch(error=>{
    if (error.code !== "ENOENT") throw error;
  });
  if (!lock) return;
  const token = (await readFile(join(home,"state/auth-token"),"utf8")).trim();
  const host = new HostConnection(lock.port,lock.port,()=>{},()=>{});
  try {
    const hello = await host.hello(token);
    assert.equal(hello.instanceId,lock.instanceId);
    assert.equal(hello.buildId,manifest.buildId);
    await host.call("system.shutdown",{});
  } finally { host.close(); }
  await expect.poll(()=>stat(lockFile).then(()=>true,error=>{
    if (error.code !== "ENOENT") throw error;
    return false;
  })).toBe(false);
}
try {
  const first = await open();
  await expect(first.picker).toHaveValue("project");
  await first.cards.filter({has:first.picker}).screenshot({path:join(evidence,"codex-setting.png")});
  await first.picker.selectOption("glint");
  await expect.poll(async()=>JSON.parse(await readFile(file,"utf8")).nativeGrouping).toBe("glint");
  await close();
  const next = await open();
  await expect(next.picker).toHaveValue("glint");
  assert.notEqual(instances[0],instances[1]);
  await close();
  const result = {pass:true,version:manifest.version,build:manifest.buildId,app:bundle,
    scope:"Signed installed Mac application, temporary local Host/profile, two cold launches",
    initialSetting:"off",initialDisplay:"按项目名",changedSelection:"统一到 Glint",persistedAfterRestart:true,
    exposedBy:["codex"],tasksInVerificationHost:0,modelDispatches:0};
  await writeFile(join(evidence,"installed-grouping-settings.json"), JSON.stringify(result,null,2)+"\n");
  console.log(result);
} finally {
  await close();
  await rm(home,{recursive:true,force:true});
}
