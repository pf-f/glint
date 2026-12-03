// Resume a previously observed user study in a copy of its SQLite history.
// The human enters and sends their own Antigravity request and seals their own review.
import { _electron as electron } from "@playwright/test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { chooseModel } from "./relay-acceptance.mjs";

const [bin, originalReceipt, evidenceDir] = process.argv.slice(2);
if (!bin || !originalReceipt || !evidenceDir)
  throw Error(
    "Pass packaged executable, previous human-study receipt, and evidence directory",
  );
const original = JSON.parse(await readFile(originalReceipt, "utf8"));
assert.equal(original.passed, true);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const summary = path.join(original.workspace, "summary.csv");
assert.equal(digest(await readFile(summary)), original.outputSha256);
assert.equal(digest(await readFile(original.file)), original.sourceSha256);
const home = await mkdtemp(path.join(tmpdir(), "glint-follow-up-"));
await mkdir(path.join(home, "state"));
await mkdir(evidenceDir, { recursive: true });
const history = new DatabaseSync(
  path.join(original.home, "state", "host.sqlite"),
  { readOnly: true },
);
try {
  await backup(history, path.join(home, "state", "host.sqlite"));
} finally {
  history.close();
}
const env = { ...process.env, GLINT_HOME: home };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({
  executablePath: path.resolve(bin),
  env,
  timeout: 120000,
});
const observation = {
  previousTask: original.taskId,
  previousAt: original.observedEndAt,
  nativeModel: original.actualModel,
  inputSha256: original.sourceSha256,
  previousOutputSha256: original.outputSha256,
  home,
  passed: false,
};
const save = () =>
  writeFile(
    path.join(evidenceDir, "study.json"),
    JSON.stringify(observation, null, 2) + "\n",
  );
