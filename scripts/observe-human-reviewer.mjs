import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile, realpath, writeFile} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import { _electron as electron } from "@playwright/test";

const sha = value => createHash("sha256").update(value).digest("hex");
// Observe only. Questions, answers, approvals and manual records stay with the person.
export async function observeHumanReview(page, report, save) {
  const rpc = (method,params) => page.evaluate(([m,p]) => window.glint.rpc("local",m,p),[method,params]);
  const ping = await rpc("system.ping",{});
  assert.equal(ping.hostId,report.host.hostId);
  assert.equal(ping.buildId,report.host.buildId);
  let lastStage;
  while (!page.isClosed()) {
    const {group} = await rpc("parallel.get",{groupId:report.group.id});
    assert.equal(group.reviewDiff.digest,report.group.materialDigest);
    const expected = ["FIRST","SECOND"].map(key => group.reviewDiff.text.match(new RegExp("^\\+" + key + "=([a-f\\d-]{36})$","m"))?.[1]);
    assert(expected.every(Boolean));
    const m = group.members.find(member => member.id === report.group.memberId);
    assert(m && m.providerId === "antigravity");
    const events = m.taskId ? (await rpc("task.open",{taskId:m.taskId,limit:200})).events : [];
    report.dispatchCount = events.filter(e => e.type === "delivery.dispatching").length;
    const summarize = turn => {
      if (!turn) return null;
      const related = events.filter(e => e.payload.dispatchId === turn.dispatchId);
      return {dispatchId:turn.dispatchId,nativeSession:turn.vendorSessionId,nativeTurn:turn.vendorTurnId,
        humanRequestEvent:related.find(e => e.type==="user.message")?.id,
        sentAt:related.find(e => e.type==="delivery.dispatching")?.ts,
        receivedAt:related.find(e => e.type==="delivery.received")?.ts,
        nativeBodyEvent:turn.outputEventId,characters:turn.outputText?.length ?? 0,
        sha256:turn.outputText ? sha(turn.outputText) : null,
        matchesFirst:!!turn.outputText?.includes(expected[0]), matchesSecond:!!turn.outputText?.includes(expected[1]),
        outcome:turn.outcomeKind,toolFailure:!!turn.toolFailure,denied:!!turn.denied,
        failedTools:related.filter(e => e.type==="tool.finished" && e.payload.ok===false).map(e=>e.payload.name),
        sealedEvent:turn.manualEventId};
    };
    const [first, second] = m.turns;
    report.first = summarize(first);
    report.second = summarize(second);
    const needsRecord = m.awaitingSeal;
    const stage = !first ? "awaiting_human" : !first.terminal ? "first_running"
      : !first.manualEventId ? "awaiting_first_record"
      : !second ? "awaiting_human_followup" : !second.terminal ? "second_running"
      : needsRecord ? "awaiting_second_record" : "finished";
    if (stage !== lastStage) {
      report.stage = stage;
      if (stage === "finished") {
        report.sameNativeSession = !!report.first.nativeSession && report.second.nativeSession === report.first.nativeSession;
        report.secondRecoveredBoth = report.sameNativeSession && report.second.outcome === "reply" &&
          report.second.matchesFirst && report.second.matchesSecond;
        report.passed = report.dispatchCount === 2 && report.sameNativeSession && !!report.second.sealedEvent &&
          report.first.outcome === "reply" && report.first.matchesFirst && report.second.outcome === "reply" && report.second.matchesSecond;
        report.finishedAt = new Date().toISOString();
      }
      await save();
      if (stage === "finished") return;
      const inputName = needsRecord ? /人工审阅材料|Manually reviewed material/ :
        stage === "awaiting_human_followup" ? /顾问追问|Reviewer follow-up/ : null;
      if (inputName) {
        const input = page.getByRole("textbox",{name:inputName});
        await input.waitFor({timeout:30000});
        await page.bringToFront();
        await input.focus();
        console.log("FOCUSED",stage,"inputCharacters", (await input.inputValue()).length);
      }
      lastStage = stage;
    }
    await sleep(2400);
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const record = process.argv[2];
  const report = JSON.parse(await readFile(record,"utf8"));
  assert(report.mode === "human" && report.group?.provider === "antigravity");
  const env = {...process.env,GLINT_HOME:await realpath(report.home)};
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({executablePath:await realpath(report.window.binary),env,timeout:120000});
  const page = await app.firstWindow({timeout:120000});
  await page.waitForFunction(() => !!window.glint?.rpc);
  await page.getByRole("button",{name:/任务总览|Task overview/}).click();
  const row = page.locator("details.overview-group").filter({hasText:"Glint 1.4 · 顾问人工验收"});
  if (!await row.evaluate(node => node.open)) await row.locator("summary").click();
  await row.getByRole("button",{name:/打开任务组|Open group/}).click();
  const save = () => writeFile(record,JSON.stringify(report,null,2)+"\n");
  if (report.error) {
    report.initialObservationError = report.error;
    delete report.error;
  }
  try {
    await observeHumanReview(page,report,save);
    if (!page.isClosed()) await app.waitForEvent("close",{timeout:0});
  } catch (error) {
    if (!page.isClosed()) throw error;
  }
}
