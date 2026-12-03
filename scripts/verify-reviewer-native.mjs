// Run against a signed macOS Glint executable in a private acceptance workspace.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron as electron } from "@playwright/test";
import { chooseModel } from "./relay-acceptance.mjs";
import { observeHumanReview } from "./observe-human-reviewer.mjs";

const [binary, output, mode = "opencode"] = process.argv.slice(2);
assert(binary && output && ["opencode","human"].includes(mode), "Pass executable, report JSON, and opencode or human");
const human = mode === "human";
const root = await realpath(await mkdtemp(join(tmpdir(), "glint-reviewer-live-")));
const cwd = join(root, "project"), home = join(root, "host");
await mkdir(cwd);
await mkdir(dirname(resolve(output)), {recursive:true});
const hash = (s) => createHash("sha256").update(s).digest("hex");
const firstMarker = randomUUID(), secondMarker = randomUUID();
const fixture = "FIRST=" + firstMarker + "\nSECOND=" + secondMarker + "\n";
const file = join(cwd,"review.txt");
await writeFile(file, "FIRST=old\nSECOND=old\n");
const report = { startedAt:new Date().toISOString(), mode, workspace:cwd, home, passed:false };
const save = () => writeFile(output, JSON.stringify(report, null, 2) + "\n");
async function waitFor(fn, timeout = 240000) {
  const deadline = Date.now() + timeout;
  do { const value = await fn(); if (value) return value; await sleep(timeout > 240000 ? 3000 : 160); } while (Date.now() < deadline);
  throw Error("Timed out at " + report.stage);
}
const env = { ...process.env, GLINT_HOME:home };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({executablePath:resolve(binary), env, timeout:120000});
try {
  const page = await app.firstWindow({timeout:120000});
  await page.waitForFunction(() => !!window.glint?.rpc && !!document.querySelector("textarea"));
  const rpc = (method,params={}) => page.evaluate(([m,p]) => window.glint.rpc("local",m,p), [method,params]);
  const send = (method,params) => rpc(method,{ requestId:randomUUID(),...params });
  const ping = await rpc("system.ping");
  report.host = {instanceId:ping.instanceId,buildId:ping.buildId,hostId:ping.hostId};
  const manifest = JSON.parse(await readFile(join(dirname(resolve(binary)),"../Resources/runtime/manifest.json"), "utf8"));
  assert.equal(report.host.buildId,manifest.buildId);
  assert.equal(ping.capabilities.singleReviewFollowUp,true);
  report.window = await app.evaluate(({app}) => ({binary:app.getPath("exe"), version:app.getVersion()}));
  assert.equal(await realpath(report.window.binary),await realpath(binary));
  report.stage = "price";
  report.catalogAttempts = [];
  let free;
  for (let attempt = 0; attempt < 3 && !free; attempt++) {
    try {
      const catalog = await rpc("provider.listModels",{providerId:"opencode",cwd,forceRefresh:attempt === 0});
      free = chooseModel("opencode",catalog.models);
      report.catalogAttempts.push({at:new Date().toISOString(),verifiedFree:free?.verifiedFree === true});
    } catch (error) {
      report.catalogAttempts.push({at:new Date().toISOString(),error:error.message});
    }
    await save();
    if (!free && attempt < 2) await sleep(5000);
  }
  assert.equal(free?.verifiedFree,true,"requires a currently verified free upstream");
  report.freeModel = {id:free.id,verifiedFree:true,at:new Date().toISOString()};
  report.stage = "freeze";
  const parent = await send("task.create",{cwd,providerId:"opencode",modelId:free.id,permissionMode:"workspace_auto",
    title:"Glint 1.4 · 顾问验收", initialPrompt:"Reply with only READY. Do not use tools or inspect any files."});
  report.parentTaskId = parent.task.id;
  const source = () => rpc("task.open",{taskId:parent.task.id,limit:100});
  await waitFor(async () => {
    const d = await source();
    if (["failed","interrupted","completed"].includes(d.task.status)) throw Error("Source ended before the fixture edit: " + d.task.status);
    return d.task.status === "working";
  });
  await writeFile(file,fixture);
  await waitFor(async () => {
    const d = await source();
    if (["failed","interrupted","status_uncertain","paused_approval"].includes(d.task.status)) throw Error("Source: " + d.task.status);
    return d.task.status === "completed";
  });
  const provider = human ? "antigravity" : "opencode";
  const model = human ? chooseModel(provider,(await rpc("provider.listModels",{providerId:provider,cwd})).models) : free;
  assert(model?.id);
  const title = human ? "Glint 1.4 · 顾问人工验收" : "Glint 1.4 · 同一顾问两轮";
  const {group} = await send("parallel.prepare",{sourceTaskId:parent.task.id,mode:"review",reviewScope:"latestTurn",
    members:[{providerId:provider,modelId:model.id}],title,prompt:"Using the provided frozen change, reply with the exact new value of FIRST alone. Do not use tools."});
  assert(group.reviewDiff.text.includes(firstMarker) && group.reviewDiff.text.includes(secondMarker));
  assert.equal(hash(group.reviewDiff.text),group.reviewDiff.digest);
  const args = {groupId:group.id,memberId:group.members[0].id};
  report.group = {id:group.id,memberId:args.memberId,modelId:model.id,provider,materialDigest:group.reviewDiff.digest};
  await writeFile(file,"FIRST=replaced\nSECOND=replaced\n");
  await send("parallel.confirm",{groupId:group.id,digest:group.digest});
  const member = async () => (await rpc("parallel.get",{groupId:group.id})).group.members[0];
  await page.getByRole("button",{name:/任务总览|Task overview/}).click();
  const row = page.locator("details.overview-group").filter({hasText:title});
  await row.locator("summary").click();
  await row.getByRole("button",{name:/打开任务组|Open group/}).click();
  if (human) {
    const entry = page.getByRole("textbox",{name:/人工要求|Manually entered prompt/});
    await entry.waitFor();
    assert.equal(await entry.inputValue(),"");
    assert.equal((await member()).taskId,null);
    await page.bringToFront();
    await entry.focus();
    report.stage = "awaiting_human";
    await save();
    console.log("READY_FOR_HUMAN",title,group.id);
    await observeHumanReview(page,report,save);
    if (!page.isClosed()) await app.waitForEvent("close",{timeout:0});
  } else {
    async function completed(index) {
      return waitFor(async () => {
        const m = await member();
        if (["failed","status_uncertain","interrupted","no_output","partial"].includes(m.status))
          throw Error("Reviewer " + (index + 1) + ": " + [m.status,m.errorCode,m.errorMessage,m.turns?.[index]?.outputText].filter(Boolean).join(" "));
        return m.turns?.[index]?.terminal && m;
      });
    }
    const first = (await completed(0)).turns[0];
    assert(first.outputText?.includes(firstMarker));
    assert.equal(first.outcomeKind,"reply");
    assert(first.vendorSessionId && first.outputEventId);
    report.first = {dispatchId:first.dispatchId,eventId:first.outputEventId,nativeSession:first.vendorSessionId,
      nativeTurn:first.vendorTurnId,verifiedMarker:firstMarker,sha256:hash(first.outputText),manualEventId:first.manualEventId};
    report.stage = "followup";
    await save();
    {
      const entry = page.getByRole("textbox",{name:/顾问追问|Reviewer follow-up/});
      await entry.fill("Using the same frozen change in our earlier conversation, reply with the new value of SECOND alone. Do not use tools.");
      await entry.press("Tab");
      const sendFollowup = page.getByRole("button",{name:/发送第二轮|Send second round/});
      assert(await sendFollowup.evaluate(button => button === document.activeElement));
      await sendFollowup.press("Enter");
    }
    const final = await completed(1), second = final.turns[1];
    assert.equal(final.turnCount,2);
    assert.equal(second.vendorSessionId,first.vendorSessionId);
    assert.notEqual(second.outputEventId,first.outputEventId);
    assert(second.outputText?.includes(secondMarker));
    assert.equal(second.outcomeKind,"reply");
    const child = await rpc("task.open",{taskId:final.taskId,limit:100});
    assert.equal(child.events.filter(e => e.type==="delivery.dispatching").length,2);
    {
      const round = page.getByRole("combobox",{name:/查看哪一轮|Review round/});
      await round.selectOption(first.dispatchId);
      await page.getByRole("button",{name:/采纳这份答复|Adopt this reply/}).click();
    }
    const adopted = await waitFor(async () => (await source()).events.find(e =>
      e.type==="parallel.adopted" && e.payload.sourceEventId===first.outputEventId));
    assert.equal(adopted?.payload.turnIndex,1);
    assert.equal(adopted.payload.materialDigest,group.reviewDiff.digest);
    assert.equal(adopted.payload.dispatchId,first.dispatchId);
    assert.equal(adopted.payload.text,first.outputText);
    report.second = {dispatchId:second.dispatchId,eventId:second.outputEventId,nativeSession:second.vendorSessionId,
      nativeTurn:second.vendorTurnId,verifiedMarker:secondMarker,sha256:hash(second.outputText),manualEventId:second.manualEventId};
    report.dispatchCount = 2;
    report.adoptedFirst = {id:adopted.id,dispatchId:first.dispatchId,turnIndex:1,eventId:first.outputEventId};
    report.stage = "finished";
    report.finishedAt = new Date().toISOString();
    report.passed = true;
  }
} catch (e) {
  report.error = e.message;
  process.exitCode = 1;
} finally {
  await save();
  if (!human) await app.close();
}