let page;
try {
  page = await app.firstWindow({ timeout: 120000 });
  page.setDefaultTimeout(60000);
  const call = (method, params = {}) =>
    page.evaluate(
      ([m, p]) => window.glint.rpc("local", m, p),
      [method, params],
    );
  await page.waitForFunction(
    () => !!window.glint?.rpc && !!document.querySelector("textarea"),
  );
  const task = await call("task.open", { taskId: original.taskId, limit: 60 });
  assert.equal(task.task.cwd, original.workspace);
  let opencode;
  observation.freeCatalogAttempts = [];
  for (let attempt = 0; attempt < 3 && !opencode; attempt++) {
    const start = new Date().toISOString();
    try {
      const info = await call("provider.listModels", { providerId: "opencode", cwd: original.workspace, forceRefresh: true });
      opencode = chooseModel("opencode", info.models);
      observation.freeCatalogAttempts.push({start, status: info.status, verifiedFree: !!opencode?.verifiedFree});
    } catch (error) {
      observation.freeCatalogAttempts.push({start, error: error.message});
    }
    await save();
    if (!opencode && attempt < 2) await sleep(5000);
  }
  assert(opencode?.verifiedFree);
  const title = "跨日复核 · 昨日的样本汇总";
  const { group } = await call("parallel.prepare", {
    requestId: randomUUID(),
    sourceTaskId: original.taskId,
    title,
    mode: "review",
    prompt: "Review the attached research table and its saved summary.",
    attachments: ["assay.csv", "summary.csv"],
    members: [
      {
        providerId: "opencode",
        modelId: opencode.id,
        prompt:
          "Independently total the signal values by group using the two attached CSV files. Give the counts and sums as text. Do not call tools.",
      },
      { providerId: "antigravity", modelId: original.actualModel },
    ],
  });
  const confirmed = await call("parallel.confirm", {
    groupId: group.id,
    digest: group.digest,
    requestId: randomUUID(),
  });
  const manual = confirmed.group.members.find(
    (m) => m.providerId === "antigravity",
  );
  assert.equal(manual.status, "awaiting_manual");
  assert.equal(manual.taskId, null);
  observation.groupId = group.id;
  observation.attachments = group.material.attachments.map(
    ({ path: name, sha256 }) => ({ name, sha256 }),
  );
  await save();
  await page.getByRole("button", { name: /任务总览|Task overview/ }).click();
  const row = page.locator("details.overview-group").filter({ hasText: title });
  await row.locator("summary").click();
  await row.getByRole("button", { name: /打开任务组|Open group/ }).click();
  const composer = page.getByRole("textbox", {
    name: /人工要求|Manually entered prompt/,
  });
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "");
  assert.equal(
    await page
      .getByRole("button", { name: /亲自发送并启动|Send my prompt/ })
      .isDisabled(),
    true,
  );
  await page.bringToFront();
  await composer.focus();
  observation.window = await app.evaluate(({ BrowserWindow, app }) => ({
    pid: process.pid, path: app.getPath("exe"), version: app.getVersion(),
    visible: BrowserWindow.getAllWindows().some(w => w.isVisible()),
  }));
  assert.equal(observation.window.visible, true);
  const health = await call("system.ping", {});
  observation.host = { hostId: health.hostId, instanceId: health.instanceId, buildId: health.buildId };
  assert(observation.host.instanceId);
  observation.googleBefore = { status: manual.status, taskId: manual.taskId, dispatchId: manual.dispatchId, inputCharacters: (await composer.inputValue()).length, sendDisabled: true };
  observation.awaitingHumanAt = new Date().toISOString();
  observation.windowTitle = await page.title();
  await save();
  for (;;) {
    const latest = (await call("parallel.get", { groupId: group.id })).group;
    const member = latest.members.find((m) => m.id === manual.id);
    if (member.taskId && !observation.newTask) {
      observation.newTask = member.taskId;
      observation.firstObservedSendAt = new Date().toISOString();
      await save();
    }
    if (member.manualEventId) {
      const memberTask = await call("task.open", {
        taskId: member.taskId,
        limit: 150,
      });
      const seg = memberTask.segments.find((s) => s.id === member.segmentId);
      const peer = latest.members.find((m) => m.providerId === "opencode");
      observation.manualEventId = member.manualEventId;
      observation.modelId = member.modelId;
      observation.googleOutcome = seg.outcome;
      observation.nativeSessionVerified = !!seg.vendorSessionId;
      const proof = new DatabaseSync(path.join(home, "state", "host.sqlite"), { readOnly: true });
      try {
        const native = proof.prepare("SELECT payload, ts FROM events WHERE id=? AND taskId=? AND segmentId=? AND type='agent.message'").get(member.outputEventId ?? "", member.taskId, member.segmentId);
        const sealed = proof.prepare("SELECT payload, ts FROM events WHERE id=? AND taskId=? AND segmentId=? AND type='parallel.manual_sealed'").get(member.manualEventId, member.taskId, member.segmentId);
        const nativeText = native && JSON.parse(native.payload).text;
        const sealedPayload = sealed && JSON.parse(sealed.payload);
        observation.nativeReply = nativeText ? { eventId: member.outputEventId, at: native.ts, characters: [...nativeText].length, sha256: digest(nativeText) } : null;
        observation.humanSeal = sealedPayload?.text ? { eventId: member.manualEventId, at: sealed.ts, characters: [...sealedPayload.text].length, sha256: digest(sealedPayload.text), matchesMember: sealedPayload.text === member.manualText, origin: sealedPayload.evidenceKind } : null;
        observation.sameMember = sealedPayload?.memberId === member.id && sealedPayload?.groupId === group.id;
      } finally { proof.close(); }
      observation.freePeer = { modelId: peer.modelId, status: peer.status };
      observation.resultSha256 = digest(await readFile(summary));
      observation.sealedAt = new Date().toISOString();
      observation.elapsedSendToSealMs =
        Date.parse(observation.sealedAt) -
        Date.parse(observation.firstObservedSendAt);
      observation.outputUnchanged =
        observation.resultSha256 === original.outputSha256;
      observation.passed =
        observation.nativeSessionVerified &&
        seg.outcome?.kind === "reply" &&
        !!observation.nativeReply && observation.humanSeal?.matchesMember &&
        observation.humanSeal?.origin === "manual_supervised" && observation.sameMember &&
        observation.outputUnchanged;
      await save();
      break;
    }
    await sleep(1500);
  }
} catch (error) {
  observation.error = error.message;
  await save();
  process.exitCode = 1;
} finally {
  await app.close();
}
