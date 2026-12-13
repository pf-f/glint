/** Run with node tests/web-research-flow.mjs --live [output-dir] after pnpm build.
 * Two real Codex turns, using the built-in sample or --csv for a synthetic drag-and-drop dataset. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron, expect } from "@playwright/test";
import { stopFixtureHost } from "./stop-fixture-host.mjs";

if (process.argv[2] !== "--live") throw Error("Pass --live to run two real Codex turns.");
const out = resolve(process.argv[3] || ".glint-build/research-qa/live");
await mkdir(out, { recursive: true });
const app = resolve("dist/app");
const manifest = JSON.parse(await readFile(join(app, "runtime/manifest.json"), "utf8"));
const report = { build: manifest.buildId, startedAt: new Date().toISOString(), turns: [], screenshots: [], errors: [] };
const persist = () => writeFile(join(out, "research-live.json"), JSON.stringify(report, null, 2));
const hash = value => createHash("sha256").update(value).digest("hex");
const dir = await realpath(await mkdtemp(join(tmpdir(), "glint-renderer-")));
const home = join(dir, "home");
const env = { ...process.env, GLINT_HOME: home };
delete env.ELECTRON_RUN_AS_NODE;
let desktop, page;
try {
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)("electron"), args: [app], env, timeout: 45000,
  });
  assert.equal(await desktop.evaluate(({ app }) => app.getPath("userData")), join(home, "desktop"));
  page = await desktop.firstWindow();
  page.setDefaultTimeout(18000);
  page.on("pageerror", e => report.errors.push(e.message));
  const rpc = (method, args = {}) =>
    page.evaluate(([m, p]) => window.glint.rpc("local", m, p), [method, args]);
  const button = name => page.getByRole("button", { name, exact: true });
  const editor = page.getByRole("textbox", { name: "任务消息" });
  const cards = page.locator(".research-result");
  async function display(width, height, theme) {
    await desktop.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
    await page.waitForFunction(w => innerWidth === w, width);
    await page.locator(".sidebar-tools").getByRole("button", { name: /^设置/ }).click();
    await button("外观与交互").click();
    await page.getByRole("combobox", { name: "theme" }).selectOption(theme);
    await button("关闭").click();
    await expect(page.locator("html")).toHaveAttribute("data-resolved-theme", theme);
  }
  async function shot(name) {
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    await page.waitForTimeout(200);
    const size = await page.evaluate(() => {
      const frame = "html, .conversation, .conversation-scroll, .composer, .compose-controls, .research-result, .research-check-body";
      const overflow = [...document.querySelectorAll(frame)]
        .filter(el => el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.className || el.tagName, el.clientWidth, el.scrollWidth]);
      return { width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.resolvedTheme, overflow };
    });
    report.screenshots.push({ name, ...size });
    await page.screenshot({ path: join(out, name + ".png") });
    assert.deepEqual(size.overflow, []);
  }
  await editor.waitFor();
  assert.equal((await rpc("system.ping")).buildId, manifest.buildId);
  assert.equal((await rpc("task.list")).tasks.length, 0);
  await display(1280, 800, "light");
  const { models } = await rpc("provider.listModels", { providerId: "codex" });
  const model = models.find(m => m.isDefault) || models[0];
  assert.ok(model, "No Codex model available");
  await page.locator(".model-capsule").click();
  await page.locator(".agent-groups button").first().click();
  await page.getByRole("option", { name: model.id, exact: true }).click();
  await page.getByRole("combobox", { name: "权限", exact: true }).selectOption("read_only");
  await page.locator(".research-start").click();
  await editor.fill("分析下列数据");
  await page.locator(".research-clipboard").click();
  const paste = page.locator(".research-paste-body");
  await expect(paste.locator("textarea")).toBeFocused();
  await expect(paste.locator("button")).toBeDisabled();
  await paste.locator("textarea").fill("group\treading\nA\t1\nB\t0\n");
  await expect(paste.locator("select option:checked")).toContainText("TSV");
  await shot("00-paste");
  await paste.locator("button").click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("分析下列数据\n\n```tsv\ngroup\treading\nA\t1\nB\t0\n```");
  assert.equal((await rpc("task.list")).tasks.length,0);
  await editor.fill("");
  const csv = process.argv[4] === "--csv";
  let original, csvText, dragged;
  if (csv) {
    csvText="group,temperature_C\nQuartz,0\nQuartz,4\nQuartz,2\nNickel,-8\nNickel,-2\nNickel,\nCopper,8\nCopper,16\nCopper,0\nGlass,-1\nGlass,0\nGlass,1\n";
    dragged = join(dir,"实验批次-模拟.csv");
    await writeFile(dragged, csvText);
    const dragSession=await page.context().newCDPSession(page);
    const bounds = await editor.boundingBox();
    const x = Math.round(bounds.x + bounds.width/2),y=Math.round(bounds.y+bounds.height/2);
    for(const type of ["dragEnter","dragOver","drop"]) await dragSession.send("Input.dispatchDragEvent",{
      type,x,y,data:{items:[],files:[dragged],dragOperationsMask:1}});
    await expect(page.locator(".drop-overlay")).toHaveCount(0);
    await expect(page.locator(".attachments button")).toHaveCount(1);
    await dragSession.detach();
    original="请分析附件中的模拟温度数据，计算每组平均温度，忽略空值但保留 0，并说明缺失值处理。只用 group 原名和平均温度（°C）两列，按文件首次出现顺序绘制柱状图。请用中文，注明来源是模拟数据及文件名。";
    await editor.fill(original);
    await shot("01-csv");
  } else {
    await page.locator(".research-example").click();
    await expect(editor).toHaveValue(/模拟/);
    original = await editor.inputValue();
    for (const token of ["10", "12", "14", "18", "21", "24", "16", "26", "28", "MPa"])
      assert.ok(original.includes(token), "Missing built-in sample value " + token);
    await shot("01-example");
  }
  assert.equal((await rpc("task.list")).tasks.length, 0);

  let taskId, previous = 0;
  const open = () => rpc("task.open", { taskId });
  async function send(prompt, sourceSeq) {
    const start = Date.now();
    await button("发送消息").click();
    for (;;) {
      if (Date.now() - start > 150000) throw Error("No completed Codex reply");
      await sleep(400);
      taskId ||= (await rpc("task.list")).tasks[0]?.id;
      if (!taskId) continue;
      const detail = await open();
      assert.equal(detail.pendingApprovals.length, 0, "Synthetic data needs no approval");
      const events = detail.events.filter(e => e.seq > previous);
      const failed = events.find(e => /^(segment\.(failed|interrupted|status_uncertain)|delivery\.(rejected|uncertain))$/.test(e.type));
      if (failed) throw Error(failed.type + " " + (failed.payload.errorCode || ""));
      const done = events.find(e => e.type === "segment.completed");
      if (!done) continue;
      const user = events.find(e => e.type === "user.message");
      const answer = events.findLast(e => e.type === "agent.message");
      const segment = detail.segments.find(s => s.id === done.segmentId);
      assert.equal(segment.providerId, "codex");
      assert.equal(segment.permissionMode, "read_only");
      assert.ok(segment.vendorSessionId && done.payload.dispatchId);
      assert.equal(user.payload.text, prompt.trim());
      if (csv && !previous) {
        assert.equal(user.payload.attachments.length,1);
        assert.equal(user.payload.attachments[0].sha256,hash(csvText));
        report.uploadMatched=true;
      } else assert.deepEqual(user.payload.attachments, []);
      assert.ok(!answer.payload.incomplete);
      for (const { payload } of [user, answer]) {
        assert.equal(payload.dispatchId, done.payload.dispatchId);
        assert.equal(payload.research.version, 1);
        assert.equal(payload.research.sourceSeq, sourceSeq);
      }
      previous = done.seq;
      report.turns.push({
        model: segment.modelId, nativeIdHash: hash(segment.vendorSessionId).slice(0, 16),
        sourceSeq, seq: answer.seq, answerHash: hash(answer.payload.text), timeMs: Date.now() - start,
      });
      await persist();
      const card = page.locator('.research-result[data-seq="' + answer.seq + '"]');
      await expect(card.locator('svg[role="img"]')).toBeVisible({ timeout: 12000 });
      return { card, seq: answer.seq };
    }
  }
  async function checkTable(card, expected) {
    await card.locator('button[data-view="table"]').click();
    const rows = card.locator(".research-table tbody tr");
    await expect(rows).toHaveCount(expected.length);
    const data = await rows.evaluateAll(lines => lines.map(row => [...row.cells].map(c => c.textContent.trim())));
    assert.ok(data.every(row => row.length === 2));
    assert.deepEqual(data.map(([group, mean]) => [group, Number(mean)]), expected);
  }
  const means = csv ? [["Quartz",2],["Nickel",-5],["Copper",8],["Glass",0]] : [["A", 12], ["B", 21], ["C", 14], ["D", 26]];
  const descending = csv ? [means[2],means[0],means[3],means[1]] : [means[3], means[1], means[2], means[0]];
  const first = await send(original);
  if (csv) await writeFile(dragged, "group,temperature_C\nQuartz,9999\n");
  else {
    await expect(page.locator(".research-paste")).toHaveCount(1);
    await page.locator(".research-paste summary").click();
    await expect(page.locator(".research-paste pre")).toContainText("D,28");
    await page.locator(".research-paste summary").click();
  }
  async function recalculate(card, expected, addNote = false) {
    const panel = page.locator(".research-check-body");
    const earlier = await open();
    await card.locator(".research-check").click();
    await expect(panel.locator(".check-source")).toContainText("#" + first.seq);
    await expect(panel.locator(".check-meta")).toContainText("12 行");
    if (csv) await expect(panel.locator(".check-meta code")).toHaveAttribute("title",hash(csvText));
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog")).toHaveCount(1);
    const dropsBlocked = await panel.evaluate(el => {
      const dataTransfer=new DataTransfer();
      dataTransfer.items.add(new File(["a,b\nx,9"], "ignored.csv", {type:"text/csv"}));
      return ["dragover","drop"].every(type => !el.dispatchEvent(new DragEvent(type,
        { bubbles:true, cancelable:true, dataTransfer })));
    });
    assert.ok(dropsBlocked);
    await expect(page.locator(".drop-overlay,.attachments button")).toHaveCount(0);
    await panel.locator(".check-run").click();
    const rows = panel.locator("tbody tr");
    await expect(panel.locator('tr[data-status="match"]')).toHaveCount(4);
    const checked = await rows.evaluateAll(lines => lines.map(row => [...row.cells].map(c => c.textContent.trim())));
    assert.deepEqual(checked.map(([group, , , calculated]) => [group, Number(calculated)]),expected);
    for (const [group, counts] of checked) assert.equal(counts, group === "Nickel" ? "2 / 1" : "3 / 0");
    await shot(addNote ? "08-recheck" : "02a-matched");
    if (addNote) {
      await panel.locator('select[name=operation]').selectOption("min");
      await expect(rows).toHaveCount(0);
      await panel.locator(".check-run").click();
      await expect(panel.locator('tr[data-status="different"]')).toHaveCount(4);
      await shot("09-differences");
      await panel.locator(".check-ask").click();
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue(/^保留我的草稿[\s\S]*最小值[\s\S]*4 处差异/);
      await expect(page.locator(".research-mode")).toContainText("#" + report.turns[1].seq);
    } else {
      await page.keyboard.press("Escape");
      await expect(card.locator(".research-check")).toBeFocused();
    }
    await expect(panel).toHaveCount(0);
    assert.equal((await open()).events.filter(e=>e.type==="user.message").length,
      earlier.events.filter(e=>e.type==="user.message").length);
  }
  await expect(first.card.locator("svg rect.research-mark")).toHaveCount(csv ? 3 : 4);
  await expect(first.card.locator(".research-measure")).toContainText(csv ? /°C|℃/ : "MPa");
  await shot("02-means");
  await recalculate(first.card, means);
  await checkTable(first.card, means);
  const more = first.card.locator(".research-info");
  await more.click();
  await expect(first.card.locator("dl")).toContainText(/模拟|仿真/);
  await shot("03-table");
  await more.click();
  await first.card.locator('button[data-view="line"]').click();
  await expect(first.card.locator("svg circle.research-mark")).toHaveCount(4);
  await display(960, 640, "dark");
  await shot("04-line");
  const revision = "请按均值从高到低排列，保留两列与每组原数值，改用折线图。仍须注明模拟数据和单位，不调用工具。";
  await editor.fill(revision);
  await first.card.locator(".research-revise").click();
  await expect(editor).toHaveValue(revision);
  await expect(editor).toBeFocused();
  await expect(page.locator(".research-mode")).toContainText("#" + first.seq);
  await shot("05-revise");
  assert.equal((await open()).events.filter(e => e.type === "user.message").length, 1);
  await display(1280, 800, "dark");
  const second = await send(revision, first.seq);
  await expect(second.card.locator(".research-origin")).toContainText("#" + first.seq);
  await expect(second.card.locator("svg circle.research-mark")).toHaveCount(4);
  await shot("06-revised");
  await checkTable(second.card, descending);
  await page.reload();
  await expect(cards).toHaveCount(2, { timeout: 15000 });
  await second.card.locator(".research-origin").click();
  await expect(first.card).toBeFocused();
  await expect(first.card).toBeInViewport();
  await checkTable(first.card, means);
  await checkTable(second.card, descending);
  await display(960, 640, "dark");
  await editor.fill("保留我的草稿");
  await recalculate(second.card, descending, true);
  const after = await open();
  for (const kind of ["user.message", "agent.message"])
    assert.equal(after.events.filter(e => e.type === kind).length, 2);
  assert.deepEqual(after.events.filter(e => e.type === "agent.message").map(e => hash(e.payload.text)),
    report.turns.map(turn => turn.answerHash));
  assert.deepEqual(report.errors, []);
  report.checks = { means, descending, source: csv ? "uploaded CSV" : "message CSV", recomputed: true, differencesDraft: true, originalUnchanged: true, manualSendOnly: true, reloaded: true };
  report.pass = true;
} catch (error) {
  report.error = error.message;
  await page?.screenshot({ path: join(out, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await desktop?.close().catch(() => {});
  try {
    await stopFixtureHost(home);
    report.fixtureHostStopped = true;
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  } finally {
    await persist();
  }
}
console.log("PASS: two real Codex turns, known means, linked revision, reload, both themes, no overflow");
