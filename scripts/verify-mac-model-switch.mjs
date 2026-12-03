// Requires an already-running Host from the given Mac bundle. Uses the user's
// existing Codex login, one new QA project, and a separate window profile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron } from "@playwright/test";
import { HostConnection } from "../packages/daemon/src/transport.ts";

if (process.platform !== "darwin" || !process.argv.includes("--live") || !process.argv[2]?.endsWith(".app") || !process.argv[3])
  throw Error("Usage: node --import tsx scripts/verify-mac-model-switch.mjs /path/Glint.app /path/receipt.json --live");
const app = await realpath(process.argv[2]), receipt = resolve(process.argv[3]);
const manifest = JSON.parse(await readFile(join(app, "Contents/Resources/runtime/manifest.json"), "utf8"));
const data = await realpath(join(homedir(), ".glint"));
const lock = JSON.parse(await readFile(join(data, "state/daemon.lock"), "utf8"));
const host = new HostConnection(lock.port, lock.port, () => {}, () => {});
const hash = (s) => createHash("sha256").update(s).digest("hex");
const run = await realpath(await mkdtemp(join(tmpdir(), "glint-model-qa-")));
const project = join(run, "model-switch");
const result = { version: manifest.version, build: manifest.buildId, app,
  appSha256: hash(await readFile(join(app, "Contents/Resources/app.asar"))),
  project, started: new Date().toISOString(), turns: [], pass: false };
