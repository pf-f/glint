// node --import tsx tests/web-conversation-review.mjs [screenshots]
// Real Electron dialog, task ledger and isolated file copies. Model catalogs,
// system isolation checks and assistant replies are offline test doubles.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { build } from "vite";
import { _electron, expect } from "@playwright/test";
import { createAttachmentUploads } from "../packages/daemon/src/attachment-upload.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createParallelFiles } from "../packages/daemon/src/tasks/parallel-files.ts";
import { makeWritableForCleanup } from "../packages/daemon/src/tasks/parallel-files-storage.ts";

const root = resolve(import.meta.dirname, "..");
const temp = await realpath(await mkdtemp(join(tmpdir(), "glint-review-ui-")));
const cwd = join(temp, "project");
const evidence = process.argv[2];
const errors = [], calls = [], sends = [];
let slow = false, slowGroup = "", slowReads = 0, pendingReads = 0, maxReads = 0;
const refusal = Promise.withResolvers(), interrupt = Promise.withResolvers();
let hiddenGroup = "", activeAt = 0, uncertainEvent;
const readStarted = [], readEnded = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let priceUnavailable = false, uncertain = false, setupFailure = false, deliveredFailure = false;
await mkdir(cwd);
await writeFile(join(cwd, "notes.txt"), "never send this file");
const uploads = createAttachmentUploads(temp);
const service = createTaskService({
  resolveAttachments: uploads.read,
  publish(event) {
    if (uncertain && event.type === "delivery.uncertain") uncertainEvent = event;
  },
  dataDir: join(temp, "state"),
  parallel: { files: createParallelFiles(join(temp, "copies")), async assertIsolation() {
    if (setupFailure) throw Object.assign(new Error("private setup diagnostic"), { code: "ERR_PROVIDER_AUTH_REQUIRED" });
  } },
  adapter: {
    async open(p, { onEvent }) {
      if (priceUnavailable && p.providerId === "opencode") {
        await refusal.promise;
        throw Object.assign(new Error("private upstream diagnostic"), {code:"ERR_FREE_MODEL_UNCONFIRMED",delivery:"not_sent"});
      }
      const vendorSessionId = p.vendorSessionId || crypto.randomUUID();
      return {
        vendorSessionId, loadSession: true, async close() {}, async interrupt() {},
        async send(text, attachments) {
          sends.push({ text, attachments, model: p.modelId, provider: p.providerId });
          if (slow) await wait(600);
          if (uncertain) {
            await interrupt.promise;
            throw new Error("Provider disconnected while sending");
          }
          if (deliveredFailure) {
            onEvent({ type: "provider.turn", vendorSessionId, vendorTurnId: crypto.randomUUID() });
            throw new Error("Provider disconnected after delivery");
          }
          return {
            status: "completed", vendorSessionId, vendorTurnId: crypto.randomUUID(),
            text: p.cwd === cwd ? "周一至周五每天 8 小时，总计 40 小时。" :
              text.includes("周四放假") ? "**遗漏**：周四放假。应按 4 天计算，共 32 小时。" :
              text.includes("请确认总工时") ? "核算结果为 32 小时。" : "只复核所选附件。",
          };
        },
      };
    },
  },
});
let app;
try {
  const { task } = await service.call("task.create", {
    cwd, providerId: "codex", modelId: "source", title: "本周排班",
    initialPrompt: "请复核本周排班的工时，周四放假。", attachments: ["notes.txt"],
  });
  await service.waitForIdle();
  const detail = await service.call("task.open", { taskId: task.id });
  const reply = detail.events.find((e) => e.type === "agent.message");
  detail.events.push({ id: "later", seq: reply.seq + 1, type: "user.message", payload: { text: "不要引用下一轮" } });
  await writeFile(join(temp, "main.cjs"), `
    const {app, BrowserWindow} = require("electron");
    app.setPath("userData", __dirname);
    app.whenReady().then(() => {
      const win = new BrowserWindow({width:960, height:640, useContentSize:true, show:false, webPreferences:{ backgroundThrottling:false }});
      return win.loadFile(__dirname + "/web/index.html");
    });
  `);
  await build({
    configFile: join(root, "packages/web/vite.config.mjs"),
    logLevel: "warn",
    build: { outDir: join(temp, "web") },
    plugins: [{
      name: "isolated-review",
      enforce: "pre",
      transform(_source, id) {
        if (!id.endsWith("/src/main.jsx")) return;
        return `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import "./style.css";
        import ParallelWork from "./ParallelWork";
        import { Locale } from "./shared";
        const root = createRoot(document.getElementById("root"));
        let instance = 0;
        window.quoted = [];
        const listeners = new Set();
        window.emitReviewEvent = e => listeners.forEach(fn => fn(e));
        window.reads = [];
        window.glint = {
          rpc(host, method, params) {
            if (method === "parallel.get") window.reads.push(params.groupId);
            return window.reviewRpc(host, method, params);
          },
          onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
        };
        window.showReview = ({detail, sourceEventId, groupId, lang, theme, quoteTaskId}) => {
          document.documentElement.dataset.resolvedTheme = theme;
          root.render(<Locale.Provider value={lang || "zh"}>
            <ParallelWork key={++instance} host="local" detail={detail} sourceEventId={sourceEventId}
              groupId={groupId} initialMode="review" close={() => root.render(null)}
              quoteTaskId={quoteTaskId} onQuoteAdopted={event => window.quoted.push(event)}
              providers={["codex","opencode","antigravity"].map(id=>({id,installed:true}))} />
          </Locale.Provider>);
        };
        `;
      },
    }],
  });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({
    executablePath: createRequire(import.meta.url)("electron"),
    args: ["--user-data-dir=" + temp, join(temp, "main.cjs")], env,
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  let legacy = false, emptyCatalog = false, wrongDigest = false, staleGroup = "", oldMemoGroup = "";
  await page.exposeFunction("reviewRpc", async (_host, method, params) => {
    calls.push({ method, params });
    if (method === "attachment.upload") return uploads.call(params);
    if (method === "provider.list") {
      assert.equal(params.cachedOnly, true);
      return { providers: ["codex", "opencode"].map(id => ({ id, installed: true })) };
    }
    if (method === "provider.listModels") {
      if (params.providerId === "opencode") return { status: "ready", models: [
        { id: "paid", isDefault: true }, ...(emptyCatalog ? [] : [{ id: "fixture-free", verifiedFree: true }]),
      ] };
      return { status: "ready", models: [{ id: params.providerId + "-test" }] };
    }
    const value = await service.call(method, params);
    if (priceUnavailable && method === "parallel.get" && !hiddenGroup && value.group.status === "active") {
      // Force a stale starting snapshot before the offline adapter refuses to send.
      hiddenGroup = value.group.id;
      activeAt = Date.now();
      refusal.resolve();
    }
    if (uncertain && method === "parallel.get" && value.group.status === "active") interrupt.resolve();
    if (slow && method === "parallel.confirm") slowGroup = value.group.id;
    if (slowGroup && method === "parallel.get" && params.groupId === slowGroup) {
      const attempt = ++slowReads;
      readStarted.push(Date.now());
      maxReads = Math.max(maxReads, ++pendingReads);
      await wait(1800);
      pendingReads--;
      readEnded.push(Date.now());
      if (attempt === 2) throw Error("Review connection lost");
    }
    if (method === "parallel.get" && staleGroup && params.groupId === staleGroup)
      value.group.status = "status_uncertain";
    if (method === "parallel.get" && oldMemoGroup && params.groupId === oldMemoGroup)
      value.group.members[0].prompt = value.group.prompt;
    if (wrongDigest && value.group?.material?.attachments?.length) value.group.material.attachments[0].sha256 = "unexpected";
    if (legacy && method === "overview.list") {
      delete value.capabilities.conversationReview;
      delete value.capabilities.conversationReviewAttachment;
    }
    return value;
  });
  const open = (options = {}) => page.evaluate(args => window.showReview(args),
    { detail, sourceEventId: reply.id, theme: "light", ...options });
  const button = (name) => page.getByRole("button", { name, exact: true });
  // The test window is headless. Emulate minimize/restore without stealing OS focus.
  const visibility = hidden => page.evaluate(hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    if (!hidden) window.dispatchEvent(new Event("focus"));
  }, hidden);
  const capture = async (name) => {
    assert.equal(await page.locator(".modal-body").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await page.screenshot({ path: join(evidence, name + ".png"), scale: "css" });
    }
  };
  await open();
  const preview = button("预览复核内容");
  await expect(preview).toBeEnabled();
  await expect(page.getByLabel("成员助理")).toHaveValue("opencode");
  await expect(page.getByLabel("成员模型")).toHaveValue("fixture-free");
  await expect(page.getByLabel("成员模型").locator("option[value=paid]")).toHaveCount(0);
  await expect(page.locator(".review-excerpts")).not.toContainText("下一轮");
  await expect(page.locator(".review-excerpts > div")).toHaveCount(2);
  assert.ok(!calls.some((c) => c.method === "parallel.probe" || c.method === "parallel.prepare"));
  await capture("01-review");
  // The active provider can differ from the author of the selected answer.
  await open({ detail: {
    ...detail, task: { ...detail.task, providerId: "opencode", activeSegmentId: "next" },
    segments: [...detail.segments, { id: "next", providerId: "opencode", modelId: "fixture-free" }],
    events: [...detail.events, { id: "later-answer", seq: reply.seq + 2, type: "agent.message",
      segmentId: "next", payload: { text: "后续答复" } }],
  } });
  await expect(preview).toBeEnabled();
  await expect(page.getByLabel("成员助理")).toHaveValue("opencode");
  await expect(page.locator(".review-excerpts")).toContainText("Codex CLI");
  await expect(page.locator(".review-excerpts")).not.toContainText("后续答复");
  await open();
  await expect(preview).toBeEnabled();
  await button("调整选择").click();
  await page.getByRole("checkbox").nth(1).uncheck();
  await page.getByRole("checkbox").nth(2).uncheck();
  await expect(preview).toBeDisabled();
  await page.getByRole("checkbox").nth(1).check();
  await button("完成选择").click();
  await preview.click();
  await expect(button("确认并发送")).toBeVisible();
  assert.equal(sends.length, 1);
  assert.deepEqual(calls.find((c) => c.method === "parallel.prepare").params.eventIds, [reply.id]);
  await button("撤回并修改").click();
  await expect(preview).toBeEnabled();
  await button("调整选择").click();
  await page.getByRole("checkbox").nth(2).check();
  await button("完成选择").click();
  await preview.click();
  await expect(button("确认并发送")).toBeVisible();
  await capture("02-preview");
  await button("确认并发送").click();
  await expect(button("采纳这份答复")).toBeEnabled({ timeout: 12000 });
  await expect(page.locator(".review-reply strong")).toHaveText("遗漏");
  assert.equal(sends.length, 2);
  assert.equal(sends[1].model, "fixture-free");
  assert.doesNotMatch(sends[1].text, /下一轮|notes.txt/);
  assert.match(sends[1].text, /周四放假/);
  assert.match(sends[1].text, /40 小时/);
  await expect(page.locator(".review-adopt-hint")).toContainText("不会自动发送");
  const geometry = async () => page.evaluate(() => ({
    replyY: document.querySelector(".review-reply").getBoundingClientRect().y,
    footerY: document.querySelector(".review-footer").getBoundingClientRect().y,
    followUpOpen: document.querySelector(".review-follow-up").open,
  }));
  const beforeAdoption = await geometry();
  await capture("03-result");
  await button("采纳这份答复").click();
  await expect(page.locator(".review-feedback")).toContainText("尚未发送");
  await expect(button("引用到输入框")).toBeVisible();
  await expect(button("已采纳这份答复")).toBeDisabled();
  await expect(page.getByLabel("向助理追问")).toBeVisible();
  await expect(button("引用到输入框")).toBeFocused();
  const afterAdoption = await geometry();
  assert.deepEqual(afterAdoption, beforeAdoption);
  await button("已采纳这份答复").evaluate(button => button.click());
  assert.equal(calls.filter(c => c.method === "parallel.adopt").length, 1);
  await capture("10-adopted");
  assert.equal(sends.length, 2);
  const adopted = (await service.call("task.open", {taskId: task.id})).events.filter(e => e.type === "parallel.adopted");
  assert.equal(adopted.length, 1);
  await button("引用到输入框").evaluate(button => { button.click(); button.click(); });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => window.quoted), JSON.parse(JSON.stringify(adopted)));
  assert.equal(sends.length, 2);
  const { groupId } = calls.find((c) => c.method === "parallel.adopt").params;
  await open({ groupId, detail: null, quoteTaskId: task.id });
  await page.getByLabel("向助理追问").fill("请确认总工时。");
  await button("采纳这份答复").click();
  await expect(page.locator(".review-feedback")).toContainText("尚未发送");
  await expect(button("引用到输入框")).toHaveCount(0);
  assert.equal((await service.call("task.open", {taskId: task.id})).events.filter(e => e.type === "parallel.adopted").length, 1);
  await expect(page.getByLabel("向助理追问")).toBeVisible();
  await expect(page.getByLabel("向助理追问")).toHaveValue("请确认总工时。");
  await button("发送第二轮").click();
  await expect(page.getByLabel("查看哪一轮").locator("option")).toHaveCount(2, { timeout: 12000 });
  assert.equal(sends.length, 3);
  await button("采纳这份答复").click();
  await expect(button("引用到输入框")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.quoted.length), 1);
  assert.equal(sends.length, 3);
  await open({ groupId, detail: null, lang: "en", theme: "dark", quoteTaskId: "other-task" });
  await expect(page.getByLabel("Review round").locator("option")).toHaveCount(2);
  await expect(page.locator(".review-question:visible")).toContainText("请确认总工时");
  await capture("04-history");
  await page.getByText("Select an excerpt", { exact: true }).click();
  const originalReply = page.getByLabel("Original reply for excerpts");
  await originalReply.evaluate(input => {
    input.focus();
    input.setSelectionRange(0, 1);
    input.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await page.getByRole("button", { name: /Adopt selected excerpt/ }).click();
  await expect(page.locator(".review-feedback")).toContainText("Nothing was sent");
  await expect(button("Quote in composer")).toHaveCount(0);
  assert.equal((await service.call("task.open", {taskId: task.id})).events.filter(e => e.type === "parallel.adopted").length, 3);
  assert.ok(!calls.some(c => c.method === "events.list" || c.method === "task.open"));
  assert.equal(await page.evaluate(() => window.quoted.length), 1);
  await open({ theme: "dark" });
  await expect(preview).toBeEnabled();
  await page.getByLabel("成员助理").selectOption("antigravity");
  await expect(page.getByLabel("成员模型")).toHaveValue("antigravity-test");
  await preview.click();
  await button("确认材料，继续填写").click();
  await expect(page.getByLabel("人工要求")).toHaveValue("");
  await expect(page.locator(".review-memo")).toContainText("请独立复核");
  await expect(button("亲自发送并启动")).toBeDisabled();
  await capture("07-manual");
  assert.equal(sends.length, 3);
  legacy = true;
  await open({ lang: "en", theme: "dark" });
  await expect(page.getByLabel("Review material")).toHaveValue("");
  await expect(button("Preview request")).toBeDisabled();
  await page.getByLabel("Review material").selectOption("snapshot");
  await expect(button("Preview request")).toBeEnabled();
  await capture("05-legacy");
  legacy = false;
  emptyCatalog = true;
  await open({ theme: "dark" });
  await expect(page.getByText(/没有可核实的免费模型/)).toBeVisible();
  await expect(preview).toBeDisabled();
  emptyCatalog = false;
  await button("刷新模型").click();
  await expect(preview).toBeEnabled();
  await capture("06-dark");
  await button("增加复核助理").click();
  await expect(page.getByLabel("成员助理")).toHaveCount(2);
  await button("移除此成员").last().click();
  await expect(page.getByLabel("成员助理")).toHaveCount(1);
  await page.locator(".review-advanced summary").first().click();
  await button("各自修改").click();
  await expect(page.getByLabel("成员助理")).toHaveCount(2);
  assert.equal(sends.length, 3);
  await open();
  await expect(preview).toBeEnabled();
  await button("调整选择").click();
  await page.getByRole("checkbox").nth(1).uncheck();
  await page.getByRole("checkbox").nth(2).uncheck();
  await button("完成选择").click();
  await expect(preview).toBeDisabled();
  const upload = page.locator('input[type=file]');
  await upload.setInputFiles({ name: "schedule.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") });
  await expect(page.getByRole("alert")).toBeVisible();
  await upload.setInputFiles({ name: "shift.txt", mimeType: "text/plain", buffer: Buffer.from("manual selection") });
  await expect(preview).toBeEnabled();
  await button("移除附件").click();
  await expect(preview).toBeDisabled();
  await upload.setInputFiles({ name: "new.txt", mimeType: "text/plain", buffer: Buffer.from("one file") });
  await expect(preview).toBeEnabled();
  await preview.click();
  await expect(page.locator(".review-materials")).toContainText("new.txt");
  await expect(page.locator(".review-materials")).not.toContainText("shift.txt");
  await expect(page.locator(".review-materials pre")).toHaveText("one file");
  await capture("08-upload");
  await button("确认并发送").click();
  await expect(button("采纳这份答复")).toBeEnabled({ timeout: 12000 });
  assert.equal(sends.length, 4);
  assert.equal(sends[3].attachments.length, 1);
  assert.equal(sends[3].attachments[0].name, "new.txt");
  assert.doesNotMatch(sends[3].text, /周四放假|总计 40|下一轮|notes.txt/);
  await open({ theme: "dark" });
  await expect(preview).toBeEnabled();
  await upload.setInputFiles(join(root, "packages/web/src/assets/glint-mark.png"));
  await expect(button("移除附件")).toBeVisible();
  await preview.click();
  await expect(page.locator(".review-image")).toBeVisible();
  await capture("09-image");
  const image = page.locator(".review-image");
  const original = await image.boundingBox();
  const body = await page.locator(".modal-body").boundingBox();
  assert.ok(original.y >= body.y && original.y + original.height <= body.y + body.height);
  await expect(button("确认并发送")).toBeInViewport({ ratio: 1 });
  await expect(button("撤回并修改")).toBeInViewport({ ratio: 1 });
  await button("放大图片").click();
  assert.ok((await image.boundingBox()).height > original.height);
  await button("缩小图片").click();
  await expect(button("确认并发送")).toBeInViewport({ ratio: 1 });
  await button("撤回并修改").click();
  await expect(preview).toBeEnabled();
  wrongDigest = true;
  await preview.click();
  await expect(button("确认并发送")).toBeDisabled();
  await expect(page.getByRole("alert")).toContainText("附件与所选文件不一致");
  wrongDigest = false;
  priceUnavailable = true;
  await open();
  const question = "请核对假期安排和总工时。";
  await page.getByLabel("共同要求").fill(question);
  await upload.setInputFiles({ name: "roster.txt", mimeType: "text/plain", buffer: Buffer.from("fixture roster") });
  await expect(button("移除附件")).toBeVisible();
  await preview.click();
  await visibility(true);
  await button("确认并发送").click();
  await expect(page.getByRole("alert")).toContainText("这轮复核未送达。无法核实 OpenCode 模型当前免费", { timeout: 12000 });
  const hiddenRefusalMs = Date.now() - activeAt;
  assert.ok(hiddenGroup && hiddenRefusalMs < 10000);
  assert.equal(await page.evaluate(() => document.hidden), true);
  const readsFor = id => calls.filter(c => c.method === "parallel.get" && c.params.groupId === id).length;
  const settledReads = readsFor(hiddenGroup);
  await visibility(false);
  await page.evaluate(() => window.emitReviewEvent({
    hostId: "local", method: "host.connectionState", params: { state: "connected" },
  }));
  assert.equal(readsFor(hiddenGroup), settledReads);
  assert.equal(calls.filter(c => c.method === "parallel.confirm" && c.params.groupId === hiddenGroup).length, 1);
  await expect(page.getByRole("dialog")).not.toContainText("private upstream diagnostic");
  await expect(button("采纳这份答复")).toHaveCount(0);
  await expect(button("打开复核会话")).toBeVisible();
  await expect(button("重新选择助理")).toBeVisible();
  await capture("11-free-blocked");
  const failedRequest = calls.findLast(c => c.method === "parallel.prepare").params;
  await button("重新选择助理").click();
  await expect(page.getByLabel("成员助理")).toBeFocused();
  await expect(button("重新预览")).toBeDisabled();
  await expect(page.locator(".review-question")).toContainText(question);
  await page.getByLabel("成员助理").selectOption("codex");
  await expect(button("重新预览")).toBeEnabled();
  await capture("13-choose");
  await button("返回原记录").click();
  await expect(button("重新选择助理")).toBeEnabled();
  assert.equal(sends.length, 4);
  assert.equal(calls.findLast(c => c.method === "parallel.prepare").params, failedRequest);
  const failedGroup = calls.findLast(c => c.method === "parallel.confirm").params.groupId;
  const groupById = async (groupId) => (await service.call("parallel.get", { groupId })).group;
  const previous = await groupById(failedGroup);
  assert.equal(previous.members[0].turns[0].deliveryState, "rejected");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(520,640));
  await open({ groupId: failedGroup, detail: null, theme: "dark", lang: "en", quoteTaskId: task.id });
  await expect(page.getByRole("alert")).toContainText("This review was not sent. OpenCode pricing could not be verified.");
  await capture("12-free-blocked-en");
  console.log("PASS: price rejection was shown on the actual failed round in both languages, without a provider send");
  assert.equal(sends.length, 4);
  await button("Choose another reviewer").click();
  await expect(page.getByLabel("Member agent")).toBeFocused();
  await expect(page.getByLabel("Member agent").locator("option[value=antigravity]")).toHaveCount(0);
  await expect(button("Preview again")).toBeDisabled();
  await page.getByLabel("Member agent").selectOption("codex");
  await expect(button("Preview again")).toBeEnabled();
  await capture("14-reselect-en");
  wrongDigest = true;
  await button("Preview again").click();
  await expect(button("Confirm and send")).toBeDisabled();
  await expect(page.getByRole("alert")).toContainText("original material");
  await capture("15-change-blocked-en");
  await button("Withdraw and edit").click();
  await expect(button("Preview again")).toBeEnabled();
  wrongDigest = false;
  await button("Preview again").click();
  await expect(button("Confirm and send")).toBeEnabled();
  await expect(button("Confirm and send")).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".review-materials")).toContainText("roster.txt");
  await expect(page.locator(".review-materials")).toContainText(question);
  const regenerated = calls.findLast(c => c.method === "parallel.prepare").params;
  for (const key of ["sourceTaskId", "reviewScope", "prompt", "protection", "title", "attachments"])
    assert.deepEqual(regenerated[key], failedRequest[key]);
  assert.deepEqual(regenerated.eventIds.toSorted(), failedRequest.eventIds.toSorted());
  assert.equal(regenerated.members.length, 1);
  assert.equal(regenerated.members[0].providerId, "codex");
  assert.equal(sends.length, 4);
  await capture("16-preview-en");
  staleGroup = failedGroup;
  const priorConfirmations = calls.filter(c => c.method === "parallel.confirm").length;
  await button("Confirm and send").click();
  await expect(page.getByRole("alert")).toContainText("original review changed");
  assert.equal(calls.filter(c => c.method === "parallel.confirm").length, priorConfirmations);
  assert.equal(sends.length, 4);
  staleGroup = "";
  await button("Confirm and send").evaluate(button => { button.click(); button.click(); });
  await expect(button("Adopt this reply")).toBeEnabled({ timeout: 12000 });
  assert.equal(sends.length, 5);
  assert.equal(sends.at(-1).attachments.length, 1);
  assert.equal(sends.at(-1).attachments[0].name, "roster.txt");
  assert.match(sends.at(-1).text, /请核对假期安排和总工时/);
  assert.match(sends.at(-1).text, /周四放假/);
  assert.doesNotMatch(sends.at(-1).text, /下一轮|notes.txt/);
  const recoveredId = calls.findLast(c => c.method === "parallel.confirm").params.groupId;
  assert.notEqual(recoveredId, failedGroup);
  assert.deepEqual(await groupById(failedGroup), previous);
  assert.equal(calls.filter(c => c.method === "parallel.confirm" && c.params.groupId === recoveredId).length, 1);
  await capture("17-recovered-en");
  const narrowBefore = await geometry();
  await button("Adopt this reply").click();
  await expect(button("Quote in composer")).toBeFocused();
  await expect(button("Quote in composer")).toBeInViewport({ ratio: 1 });
  const narrowAfter = await geometry();
  await capture("18-adopted-en");
  assert.deepEqual(narrowAfter, narrowBefore);
  assert.equal(sends.length, 5);
  console.log("PASS: reselect from original/history, verify messages and upload, block mismatched draft, withdraw, manual confirm once, preserve original receipt and stable adoption focus");
  priceUnavailable = false;
  setupFailure = true;
  await open();
  await preview.click();
  await button("确认并发送").click();
  await expect(button("重新选择助理")).toBeVisible({ timeout: 12000 });
  await expect(button("重新检查并准备成员")).toHaveCount(0);
  await expect(button("打开复核会话")).toHaveCount(0);
  await capture("19-setup-failure");
  assert.equal(sends.length, 5);
  await button("重新选择助理").click();
  await expect(page.getByLabel("成员助理")).toBeFocused();
  await open();
  await expect(preview).toBeEnabled();
  await page.getByLabel("成员助理").selectOption("antigravity");
  const privateMemo = "只作备忘，不要转发。";
  const handwritten = "请根据周四放假重新计算工时。";
  await page.getByLabel("共同要求").fill(privateMemo);
  await preview.click();
  await button("确认材料，继续填写").click();
  const manualId = calls.findLast(c => c.method === "parallel.confirm").params.groupId;
  const originalManual = await groupById(manualId);
  await page.getByLabel("人工要求").fill(handwritten);
  await button("亲自发送并启动").click();
  await expect(button("重新选择助理")).toBeVisible();
  assert.equal(sends.length, 5);
  const recorded = await groupById(manualId);
  assert.equal(recorded.digest, originalManual.digest);
  assert.equal(recorded.prompt, privateMemo);
  assert.equal(recorded.members[0].prompt, handwritten);
  assert.equal(recorded.members[0].taskId, null);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await open({ groupId: manualId, detail: null });
  await button("重新选择助理").click();
  await expect(page.locator(".review-question")).toContainText(handwritten);
  await page.getByLabel("成员助理").selectOption("codex");
  await button("重新预览").click();
  await expect(button("确认并发送")).toBeEnabled();
  await expect(page.locator(".review-materials")).toContainText(handwritten);
  await expect(page.locator(".review-materials")).not.toContainText(privateMemo);
  assert.equal(calls.findLast(c => c.method === "parallel.prepare").params.prompt, handwritten);
  assert.equal(sends.length, 5);
  await capture("21-manual-reopened");
  await button("撤回并修改").click();
  await expect(button("重新预览")).toBeEnabled();
  assert.deepEqual(await groupById(manualId), recorded);
  oldMemoGroup = manualId;
  await open({ groupId: manualId, detail: null });
  await button("重新选择助理").click();
  await page.getByLabel("成员助理").selectOption("codex");
  await expect(page.getByLabel("成员模型")).toHaveValue("codex-test");
  await expect(button("重新预览")).toBeDisabled();
  await expect(page.getByLabel("重新输入要求")).toHaveValue("");
  await page.getByLabel("重新输入要求").fill(handwritten);
  await expect(button("重新预览")).toBeEnabled();
  oldMemoGroup = "";
  console.log("PASS: accepted manual question survives pre-dispatch failure and reopening, retaining the original confirmed memo and digest");
  // A snapshot must be frozen again for a new reviewer. Original files can
  // change while the failed group remains in history.
  await open();
  await expect(preview).toBeEnabled();
  await page.getByLabel("评审材料").selectOption("snapshot");
  const longPrompt = "请逐条检查下列情况。\n" + Array.from({ length: 24 }, (_, i) => (i + 1) + ". 核对假期、加班及休息时间。").join("\n");
  await page.getByLabel("共同要求").fill(longPrompt);
  await preview.click();
  await button("确认并发送").click();
  await expect(button("重新选择助理")).toBeVisible({ timeout: 12000 });
  const snapshotId = calls.findLast(c => c.method === "parallel.confirm").params.groupId;
  const snapshotGroup = await groupById(snapshotId);
  await button("重新选择助理").click();
  await page.getByLabel("成员助理").selectOption("codex");
  await expect(button("重新预览")).toBeEnabled();
  await expect(button("重新预览")).toBeInViewport({ ratio: 1 });
  await writeFile(join(cwd, "notes.txt"), "updated while reselecting");
  await button("重新预览").click();
  await expect(page.getByRole("alert")).toContainText("原复核材料");
  await expect(button("确认并发送")).toHaveCount(0);
  const staleSnapshot = (await service.call("parallel.list", { sourceTaskId: task.id })).groups[0];
  assert.equal(staleSnapshot.setup, "failed");
  await capture("23-snapshot-stale");
  await expect(button("重新预览")).toBeEnabled();
  await writeFile(join(cwd, "notes.txt"), "never send this file");
  await button("重新预览").click();
  await expect(button("确认并发送")).toBeEnabled();
  await expect(button("确认并发送")).toBeInViewport({ ratio: 1 });
  await expect(button("撤回并修改")).toBeInViewport({ ratio: 1 });
  assert.equal(await page.locator(".review-question p").textContent(), longPrompt);
  await capture("24-snapshot-recovered");
  const longRequest = page.locator(".review-question p");
  assert.ok(await longRequest.evaluate(el => el.scrollHeight > el.clientHeight));
  await longRequest.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(button("确认并发送")).toBeInViewport({ ratio: 1 });
  const newSnapshot = (await service.call("parallel.list", { sourceTaskId: task.id })).groups[0];
  assert.equal(newSnapshot.setup, "draft");
  assert.deepEqual(await groupById(snapshotId), snapshotGroup);
  await page.keyboard.press("Escape");
  await service.call("parallel.close", { groupId: snapshotId, requestId: crypto.randomUUID() });
  await open({ groupId: newSnapshot.id, detail: null });
  await expect(button("确认并发送")).toBeDisabled();
  await expect(button("撤回预览")).toBeVisible();
  await assert.rejects(service.call("parallel.confirm", { groupId: newSnapshot.id, digest: newSnapshot.digest,
    requestId: crypto.randomUUID() }), e => e.code === "ERR_REVIEW_REPLACEMENT");
  await capture("25-reopened-blocked");
  await button("撤回预览").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  assert.equal((await groupById(newSnapshot.id)).setup, "closed");
  assert.equal(sends.length, 5);
  console.log("PASS: changed project snapshot rejected, identical snapshot accepted after withdrawal, long question preserved");
  setupFailure = false;
  deliveredFailure = true;
  await open({ lang: "en" });
  await button("Preview request").click();
  await button("Confirm and send").click();
  await expect(page.getByRole("alert")).toBeVisible({ timeout: 12000 });
  await expect(button("Choose another reviewer")).toHaveCount(0);
  const delivered = await groupById(calls.findLast(c => c.method === "parallel.confirm").params.groupId);
  assert.equal(delivered.members[0].turns[0].deliveryState, "delivered");
  await capture("22-delivered-failure");
  deliveredFailure = false;
  uncertain = true;
  await open();
  await preview.click();
  await visibility(true);
  await button("确认并发送").click();
  await expect.poll(() => uncertainEvent?.type).toBe("delivery.uncertain");
  const uncertainId = calls.findLast(c => c.method === "parallel.confirm").params.groupId;
  await expect(button("打开复核会话")).toBeVisible();
  // Count reads at the renderer boundary before a timer could have fired.
  // Playwright's own DOM assertion retries can be delayed under CPU contention.
  const pushedAt = Date.now();
  const wakeups = await page.evaluate(async ({ event, id }) => {
    const count = () => window.reads.filter(groupId => groupId === id).length;
    const before = count();
    window.emitReviewEvent({ hostId: "other", method: "events.push", params: event });
    window.emitReviewEvent({ hostId: "local", method: "events.push", params: { ...event, taskId: "unrelated" } });
    await Promise.resolve();
    await Promise.resolve();
    const unrelated = count() - before;
    window.emitReviewEvent({ hostId: "local", method: "events.push", params: event });
    await Promise.resolve();
    await Promise.resolve();
    return { unrelated, total: count() - before };
  }, { event: uncertainEvent, id: uncertainId });
  assert.deepEqual(wakeups, { unrelated: 0, total: 1 });
  await expect(page.getByText("请先打开复核会话核实送达状态，避免重复发送。")).toBeVisible({ timeout: 12000 });
  const pushDelayMs = Date.now() - pushedAt;
  await visibility(false);
  await expect(button("重新选择助理")).toHaveCount(0);
  await expect(button("重新检查并准备成员")).toHaveCount(0);
  await expect(button("打开复核会话")).toBeVisible();
  await capture("20-uncertain");
  const ambiguous = await groupById(calls.findLast(c => c.method === "parallel.confirm").params.groupId);
  assert.equal(ambiguous.status, "status_uncertain");
  assert.equal(sends.length, 7);
  assert.equal(calls.some(c => c.method === "parallel.retryMember"), false);
  uncertain = false;
  slow = true;
  await open();
  await preview.click();
  await visibility(true);
  await button("确认并发送").click();
  await expect.poll(() => slowReads).toBe(1);
  await visibility(false);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("alert")).toContainText("Review connection lost", { timeout: 8000 });
  const reconnectAt = Date.now();
  await page.evaluate(() => window.emitReviewEvent({
    hostId: "local", method: "host.connectionState", params: { state: "connected" },
  }));
  await expect(button("采纳这份答复")).toBeEnabled({ timeout: 12000 });
  assert.equal(slowReads, 3);
  assert.ok(readStarted[1] - readEnded[0] < 1300);
  assert.ok(readStarted[2] - reconnectAt < 1300);
  assert.equal(maxReads, 1);
  assert.equal(calls.filter(c => c.method === "parallel.confirm" && c.params.groupId === slowGroup).length, 1);
  assert.equal(sends.length, 8);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await capture("26-slow-complete");
  console.log("PASS: hidden rejection, serial slow reads through restore/focus, disconnect and reconnect without resending");
  assert.deepEqual(errors, []);
  if (evidence) await writeFile(join(evidence, "review-proof.json"), JSON.stringify({
    fixture: true, beforeAdoption, afterAdoption, narrowBefore, narrowAfter,
    failedGroup, recoveredId, originalUnchanged: true, delivery: previous.members[0].turns[0].deliveryState,
    recoveredMaterial: { messages: regenerated.eventIds.length, files: regenerated.attachments.length, question },
    manualConfirmations: 1, setupFailureReselect: true, uncertain: ambiguous.status,
    manualQuestionRecovered: recorded.members[0].prompt === handwritten, confirmedMemoUnchanged: recorded.prompt === privateMemo,
    staleReopenBlocked: true, slowReadMs: 1800, slowReads, maxReads,
    hiddenRefusalMs, simulatedVisibility: true, pushDelayMs, restoreDelayMs: readStarted[1] - readEnded[0],
    reconnectDelayMs: readStarted[2] - reconnectAt, reconnectConfirmedOnce: true,
    changedSnapshotBlocked: true, legacyMemoBlocked: true, staleReviewBlocked: true, longQuestionLines: longPrompt.split("\n").length,
    deliveredRetryOffered: false, uncertainRetryOffered: false, directRetryCalls: 0, errors,
  }, null, 2));
  console.log("PASS: setup failure can reselect, unknown delivery cannot retry");
  console.log("PASS: source pinning, no implicit dispatch, free-only model, selection, withdrawal, confirmation, adoption, one-click quoting, Escape without quoting, duplicate prevention, follow-up, history, manual prompt, host fallback, catalog retry, advanced modes, cross-provider author, file-only review, image preview and zoom, mismatch blocking");
} finally {
  refusal.resolve();
  interrupt.resolve();
  await app?.close();
  await service.shutdown();
  uploads.close();
  await makeWritableForCleanup(temp);
  await rm(temp, { recursive: true, force: true });
}
