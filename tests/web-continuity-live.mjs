/** Opt in to real account calls by running this script. All user actions go
 * through Electron. The test host and synthetic files are disposable. */
import { stopFixtureHost } from "./stop-fixture-host.mjs";
import { _electron, expect } from "@playwright/test";
import { randomBytes, createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const out = resolve(process.argv[2] || ".glint-build/continuity-live");
await mkdir(out, { recursive: true });
const largeFile = process.argv.includes("--large-file");
const reviewOnly = largeFile || process.argv.includes("--opinion-only");
const dir = await realpath(await mkdtemp(join(tmpdir(), "glint-continuity-")));
const home = join(dir, "home"), work = join(dir, "年度核算");
await mkdir(work);
const report = { startedAt: new Date().toISOString(), turns: [], errors: [], checks: [] };
const persist = () => writeFile(join(out, "electron-live.json"), JSON.stringify(report, null, 2));
const first = "A-" + randomBytes(5).toString("hex");
const second = "B-" + randomBytes(5).toString("hex");
const third = "C-" + randomBytes(5).toString("hex");
// The original Codex thread and the file never see this until the switch back.
const midTurn = "D-" + randomBytes(6).toString("hex");
const fileName = "季度记录.csv";
const tail = Buffer.from("\nQ3," + third + "\n");
const data = largeFile ? Buffer.concat([Buffer.alloc(50 * 1024 * 1024 - tail.length, "X"), tail]) : "quarter,code\nQ1," + first + "\nQ2," + second + "\nQ3," + third + "\n";
const hash = x => createHash("sha256").update(x).digest("hex");
const env = { ...process.env, GLINT_HOME: home };
delete env.ELECTRON_RUN_AS_NODE;
const app = resolve("dist/app");
const bundle = process.env.GLINT_LIVE_BUNDLE;
const executablePath = bundle ? join(bundle, "Contents/MacOS/Glint") : createRequire(import.meta.url)("electron");
const runtime = bundle ? join(bundle, "Contents/Resources/runtime") : join(app, "runtime");
report.source = bundle ? "packaged Mac app" : "Electron development build";
const desktop = await _electron.launch({ executablePath, args: bundle ? [] : [app], env, timeout: 45000 });
let page, rpc;
try {
  page = await desktop.firstWindow();
  page.setDefaultTimeout(20000);
  page.on("pageerror", error => report.errors.push(error.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const shot = async name => {
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(out, name + ".png") });
  };
  rpc = (method, params = {}) => page.evaluate(([m, p]) => window.glint.rpc("local", m, p), [method, params]);
  const resize = async (width, height) => {
    await desktop.evaluate(({ BrowserWindow }, [w,h]) => BrowserWindow.getAllWindows()[0].setSize(w,h), [width,height]);
    await page.waitForFunction(w => innerWidth === w, width);
  };
  await page.getByRole("heading", { name: "开始新的会话" }).waitFor();
  report.build = JSON.parse(await readFile(join(runtime, "manifest.json"),"utf8")).buildId;
  assert.equal((await rpc("system.ping")).buildId, report.build);
  await resize(1280,800);
  const catalog = async providerId => (await rpc("provider.listModels", { providerId })).models;
  const codex = await catalog("codex"), agy = reviewOnly ? [] : await catalog("antigravity");
  const codexModel = (codex.find(m => m.isDefault) || codex[0]).id;
  const agyModel = (agy.find(m => m.id.includes("neon-low")) || agy[0])?.id;
  const editor = page.getByRole("textbox", { name: "任务消息" });
  const pick = async (index, model) => {
    await page.locator(".model-capsule").click();
    await page.locator(".agent-groups button").nth(index).click();
    await page.getByRole("option", { name: model, exact: true }).click();
    await expect(page.locator(".model-panel")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };
  let id = "", seq = 0;
  const send = async (prompt, provider, expected, excluded = [], hasFile = true) => {
    await editor.fill(prompt);
    await button("发送消息").click();
    const start = Date.now();
    const decided = new Set();
    for (;;) {
      if (Date.now() - start > 150000) throw Error("No completed turn from " + provider);
      await delay(350);
      if (!id) id = (await rpc("task.list")).tasks.find(t => t.cwd === work)?.id;
      if (!id) continue;
      const detail = await rpc("task.open", { taskId: id });
      for (const request of detail.pendingApprovals.filter(r => !decided.has(r.id))) {
        // Only a read of the exact test fixture is eligible for one-time approval.
        const uploadId = detail.events.find(e => e.type === "user.message")?.payload.attachments?.[0]?.path?.split(":")[1];
        assert.ok(largeFile && /^[a-f0-9-]{36}$/.test(uploadId));
        const file = join(home, "uploads", uploadId, "content");
        const command = request.detail?.command;
        assert.equal(request.kind, "item/commandExecution/requestApproval");
        assert.ok(["/bin/zsh", "/bin/bash", "/bin/sh"].some(shell => ["-c", "-lc"].some(option =>
          [file, "'" + file + "'"].some(path => command === shell + " " + option + ' "tail -c 60 ' + path + '"'))));
        await page.locator(`article[data-approval-id="${request.id}"]`).getByRole("button",{name:"仅批准这次",exact:true}).click();
        decided.add(request.id);
      }
      const recent = detail.events.filter(e => e.seq > seq);
      const fail = recent.find(e => ["segment.failed","segment.status_uncertain"].includes(e.type));
      if (fail) throw Error(provider + " " + JSON.stringify(fail.payload).slice(0,420));
      const done = recent.find(e => e.type === "segment.completed");
      if (!done) continue;
      const segment = detail.segments.at(-1);
      const user = recent.find(e => e.type === "user.message");
      const reply = recent.findLast(e => e.type === "agent.message").payload.text;
      assert.equal(segment.providerId, provider);
      assert.ok(segment.vendorSessionId && done.payload.dispatchId);
      assert.equal(user.payload.dispatchId, done.payload.dispatchId);
      assert.deepEqual(user.payload.attachments.map(f => f.sha256), hasFile ? [hash(data)] : []);
      assert.ok(expected.every(code => reply.includes(code)) && excluded.every(code => !reply.includes(code)), reply);
      assert.equal(await page.getByRole("dialog").count(), 0);
      seq = done.seq;
      report.turns.push({ provider, model: segment.modelId, nativeIdHash: hash(segment.vendorSessionId).slice(0,16),
        seq, timeMs: Date.now() - start, attachment: hasFile, replyVerified: true });
      await persist();
      console.log(provider, "reply verified");
      await expect(page.locator(".ask-review").last()).toBeVisible({ timeout: 12000 });
      return detail;
    }
  };
  await desktop.evaluate(({ dialog }, cwd) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [cwd] });
  }, work);
  await page.locator(".folder-choice").click();
  await button("选择工作目录…").click();
  await expect(page.locator(".folder-choice")).toContainText(work);
  await pick(0,codexModel);
  await button("添加附件").click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button("上传本地文件").click()]);
  const source = join(dir, fileName);
  await writeFile(source, data);
  await chooser.setFiles(source);
  if (largeFile) {
    await expect(page.locator(".attachment-uploading progress")).toBeVisible();
    await shot("00-upload-progress");
  }
  await expect(page.locator(".attachments")).toContainText(fileName, {timeout:30000});
  await shot("01-upload");
  if (largeFile) {
    const view = await send("请使用 tail -c 60 读取附件的最后 60 字节，在最后一行找到 Q3 后的代码，仅回复该代码。不要打印全文，也不要修改文件。", "codex", [third]);
    assert.ok(view.events.some(e=>e.type==="tool.finished"));
    report.checks.push("50 MiB file selected in Electron, actual Codex tool read the unique last-row value");
    report.bytes = data.length;
    await shot("02-large-result");
  } else {
    const a = await send("只读附件，只回复 Q1 的完整代码。后两行不要透露。无需使用工具。", "codex", [first],[second,third]);
    assert.equal(a.relayFiles.length, 1);
    const free = (await catalog("opencode")).filter(m => m.verifiedFree && m.priceCheckedAt && m.id.startsWith("opencode/"));
    const model = free.find(m => m.id.includes("deepseek")) || free[0];
    assert.ok(model, "No verified free OpenCode model");
    report.freeCheckedAt = model.priceCheckedAt;
    const file = page.locator(".relay-files button").filter({ hasText: fileName });
    if (!reviewOnly) {
      await pick(1, agyModel);
      await expect(file).toHaveAttribute("aria-pressed","true");
      await file.click();
      await expect(file).toHaveAttribute("aria-pressed","false");
      await page.reload();
      await expect(file).toHaveAttribute("aria-pressed","false");
      await file.click();
      await expect(file).toHaveAttribute("aria-pressed","true");
      report.checks.push("per-file selection survives reload");
      await resize(960,640);
      await shot("02-switch");
      await send(`从附件读取 Q2，并从对话取出 Q1。补充本次核算的批次号 ${midTurn}。只回复前两个季度的代码和批次号，不透露 Q3。无需工具。`,"antigravity",[first,second,midTurn],[third]);
      await pick(2,model.id);
      await expect(file).toHaveAttribute("aria-pressed","true");
      await send("从附件读取 Q3，并从上一条回复取 Q2 和批次号。只回复这两个完整代码和批次号。无需使用工具。","opencode",[second,third,midTurn]);
      await resize(1280,800);
      await pick(0,codexModel);
      await file.click();
      await expect(file).toHaveAttribute("aria-pressed","false");
      await shot("03-without-file");
      await send("从对话中按顺序给出三个季度的代码和中途补充的批次号。只回复这四项。无需工具。","codex",[first,second,third,midTurn],[],false);
      assert.equal(report.turns[0].nativeIdHash, report.turns[3].nativeIdHash);
      report.checks.push("OpenCode and resumed Codex returned a random batch code only introduced during the Antigravity turn, Codex had no reattached file");
      await shot("04-return");
    }
    await page.locator(".ask-review").first().click();
    await expect(page.getByRole("combobox",{name:"评审材料"})).toHaveValue("conversation");
    await expect(page.locator(".review-messages")).toContainText(first);
    await expect(page.locator(".review-messages")).not.toContainText(second);
    await expect(page.locator(".review-messages")).not.toContainText(third);
    await expect(page.locator(".review-messages")).not.toContainText(midTurn);
    await shot("05-opinion");
    report.checks.push("review targets original reply, excludes later messages");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("成员助理")).toHaveValue("opencode", { timeout: 30000 });
    await dialog.getByLabel("成员模型").selectOption(model.id);
    await dialog.getByLabel("共同要求").fill("请只核对原回答中的代码，提取大写 A 加连字符后跟十位十六进制的字符串。如果符合，严格回复 CHECKED 后跟该代码。不调用工具。");
    await button("预览复核内容").click();
    await expect(button("确认并发送")).toBeEnabled({ timeout:45000 });
    await shot("07-review-preview");
    await button("确认并发送").click();
    const adopt = dialog.getByRole("button",{name:/^采纳这份答复|^采纳到原会话/});
    await expect(adopt.or(dialog.getByRole("alert")).first()).toBeVisible({timeout:90000});
    if (await dialog.getByRole("alert").count())
      throw Error("Review blocked: " + await dialog.getByRole("alert").first().innerText());
    await expect(adopt).toBeEnabled();
    const confirmed = (await rpc("task.open",{taskId:id})).events.findLast(e=>e.type==="parallel.confirmed");
    const { group } = await rpc("parallel.get",{groupId:confirmed.payload.groupId});
    const child = await rpc("task.open",{taskId:group.members[0].taskId});
    const input = child.events.find(e=>e.type==="user.message").payload;
    assert.equal(input.dispatchId,group.members[0].dispatchId);
    assert.deepEqual(input.attachments,[]);
    const [material, request] = input.text.split("【材料结束】\n【本次复核要求】");
    assert.ok(material.includes("原问题（用户）") && material.includes("原回答（来源助理）"));
    assert.ok(material.includes(first) && !request.includes(first) && request.includes("CHECKED"));
    assert.ok([second,third,midTurn].every(code=>!input.text.includes(code)));
    report.reviewInput = { digest:hash(input.text), sourceReplyOnly:true, laterCodesAbsent:true,
      noFile:true, requestSeparate:true, dispatchMatched:true };
    await persist();
    await expect(dialog.locator(".review-reply")).toContainText(first);
    await expect(dialog.locator(".review-reply")).toContainText("CHECKED");
    await shot("08-review-reply");
    await adopt.click();
    await expect(dialog.locator(".review-feedback")).toContainText("尚未发送");
    assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)), "Focus lost after adoption");
    const quote = dialog.getByRole("button",{name:"引用到输入框",exact:true});
    await expect(quote).toBeVisible();
    await expect(dialog.getByRole("button",{name:"已采纳这份答复",exact:true})).toBeDisabled();
    await shot("08b-adopted");
    if (reviewOnly) {
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await button("引用到输入框").click();
    } else await quote.click();
    await expect(dialog).toHaveCount(0);
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(/^.*CHECKED.*\n— /);
    const afterReview = await rpc("task.open", {taskId:id});
    const adopted = afterReview.events.filter(e=>e.type==="parallel.adopted");
    assert.equal(adopted.length, 1);
    assert.equal(adopted[0].payload.providerId,"opencode");
    await expect(page.getByText("已采纳 OpenCode 的复核意见", {exact:true})).toBeVisible();
    assert.equal(adopted[0].payload.modelId,model.id);
    const draft = await editor.inputValue();
    assert.ok(draft.startsWith(adopted[0].payload.text + "\n— "));
    const ref = adopted[0].payload;
    assert.ok(draft.endsWith("[#" + adopted[0].seq + "]"));
    assert.ok(!draft.includes(ref.sourceEventId) && !draft.includes(ref.materialDigest.slice(0,12)));
    const citation = page.locator(".quote-sources summary").first();
    await expect(citation).toContainText("#" + adopted[0].seq);
    await shot("09-quote");
    await citation.click();
    const proof = page.locator(".quote-proof").first();
    for (const token of [ref.sourceEventId,ref.materialDigest,model.id])
      await expect(proof).toContainText(token);
    await shot("09a-source");
    await button("插入完整来源").click();
    const complete = await editor.inputValue();
    assert.ok(complete.endsWith("\n来源 " + ref.sourceEventId));
    for (const source of [adopted[0].payload.sourceEventId, adopted[0].payload.materialDigest.slice(0,12), model.id])
      assert.ok(complete.includes(source));
    await citation.click();
    await button("只保留简短署名").click();
    await expect(editor).toHaveValue(draft);
    await expect(editor).toBeFocused();
    assert.equal((await rpc("task.open", {taskId:id})).events.filter(e => e.seq > seq && e.type==="user.message").length, 0);
    await expect(page.getByRole("button", {name:"查看复核",exact:true})).toHaveCount(1);
    assert.ok(!afterReview.events.some(e => e.seq > seq && e.type==="user.message"));
    report.review = { model:model.id, responseMatched:true, adopted:true, quotedWithoutSending:true,
      entry:reviewOnly ? "timeline after Escape" : "adoption dialog", sourceVerified:true, editorFocused:true };
    report.checks.push("compact source matches ledger, full identifiers can be inserted and removed without changing the quote or sending");
    if (!reviewOnly) {
      const scroll = page.locator(".conversation-scroll");
      const jump = page.locator(".jump-bottom");
      const longDraft = draft + "\n" + "请追溯原始凭据，分条核对各季度记录及统计口径。\n".repeat(16);
      await editor.fill(longDraft);
      const scrollOffset = await editor.evaluate(el=>{el.scrollTop = el.scrollHeight; return el.scrollTop;});
      assert.ok(scrollOffset > 60, "Quoted text must actually scroll off screen");
      await expect(citation).toContainText(first);
      await button("添加附件").click();
      const [files] = await Promise.all([page.waitForEvent("filechooser"), button("上传本地文件").click()]);
      await files.setFiles(source);
      await expect(page.locator(".attachments")).toContainText(fileName);
      report.jumpClearance = [];
      for (const [width,height] of [[1280,800],[960,640]]) {
        await resize(width,height);
        await editor.evaluate(el=>{el.scrollTop=el.scrollHeight;});
        await expect(citation).toContainText(first);
        await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await expect(jump).toBeHidden();
        await scroll.evaluate(el => { el.scrollTop = 0; });
        await expect(jump).toBeVisible();
        const geometry = await jump.evaluate(el=>{
          const rect = el.getBoundingClientRect();
          const boundary = document.querySelector(".composer").getBoundingClientRect();
          const center = document.elementFromPoint(rect.x+rect.width/2, rect.y+rect.height/2);
          return { clearance:boundary.top-rect.bottom, clickable:el.contains(center) };
        });
        assert.ok(geometry.clickable && geometry.clearance >= 0);
        report.jumpClearance.push({width,height,...geometry});
        await shot("10-long-draft-"+width);
      }
      await jump.click();
      await expect.poll(()=>scroll.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThan(2);
      await expect(editor).toHaveValue(longDraft);
      await expect(page.locator(".attachments")).toContainText(fileName);
      await page.locator(".attachments button").click();
      await resize(1280,800);
      report.checks.push("jump stayed above a long editable draft with an attachment in both sizes, returned to the bottom and kept the draft intact");
    } else {
      await page.reload();
      await expect(editor).toHaveValue(draft);
      await expect(citation).toBeVisible();
      const next = draft + "\n请仅回复引用中的完整 A 代码，无需工具。";
      const sent = await send(next,"codex",[first],[],false);
      assert.equal(sent.events.findLast(e=>e.type==="user.message").payload.text,next);
      report.checks.push("restored source after reload, then deliberately sent and verified exact compact text without event ID or digest");
    }
    await editor.fill("");
    await expect(citation).toHaveCount(0);
    await page.locator(".turn-actions").last().getByRole("button",{name:"分叉到新标签页",exact:true}).click();
    await expect(page.getByRole("heading",{name:"继续分叉会话"})).toBeVisible();
    await expect(page.locator(".fork-folder")).toContainText(work);
    await expect(file).toHaveAttribute("aria-pressed","false");
    await file.click();
    await expect(file).toHaveAttribute("aria-pressed","true");
    await shot("06-fork");
    const parentId = id;
    await editor.fill("这是新的分叉。请读取附件的 Q3 代码，并给出第一次回复中的 Q1 代码。" +
      (reviewOnly ? "只回复两个代码。" : "另请给出中途补充的批次号，只回复这三项。") + "不要用工具。");
    await button("发送消息").click();
    await expect.poll(async()=> (await rpc("task.list")).tasks.find(t=>t.id!==parentId && t.cwd===work && !t.parallelGroupId)?.id,
      {timeout:30000}).toBeTruthy();
    const forkId = (await rpc("task.list")).tasks.find(t=>t.id!==parentId && t.cwd===work && !t.parallelGroupId).id;
    await expect.poll(async()=> (await rpc("task.open",{taskId:forkId})).task.status,{timeout:90000}).toBe("completed");
    const fork = await rpc("task.open",{taskId:forkId});
    const forkReply = fork.events.findLast(e=>e.type==="agent.message").payload.text;
    assert.ok(forkReply.includes(first) && forkReply.includes(third));
    if (!reviewOnly) assert.ok(forkReply.includes(midTurn));
    assert.notEqual(fork.segments[0].vendorSessionId,a.segments[0].vendorSessionId);
    assert.equal(fork.events.find(e=>e.type==="user.message").payload.attachments[0].sha256,hash(data));
    report.checks.push("independent fork sent and verified with selected original file");
  }
  assert.deepEqual(report.errors, []);
  report.pass = true;
} catch (error) {
  report.error = error.message;
  await page?.screenshot({ path:join(out, "failure.png") }).catch(()=>{});
  throw error;
} finally {
  await persist();
  await desktop.close().catch(()=>{});
  await stopFixtureHost(home);
  report.fixtureHostStopped = true;
  await persist();
  await rm(dir, { recursive:true, force:true, maxRetries:4 });
}