await mkdir(project);
await mkdir(join(project, "materials"));
await writeFile(join(project, "materials", "sample.txt"), "Glint menu QA\n");
await mkdir(dirname(receipt), { recursive: true });
const persist = () => writeFile(receipt, JSON.stringify(result, null, 2) + "\n");
async function until(read, condition, label, timeout = 120000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (condition(value)) return value;
    await sleep(240);
  }
  throw Error("Timed out: " + label);
}
let desktop, id;
try {
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", app]);
  const hello = await host.hello((await readFile(join(data, "state/auth-token"), "utf8")).trim());
  assert.equal(hello.buildId, manifest.buildId, "Use the upgraded Host; do not switch the user's running Host here");
  assert.equal((await host.call("system.ping", {})).buildId, manifest.buildId);
  const login = await host.call("provider.loginEnvironment", { providerId: "codex" });
  assert(!Object.values(login.env || {}).includes(join(data, "provider-state/codex")));
  assert(!login.args.some(arg => arg.includes("cli_auth_credentials_store")));
  const sqliteHome = login.env?.CODEX_SQLITE_HOME || login.env?.CODEX_HOME || join(homedir(), ".codex");
  const versions = (await readdir(sqliteHome)).map(name => /^state_(\d+)\.sqlite$/.exec(name))
    .filter(Boolean).sort((a,b) => Number(b[1]) - Number(a[1]));
  assert(versions.length, "The personal Codex index is required to verify visible thread identities");
  function projectThreads() {
    const db = new DatabaseSync(join(sqliteHome, versions[0][0]), {readOnly:true, timeout:3000});
    try {
      return db.prepare("SELECT id FROM threads WHERE cwd IN (?, ?)").all(project, project.replace(/^\/private\/var\//, "/var/"))
        .map(row => hash(row.id)).sort();
    } finally { db.close(); }
  }
  assert.deepEqual(projectThreads(), []);
  const catalog = await host.call("provider.listModels", { providerId: "codex", cwd: project, forceRefresh: true, });
  const offered = catalog.models.filter(m => m.reasoningEfforts?.length > 1);
  const candidates = offered.filter(m => !m.isDefault);
  const a = candidates.find(m => m.id === "gpt-5.6-luna") || candidates.find(m => m.id === "gpt-6.2-sol") || candidates[0];
  const b = offered.find(m => m !== a && m.id === "gpt-6.2-sol") || offered.find(m => m !== a);
  assert(a && b && a.id !== b.id);
  const aEffort = a.reasoningEfforts.find(v => v === "low" && v !== a.defaultReasoningEffort)
    || a.reasoningEfforts.find(v => v !== a.defaultReasoningEffort);
  const bEffort = b.reasoningEfforts.find(v => v !== aEffort && v !== b.defaultReasoningEffort)
    || b.reasoningEfforts.find(v => v !== aEffort);
  assert(aEffort && bEffort);
  result.selected = [a, b].map(m => ({ model:m.id, defaultModel:m.isDefault, offeredEfforts:m.reasoningEfforts, defaultEffort:m.defaultReasoningEffort }));
  await host.call("workspace.update", { cwd:project, displayName:"Glint · Mac 模型切换验收", requestId:randomUUID() });
  await persist();

  const env = { ...process.env };
  delete env.GLINT_HOME;
  delete env.ELECTRON_RUN_AS_NODE;
  const profilePath = join(run, "window");
  desktop = await _electron.launch({ executablePath:join(app, "Contents/MacOS/Glint"),
    args:["--user-data-dir=" + profilePath], env, timeout:60000 });
  assert.equal(await desktop.evaluate(({app}) => app.getPath("userData")), profilePath);
  const page = await desktop.firstWindow({ timeout:45000 });
  page.setDefaultTimeout(20000);
  const buttons = (name) => page.getByRole("button", { name });
  const projectButton = buttons(new RegExp("(在此目录新建任务|New task in folder) · .*" + run.split("/").pop() + "/model-switch"));
  await projectButton.click();
  const agent = page.getByRole("combobox", { name:/选择助理|Choose agent/ });
  await agent.selectOption("codex");
  const capsule = buttons(/^(模型与思考强度|Model and reasoning effort)$/);
  const search = page.getByRole("combobox", { name:/^(搜索模型|Search models)$/ });
  const level = page.getByRole("combobox", { name:/^(思考强度|Reasoning effort)$/ });
  const editor = page.getByRole("textbox", { name:/^(任务消息|Task message)$/ });
  async function pick(model, effort) {
    const draft = await editor.inputValue();
    await capsule.click();
    await search.fill(model.id);
    const option = page.getByRole("option", { name:model.id, exact:true });
    await option.waitFor();
    await option.click();
    assert.equal(await option.getAttribute("aria-selected"), "true");
    if (effort) await level.selectOption(effort);
    if (!result.pickerCapture) {
      result.pickerCapture = "codex-quick-model-picker.png";
      await page.locator(".model-panel").screenshot({path:join(dirname(receipt), result.pickerCapture)});
    }
    assert.equal(await page.locator(".model-panel").getByRole("button", {name:/^(完成|Done)$/}).count(), 0);
    await editor.click();
    await page.locator(".model-panel").waitFor({state:"hidden"});
    assert(await editor.evaluate(e => document.activeElement === e));
    assert.equal(await editor.inputValue(), draft);
    await until(() => capsule.textContent(), text => text.includes(model.id), "model selection");
  }
  // An installed Codex may consult its bundled client instructions on a fresh
  // thread. The QA allows only these literal, read-only commands in its own cwd.
  const bundledSkill = join(homedir(), ".codex/plugins/cache/openai-curated-remote/superpowers/7.0.1/skills/using-superpowers");
  const approvedReads = new Set([
    "/bin/zsh -lc \"sed -n '1,240p' " + bundledSkill + "/SKILL.md\"",
    "/bin/zsh -lc \"sed -n '1,220p' " + bundledSkill + "/references/codex-tools.md\"",
  ]);
  const isBundledRead = detail => detail?.cwd === project && approvedReads.has(detail?.command);
  const snapshot = async () => {
    const data = await host.call("task.open", { taskId:id, limit:400 });
    for (const approval of data.pendingApprovals) {
      if (approval.kind !== "item/commandExecution/requestApproval" || !isBundledRead(approval.detail))
        throw Error("Unexpected approval in the acceptance task: " + approval.kind);
      await host.call("approval.resolve", {approvalId:approval.id, decision:"allow_once"});
    }
    return data;
  };
  const count = d => d.events.filter(e => e.type === "delivery.dispatching").length;
  async function sendTurn(model, effort, message, marks, newSession = false) {
    const n = result.turns.length + 1;
    const click = performance.now();
    if (newSession) {
      await capsule.click();
      await buttons(/^(完整交接设置…|Full handoff settings…)$/).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("combobox", {name:/^(接手会话|Provider session)$/}).selectOption("new");
      await dialog.locator("textarea").fill(message);
      await dialog.getByRole("button", {name:/^(预览交接内容|Review handoff)$/}).click();
      await dialog.locator(".route-summary").getByText(/新开助理会话|Start a new native session/).waitFor();
      await dialog.getByRole("button", {name:/^(确认新工作段|Confirm next segment)$/}).click();
    } else {
      await editor.fill(message);
      await buttons(/^(发送消息|Send message)$/).click();
    }
    if (!id) {
      const rows = await until(() => host.call("task.list", { cwd:project }), v => v.tasks.some(t => t.cwd === project), "new task");
      id = rows.tasks.find(t => t.cwd === project).id;
      result.taskId = id;
    }
    const info = await until(snapshot, d => {
      if (d.segments.length < n) return false;
      const seg = d.segments.at(-1);
      if (["failed", "status_uncertain", "interrupted"].includes(seg.status)) {
        const failure = d.events.findLast(e => e.segmentId === seg.id && e.type === "segment.failed")?.payload;
        throw Error("Native turn " + n + ": " + seg.status + " " + (failure?.errorCode || failure?.message || ""));
      }
      return seg.status === "completed";
    }, "completed segment " + n, 180000);
    const segment = info.segments[n - 1];
    const events = info.events.filter(e => e.segmentId === segment.id);
    const native = events.findLast(e => e.type === "provider.session")?.payload;
    const answers = events.filter(e => e.type === "agent.message").map(e => e.payload.text).join("\n");
    const tx = events.findLast(e => e.type === "delivery.dispatching");
    const rx = events.findLast(e => e.type === "delivery.received");
    const outcome = { index:n, model:segment.modelId, requested:native?.requestedReasoningEffort, confirmed:native?.confirmedReasoningEffort,
      nativeModel:native?.modelId, nativeSessionSha256:hash(segment.vendorSessionId || ""), nativeTurnSha256:hash(segment.vendorTurnId || ""),
      elapsedMs:Math.round(performance.now() - click), hostDuration:segment.duration, responseSha256:hash(answers), correct:marks.map(m => answers.includes(m)),
      countedHostDispatches:count(info), deliveryMatched: !!tx && !!rx && tx.payload.dispatchId === rx.payload.dispatchId,
      tools:events.filter(e => e.type === "tool.started").length };
    result.turns.push(outcome);
    await persist();
    assert.ok(segment.vendorSessionId && segment.vendorTurnId);
    assert.equal(outcome.model, model.id);
    assert.equal(outcome.nativeModel, model.id);
    assert.equal(segment.reasoningEffort, effort);
    assert.equal(outcome.requested, effort);
    assert.equal(outcome.confirmed, effort, "Upstream must confirm the requested level");
    assert.equal(outcome.deliveryMatched, true);
    assert.equal(outcome.countedHostDispatches, n);
    const allowedTools = new Set(events.filter(e => e.type === "approval.requested" && isBundledRead(e.payload.detail))
      .map(e => e.payload.detail.itemId));
    assert(events.filter(e => e.type === "tool.started").every(e => allowedTools.has(e.payload.id)),
      "Only explicitly checked bundled client instructions may be read");
    outcome.bundledInstructionReads = allowedTools.size;
    assert(outcome.correct.every(Boolean));
    return info;
  }
  const first = randomBytes(8).toString("hex"), second = randomBytes(8).toString("hex");
  await editor.fill("@");
  const reference = page.locator(".compose-menu");
  await reference.getByRole("button", {name:"materials",exact:true}).click();
  await reference.getByRole("button", {name:"sample.txt",exact:true}).waitFor();
  await editor.click();
  assert(await editor.evaluate(e => document.activeElement === e));
  assert.equal(await editor.inputValue(), "@");
  await editor.fill("/");
  await editor.press("ArrowDown");
  assert(await reference.evaluate(el => el.contains(document.activeElement)));
  await page.keyboard.press("Escape");
  assert(await editor.evaluate(el => document.activeElement === el));
  const cdp = await page.context().newCDPSession(page);
  await editor.fill("保");
  await cdp.send("Input.imeSetComposition", {text:"liu",selectionStart:3,selectionEnd:3});
  await cdp.send("Input.insertText", {text:"留"});
  await cdp.send("Input.dispatchKeyEvent", {type:"keyDown",key:"Enter",code:"Enter",text:"\r",windowsVirtualKeyCode:13});
  await cdp.send("Input.dispatchKeyEvent", {type:"keyUp",key:"Enter",code:"Enter",windowsVirtualKeyCode:13});
  assert.equal(await editor.inputValue(), "保留");
  await cdp.detach();
  await editor.fill("看看模型，先保留这份草稿");
  await capsule.click();
  await search.fill(a.id);
  await search.dispatchEvent("keydown", {key:"Escape", isComposing:true});
  assert(await search.isVisible());
  await search.press("ArrowDown");
  await search.press("Enter");
  await search.press("Escape");
  await page.locator(".model-panel").waitFor({state:"hidden"});
  assert(await editor.evaluate(e => document.activeElement === e));
  assert.equal(await editor.inputValue(), "看看模型，先保留这份草稿");
  assert.equal((await host.call("task.list", {cwd:project})).tasks.filter(task => task.cwd === project).length, 0);
  result.keyboard = { source:"installed Electron renderer; IME composed via Chromium CDP",
    composedDraft:"保留", fileDrillDown:true, pointerFocusedEditor:true, commandKeyboard:true,
    imeEscapeKeptMenu:true, selectionKeptDraft:true, escapeFocusedEditor:true, tasksCreated:0 };
  assert.deepEqual(projectThreads(), []);
  result.keyboard.personalCodexThreadsCreatedInProject = 0;
  await pick(a, aEffort);
  await sendTurn(a, aEffort, "This is a short memory test. Remember word A: " + first + ". Only reply ACK. Use no tools or files.", ["ACK"]);
  const saved = "Keep this draft after cancelling";
  await editor.fill(saved);
  await pick(b, bEffort);
  await buttons(/^(取消切换|Discard switch)$/).click();
  assert.equal(await editor.inputValue(), saved);
  result.cancel = { keptDraft:true, dispatches:count(await snapshot()) };
  assert.equal(result.cancel.dispatches, 1);
  await pick(b, bEffort);
  await sendTurn(b, bEffort, "What was word A? Return its value and remember word B: " + second + ". No tools or files.", [first]);
  await pick(a);
  assert((await capsule.textContent()).includes(aEffort), "Returning to the earlier model should recall its chosen level");
  await sendTurn(a, aEffort, "Give the values of word A and word B. Use no tools or files.", [first, second]);
  assert.equal(result.turns[0].nativeSessionSha256, result.turns[1].nativeSessionSha256);
  assert.equal(result.turns[0].nativeSessionSha256, result.turns[2].nativeSessionSha256);
  const fresh = randomBytes(8).toString("hex");
  await sendTurn(a, aEffort, "Remember this new token: " + fresh + ". Only reply SAVED. No tools or files.", ["SAVED"], true);
  await pick(b, bEffort);
  const end = await sendTurn(b, bEffort, "What was the new token? Only return it. No tools or files.", [fresh]);
  assert.notEqual(result.turns[3].nativeSessionSha256, result.turns[0].nativeSessionSha256);
  assert.equal(result.turns[4].nativeSessionSha256, result.turns[3].nativeSessionSha256);
  const expectedThreads = [...new Set(result.turns.map(turn => turn.nativeSessionSha256))].sort();
  await until(() => Promise.resolve(projectThreads()), ids => JSON.stringify(ids) === JSON.stringify(expectedThreads),
    "two matching, persistent threads in the personal Codex index", 15000);
  result.personalProjectThreads = projectThreads();
  result.branchModes = [];
  for (const item of end.handoffs.filter(h => h.toSegmentId)) {
    const h = (await host.call("handoff.get", { handoffId:item.id })).handoff;
    result.branchModes.push(h.branch.mode);
  }
  assert.deepEqual(result.branchModes, ["resume", "resume", "new", "resume"]);
  await host.call("workspace.update", {cwd:project, archived:true, requestId:randomUUID()});
  result.archivedQaProject = true;
  result.pass = true;
} catch (error) {
  result.error = String(error.message || error);
  throw error;
} finally {
  result.ended = new Date().toISOString();
  await persist();
  host.close();
  await desktop?.close();
}
