// Exercises the real renderer, SQLite ledger and parallel file operations. The isolated
// adapter writes deterministic fixture output; no vendor, account or network is used.
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  realpath,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir, loadavg, arch, platform } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createStaticServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { chromium, expect as playwrightExpect } from "@playwright/test";
const expect=playwrightExpect.configure({timeout:30000});
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createFiles } from "../packages/daemon/src/files.ts";
import { createParallelFiles } from "../packages/daemon/src/tasks/parallel-files.ts";

const evidence = process.argv[2],
  root = resolve(import.meta.dirname, "..");
const switchOnly = process.argv.includes("--task-switch");
const modelFeedback = process.argv.includes("--model-feedback");
const modelChoice = modelFeedback || process.argv.includes("--model-choice");
const settingsIme = process.argv.includes("--settings-ime")
  ? await import("./web-provider-ime.mjs") : null;
const scanFixture = settingsIme?.providerScanFixture();
const grouping = process.argv.includes("--codex-grouping")
  ? (await import("./web-codex-grouping.mjs")).groupingFixture() : null;
const tmp = await realpath(await mkdtemp(join(tmpdir(), "glint-web-v12-"))),
  cwd = join(tmp, "project"),
  storage = join(tmp, "state");
await mkdir(cwd);
await writeFile(join(cwd, "review.txt"), "baseline\n");
if (evidence) await mkdir(evidence, { recursive: true });
const checks = [],
  errors = [],
  calls = [],
  vendor = [],
  clock = {};
let page,
  browser,
  server,
  delayHistory = 0,
  waitForReply,
  holdFileCheck,
  releaseReply,
  registered = false;
const providerModels = {
  codex: "alpha-exact",
  opencode: "opencode/fixture-free",
  antigravity: "fixture-manual-model",
};
const service = createTaskService({
  dataDir: storage,
  parallel: {
    files: createParallelFiles(join(tmp, "workspace-data")),
    assertIsolation: async () => {},
    maxRunning: 3,
  },
  adapter: {
    async open(p) {
      const id = p.vendorSessionId || crypto.randomUUID();
      return {
        vendorSessionId: id,
        loadSession: true,
        async send(prompt) {
          vendor.push({ provider: p.providerId, prompt });
          assert.notEqual(
            p.providerId,
            "antigravity",
            "Google must never be automatically dispatched",
          );
          if (prompt.includes("pause for queue")) await waitForReply;
          if (p.cwd !== cwd && p.frozenLaunch?.permissionMode !== "read_only")
            await writeFile(
              join(p.cwd, "review.txt"),
              p.providerId + " proposed change\n",
            );
          return {
            status: prompt.includes("pause for queue")
              ? "interrupted"
              : "completed",
            text: prompt.includes("intentionally empty")
              ? ""
              : "Fixture reply " + p.providerId,
            vendorSessionId: id,
            vendorTurnId: crypto.randomUUID(),
          };
        },
        async close() {},
        async interrupt() {
          releaseReply?.();
        },
      };
    },
  },
  publish(event) {
    if (registered)
      page
        .evaluate(
          (e) =>
            window.__event?.({
              hostId: "local",
              method: "events.push",
              params: { event: e },
            }),
          event,
        )
        .catch(() => {});
  },
});
const files = createFiles(
  tmp,
  async (id) =>
    (await service.call("task.open", { taskId: id, limit: 1 })).task.cwd,
);
let id;
run: try {
  const created = await service.call("task.create", {
    cwd,
    title: "Carbon review fixture",
    providerId: "codex",
    modelId: providerModels.codex,
    initialPrompt: "First human instruction",
  });
  id = created.task.id;
  await service.waitForIdle();
  await service.call("task.sendPrompt", {
    taskId: id,
    prompt: "intentionally empty review",
  });
  await service.waitForIdle();
  for (let i = 0; i < 11; i++) {
    await service.call("task.create", {
      cwd,
      title: "Overview check " + i,
      providerId: "codex",
      modelId: providerModels.codex,
      initialPrompt: "Project starter " + i,
    });
    await service.waitForIdle();
  }
  const db = new DatabaseSync(join(storage, "host.sqlite"));
  const initialDispatch = db
    .prepare("SELECT count(*) n FROM deliveries")
    .get().n;
  const stmt = db.prepare(
    "INSERT INTO events(id,taskId,segmentId,type,payload,ts) VALUES(?,?,?,?,?,?)",
  );
  db.exec("BEGIN");
  for (let i = 0; i < (switchOnly ? 0 : 200); i++)
    stmt.run(
      "note-" + i,
      id,
      created.segment.id,
      "tool.finished",
      JSON.stringify({ name: "inspect" }),
      new Date().toISOString(),
    );
  db.prepare(
    "UPDATE tasks SET lastEventSeq=(SELECT MAX(seq) FROM events WHERE taskId=?) WHERE id=?",
  ).run(id, id);
  db.exec("COMMIT");
  let origin;
  if(process.env.GLINT_RENDERER_DIR){
    const directory=await realpath(process.env.GLINT_RENDERER_DIR);
    const http=createStaticServer(async(req,res)=>{
      try {
        const name=decodeURIComponent(new URL(req.url,"http://127.0.0.1").pathname);
        const file=resolve(directory,"."+(name==="/"?"/index.html":name));
        if(!file.startsWith(directory+"/"))throw Error();
        const mime=file.endsWith(".css")?"text/css":/\.m?js$/.test(file)?"text/javascript":file.endsWith(".png")?"image/png":file.endsWith(".html")?"text/html":"application/octet-stream";
        res.setHeader("Content-Type",mime);res.end(await readFile(file));
      } catch {res.writeHead(404);res.end();}
    });
    await new Promise(resolve=>http.listen(0,"127.0.0.1",resolve));
    origin="http://127.0.0.1:"+http.address().port;
    server={close:()=>new Promise(resolve=>{http.close(resolve);http.closeAllConnections();})};
  } else {
    const { createServer } = await import("vite");
    server=await createServer({configFile:join(root,"packages/web/vite.config.mjs"),cacheDir:join(tmp,"vite"),server:{host:"127.0.0.1",port:0,hmr:false,watch:null},logLevel:"error"});
    await server.listen();origin="http://127.0.0.1:"+server.httpServer.address().port;
  }
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const viewportWidth = Number(process.env.GLINT_QA_VIEWPORT_WIDTH || 1350);
  assert(Number.isInteger(viewportWidth) && viewportWidth >= 960 && viewportWidth <= 2400);
  page = await browser.newPage({ viewport: { width: viewportWidth, height: 920 } });
  page.setDefaultTimeout(30000);
  page.setDefaultNavigationTimeout(90000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeBinding("__rpc", async ({ frame }, h, m, p) => {
    assert.equal(frame, page.mainFrame());
    assert.equal(new URL(frame.url()).origin, origin);
    calls.push({ h, m, p });
    if (grouping) {
      const value = await grouping.reply(h, m, p, service);
      if (value !== undefined) return value;
    }
    if (scanFixture && ["host.list", "provider.list", "provider.loginEnvironment", "provider.listModels"].includes(m))
      return scanFixture.reply(h, m, p);
    if (m === "parallel.apply" || m === "parallel.undo") await holdFileCheck;
    if (m === "host.list")
      return {
        hosts: [{ id: "local", label: "Fixture host", status: "connected" }],
      };
    if (m === "settings.get")
      return {
        settings: {
          language: "en",
          theme: "light",
          permissionMode: "workspace_auto",
          sendKey: "enter",
        },
      };
    if (m === "provider.list")
      return {
        providers: Object.keys(providerModels).map((id) => ({
          id,
          installed: true,
        })),
      };
    if (m === "provider.listModels")
      return {
        status: p.providerId === "opencode" ? "stale" : "ready",
        models: [
          ...(modelChoice && p.providerId === "codex" ? [{ id: "beta-exact", label: "Beta",
            reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" }] : []),
          {
            id: providerModels[p.providerId],
            verifiedFree: p.providerId === "opencode",
          },
        ],
      };
    if (m === "profile.list")
      return {
        profiles: [{ id: "general", name: "General", environment: {} }],
      };
    if (m === "system.ping")
      return { capabilities: service.parallelCapabilities() };
    if (m === "task.promptHistory" && delayHistory) await sleep(delayHistory);
    if (m.startsWith("fs.") && !m.includes("ProtectedPaths"))
      return files.call(m, p);
    return service.call(m, p);
  });
  await page.addInitScript((attachmentPath) => {
    const listeners = new Set();
    window.__event = (ev) => listeners.forEach((fn) => fn(ev));
    window.glint = {
      rpc: (...a) => window.__rpc(...a),
      pickFile: async () => ({ filePaths: [attachmentPath] }),
      onEvent: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      badge() {},
      desktopInfo: async () => ({
        platform: "darwin",
        arch: "arm64",
        version: "1.2.0",
      }),
    };
  }, join(cwd, "review.txt"));
  if (settingsIme) await settingsIme.seedDeferredCacheRestore(page);
  if (grouping) await page.addInitScript(() => {
    localStorage.setItem("glint.device", JSON.stringify({language:"en", nativeGrouping:"glint"}));
  });
  await page.goto(origin,{waitUntil:"domcontentloaded"});
  registered = true;
  const button = (name, scope = page) =>
    scope.getByRole("button", { name, exact: true });
  const dialog = () => page.getByRole("dialog").last();
  const editor = page.getByRole("textbox", {
    name: "Task message",
    exact: true,
  });
  if (switchOnly) {
    const { measureTaskSwitch } = await import("./web-ui-v12-task-switch.mjs");
    await measureTaskSwitch({ page, editor, db, vendor, evidence, errors, root });
    break run;
  }
  const openTask = () =>
    page
      .locator(".inbox-body .task-row")
      .filter({ hasText: "Carbon review fixture" })
      .last()
      .click();
  await openTask();
  await expect(editor).toBeVisible();
  if (grouping) {
    await grouping.verify({page, id, vendor, errors, evidence});
    break run;
  }
  if (process.argv.includes("--title-and-directory")) {
    const original = "Carbon review fixture";
    const updated = "核对周报";
    await button("Rename task · " + original).click();
    const title = page.getByRole("textbox", { name: "Task name", exact: true });
    await title.fill(updated);
    await title.press("Escape");
    await expect(page.getByRole("heading", { name: original, exact: true })).toBeVisible();
    await button("Rename task · " + original).click();
    await title.fill(updated);
    await button("Save").click();
    await expect(page.getByRole("heading", { name: updated, exact: true })).toBeVisible();
    assert.equal((await service.call("task.open", { taskId: id })).task.title, updated);
    await page.getByRole("button", { name: /^New task\s+[⌘C]/ }).click();
    await button("Enter folder path…").click();
    const entry = dialog().getByRole("textbox", { name: "Directory", exact: true });
    const accept = button("Use directory", dialog());
    await entry.fill(join(cwd, "absent"));
    await expect(accept).toBeDisabled();
    await entry.press("Enter");
    await expect(dialog().locator(".error-line")).toBeVisible();
    await expect(accept).toBeDisabled();
    await entry.fill(cwd);
    await entry.press("Enter");
    await expect(accept).toBeEnabled();
    await accept.click();
    await expect(page.locator(".folder-choice")).toContainText(cwd);
    assert.equal(db.prepare("SELECT count(*) n FROM deliveries").get().n, initialDispatch);
    assert.deepEqual(errors, []);
    if (evidence) await writeFile(join(evidence, "task-title-directory.json"), JSON.stringify({
      passed: true, scope: "Packaged renderer in Chromium, production task service with isolated SQLite ledger",
      retainedOnCancel: true, renamePersistedInLedger: true, unresolvedDirectoryBlocked: true,
      validatedRealDirectorySelected: true, newDispatches: 0,
    }, null, 2) + "\n");
    break run;
  }
  if (modelFeedback) {
    const { measureModelFeedback } = await import("./web-model-feedback.mjs");
    await measureModelFeedback({ page, editor, db, vendor, errors, id, evidence, viewportWidth });
    break run;
  }
  if (modelChoice) {
    const { verifyModelChoices } = await import("./web-model-choice.mjs");
    await verifyModelChoices({ page, editor, db, vendor, errors, evidence, id, service });
    break run;
  }
  if (settingsIme) {
    await settingsIme.verifyProviderIme({ page, editor, db, vendor, errors, scanFixture, evidence });
    break run;
  }
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("intentionally empty review");
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue("First human instruction");
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("intentionally empty review");
  await editor.press("Escape");
  await expect(editor).toHaveValue("");
  await editor.dispatchEvent("compositionstart");
  await editor.press("ArrowUp");
  await editor.press("Enter");
  await editor.dispatchEvent("compositionend");
  assert.equal(await editor.inputValue(), "\n");
  await editor.fill("");
  const nHist = calls.filter((x) => x.m === "task.promptHistory").length;
  await editor.fill("line one\nline two");
  await editor.press("ArrowUp");
  assert.equal(calls.filter((x) => x.m === "task.promptHistory").length, nHist);
  await editor.fill("");
  delayHistory = 400;
  await editor.press("ArrowUp");
  await editor.fill("New text during remote lookup");
  await sleep(500);
  await expect(editor).toHaveValue("New text during remote lookup");
  delayHistory = 0;
  assert.equal(
    db.prepare("SELECT count(*) n FROM deliveries").get().n,
    initialDispatch,
  );
  checks.push(
    "Task-scoped prompt history crossed 200 tool events; IME/normal multiline editing and typed changes during an outstanding lookup preserved; zero dispatches",
  );
  await expect(
    page.getByText("Turn ended without a reply or verified file", {
      exact: true,
    }),
  ).toBeVisible();
  await button("Verify output file").click();
  await button("review.txt", dialog()).click();
  await expect(
    page.getByText("Verified file output", { exact: true }),
  ).toBeVisible();
  const outcome = (await service.call("task.open", { taskId: id })).segments[0]
    .outcome;
  assert.equal(outcome.kind, "verified_file");
  assert.match(outcome.sha256, /^[0-9a-f]{64}$/);
  checks.push(
    "An empty native result was labelled no output; selecting a real file hashed its bytes and displayed verified output",
  );
  await page.locator(".context-label.link").first().click();
  await expect(
    dialog().getByRole("option", { name: providerModels.codex, exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await dialog()
    .getByRole("combobox", { name: "Target permissions", exact: true })
    .selectOption("read_only");
  await expect(
    dialog().getByRole("option", { name: providerModels.codex, exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await button("Review handoff", dialog()).click();
  await expect(dialog().locator(".route-summary")).toContainText(
    providerModels.codex,
  );
  await button("Edit handoff message", dialog()).click();
  const editable = dialog().getByRole("textbox", {
    name: "Edit handoff message",
  });
  await editable.fill("中文A🙂");
  await expect(dialog().locator(".context-estimate")).toContainText(
    "4 characters · UTF-8 11 B",
  );
  await button("Freeze revised preview", dialog()).click();
  await expect(dialog().locator(".frozen").first()).toHaveText("中文A🙂");
  await button("Cancel", dialog()).click();
  checks.push(
    "A permissions-only change kept the exact native model through frozen preview and cancellation",
  );
  await button("Task overview").click();
  await expect(
    dialog()
      .getByText("Fixture host · " + cwd, { exact: true })
      .first(),
  ).toBeVisible();
  await expect(dialog().locator(".overview-record")).toHaveCount(12);
  await dialog().getByRole("checkbox", { name: "Needs my attention" }).check();
  await expect(
    dialog().getByText("No tasks match these filters"),
  ).toBeVisible();
  await button("Close", dialog()).first().click();
  checks.push(
    "Host overview was filterable and showed the actual execution host and source path",
  );
  await button("Make independent changes").click();
  await dialog()
    .getByRole("textbox", { name: "Shared instructions" })
    .fill("Prepare independent revisions");
  const agents = dialog().getByRole("combobox", { name: "Member agent" }),
    models = dialog().getByRole("combobox", { name: "Member model" });
  const removeMember = button("Remove member", dialog());
  await expect(agents).toHaveCount(2);
  await expect(removeMember).toHaveCount(0);
  await button("Add member", dialog()).click();
  await expect(agents).toHaveCount(3);
  await removeMember.last().click();
  await expect(agents).toHaveCount(2);
  await expect(removeMember).toHaveCount(0);
  await agents.nth(1).selectOption("opencode");
  await models.nth(1).selectOption(providerModels.opencode);
  await button("Preview group", dialog()).click();
  await expect(
    dialog().getByText("Frozen preview.", { exact: false }),
  ).toBeVisible();
  assert.equal(
    db.prepare("SELECT count(*) n FROM deliveries").get().n,
    initialDispatch,
  );
  await button("Confirm and start members", dialog()).click();
  await expect(
    dialog().getByText("Read member reply", { exact: true }),
  ).toHaveCount(2, { timeout: 25000 });
  assert.equal(await readFile(join(cwd, "review.txt"), "utf8"), "baseline\n");
  await button("Adopt this reply", dialog()).first().click();
  await expect
    .poll(
      () =>
        db
          .prepare(
            "SELECT count(*) n FROM events WHERE type='parallel.adopted'",
          )
          .get().n,
    )
    .toBe(1);
  await dialog()
    .getByText("Read member reply", { exact: true })
    .first()
    .click();
  const sourceReply = dialog()
    .getByRole("textbox", { name: "Original reply for excerpts" })
    .first();
  await sourceReply.focus();
  await sourceReply.press("Control+Home");
  for(let i=0;i<7;i++)await sourceReply.press("Shift+ArrowRight");
  await dialog()
    .getByRole("button", { name: "Adopt selected excerpt" })
    .first()
    .click();
  await expect
    .poll(
      () =>
        JSON.parse(
          db
            .prepare(
              "SELECT payload FROM events WHERE type='parallel.adopted' ORDER BY seq DESC LIMIT 1",
            )
            .get().payload,
        ).text,
    )
    .toBe("Fixture");
  await button("Compare file changes", dialog()).click();
  const entry = dialog()
    .locator(".compare-file")
    .filter({ hasText: "review.txt" });
  await entry.locator("summary").first().click();
  const source = entry.getByRole("combobox", {
    name: "Apply source review.txt",
  });
  await source.selectOption({ label: providerModels.codex });
  const mergedFile = async () => {
    try { return await readFile(join(cwd, "review.txt"), "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  async function checkPendingAction(name) {
    let release;
    holdFileCheck = new Promise(resolve => { release = resolve; });
    try {
      const action = button(name, dialog());
      await action.click();
      await expect(dialog().getByText("Checking target file use and content…")).toBeVisible();
      await expect(action).toBeDisabled();
    } finally {
      release();
      holdFileCheck = undefined;
    }
  }
  await checkPendingAction("Apply selected changes");
  await expect
    .poll(mergedFile)
    .toBe("codex proposed change\n");
  await checkPendingAction("Undo this merge");
  await expect
    .poll(mergedFile)
    .toBe("baseline\n");
  const privateMembers = db.prepare("SELECT t.id,t.cwd,t.title,m.groupId FROM parallelMembers m JOIN tasks t ON t.id=m.taskId").all();
  assert.equal(privateMembers.length, 2);
  async function assertPrivateMemberSidebar() {
    const sidebar = page.locator(".sidebar");
    await expect(sidebar.locator(".project-line button[title]").first()).toBeVisible();
    await expect.poll(() => sidebar.locator(".project-line button[title]").evaluateAll(
      (nodes, paths) => nodes.filter(n => paths.includes(n.title)).length,
      privateMembers.map(m => "local · " + m.cwd)
    )).toBe(0);
    await expect.poll(async () => {
      const titles = await sidebar.locator(".task-row strong").allTextContents();
      return privateMembers.filter(m => titles.includes(m.title)).length;
    }).toBe(0);
  }
  await expect.poll(() => page.evaluate(ids => {
    const rows = JSON.parse(localStorage.getItem("glint.inbox.v2.local") || "[]");
    return ids.every(({id,groupId}) => rows.some(row => row.id===id && row.parallelGroupId===groupId));
  }, privateMembers)).toBe(true);
  await assertPrivateMemberSidebar();
  if (evidence)
    await page.screenshot({ path: join(evidence, "parallel-comparison.png") });
  await button("Close", dialog()).last().click();
  checks.push(
    "Two isolated member tasks wrote separate real files; overlay compared both, adopted one response, applied one file, and restored original bytes by undo",
  );
  const adopted = JSON.parse(db.prepare(
    "SELECT payload FROM events WHERE taskId=? AND type='parallel.adopted' ORDER BY seq DESC LIMIT 1",
  ).get(id).payload);
  assert.equal(adopted.text, "Fixture");
  const beforeQuote = db.prepare("SELECT count(*) n FROM deliveries").get().n;
  const beforeQuoteCalls = vendor.length;
  const originalDraft = "Author's unsent notes";
  await editor.fill(originalDraft);
  await button("Attach file").click();
  const attachment = page.locator(".attachments").getByRole("button", { name: "review.txt" });
  await expect(attachment).toBeVisible();
  const adoptedCard = page.locator(".timeline article").filter({
    has: page.getByText(adopted.text, { exact: true }),
  });
  await button("Quote in composer", adoptedCard).click();
  const sourceAgent = { codex: "Codex CLI", opencode: "OpenCode" }[adopted.providerId];
  assert.ok(sourceAgent);
  assert.equal(adopted.modelId, providerModels[adopted.providerId]);
  assert.equal(adopted.turnIndex, 1);
  assert.match(adopted.materialDigest, /^[a-f0-9]{64}$/);
  assert.ok(db.prepare("SELECT id FROM events WHERE id=? AND type='agent.message'").get(adopted.sourceEventId));
  const quoted = `${originalDraft}\n\n${adopted.text}\n— Adopted response · ${sourceAgent} · ${adopted.modelId} · Round 1 · Material ${adopted.materialDigest.slice(0,12)} · Source ${adopted.sourceEventId}`;
  await expect(editor).toHaveValue(quoted);
  await expect(editor).toBeFocused();
  await editor.fill(quoted + "!");
  await expect(editor).toHaveValue(quoted + "!");
  await expect(attachment).toBeVisible();
  await page.locator(".inbox-body .task-row").filter({ hasText: "Overview check 10" }).last().click();
  await expect(editor).toHaveValue("");
  await expect(attachment).toHaveCount(0);
  await expect(button("Quote in composer")).toHaveCount(0);
  await openTask();
  await expect(editor).toHaveValue(quoted + "!");
  await expect(attachment).toBeVisible();
  assert.equal(db.prepare("SELECT count(*) n FROM deliveries").get().n, beforeQuote);
  assert.equal(vendor.length, beforeQuoteCalls);
  await attachment.click();
  checks.push(
    "Quoting an adopted excerpt appended its exact text, assistant and model to the original task's editable draft; an existing attachment survived task navigation and no delivery or provider call occurred",
  );
  await button("Request a second opinion").click();
  await dialog()
    .getByRole("textbox", { name: "Shared instructions" })
    .fill("User-supervised review");
  await expect(agents).toHaveCount(2);
  await removeMember.last().click();
  await expect(agents).toHaveCount(1);
  await expect(removeMember).toHaveCount(0);
  await agents.first().selectOption("antigravity");
  await models.first().selectOption(providerModels.antigravity);
  await button("Preview group", dialog()).click();
  await button("Confirm and start members", dialog()).click();
  await expect(
    dialog().getByRole("textbox", { name: "Manually entered prompt" }),
  ).toHaveValue("");
  await expect(button("Send my prompt", dialog())).toBeDisabled();
  assert.ok(!vendor.some((x) => x.provider === "antigravity"));
  await button("Close", dialog()).last().click();
  checks.push(
    "Write groups stopped at two members; a review group reduced to one Google reviewer, remained awaiting manual input after confirmation, and recorded zero Google calls",
  );
  await button("Request a second opinion").click();
  await dialog().getByRole("textbox", {name:"Shared instructions"}).fill("Review once");
  await removeMember.last().click();
  await agents.first().selectOption("codex");
  await models.first().selectOption(providerModels.codex);
  await button("Preview group",dialog()).click();
  await button("Confirm and start members",dialog()).click();
  const followUp = dialog().getByRole("textbox",{name:"Reviewer follow-up"});
  await followUp.fill("intentionally empty");
  await followUp.press("Tab");
  const sendRound = button("Send second round",dialog());
  await expect(sendRound).toBeFocused();
  await sendRound.press("Enter");
  const rounds = dialog().getByRole("combobox",{name:"Review round"});
  await expect(rounds.locator("option")).toHaveCount(2);
  await expect(button("Adopt this reply",dialog())).toHaveCount(0);
  await rounds.selectOption({index:0});
  await expect(button("Adopt this reply",dialog())).toBeVisible();
  const adoptedRound = await rounds.inputValue();
  await button("Adopt this reply",dialog()).click();
  await expect.poll(() => JSON.parse(db.prepare(
    "SELECT payload FROM events WHERE type='parallel.adopted' ORDER BY seq DESC LIMIT 1",
  ).get().payload).dispatchId).toBe(adoptedRound);
  await expect(followUp).toHaveCount(0);
  await button("Close",dialog()).last().click();
  checks.push("A keyboard follow-up returned no reply; selecting round one still adopted that exact dispatch and no third round was offered");
  // Only the real editor has focus; capture its DOM readback on the next actual paint.
  await editor.fill("");
  const loadStart = loadavg();
  await page.evaluate((taskId) => {
    const field = document.querySelector('textarea[aria-label="Task message"]');
    window.__latencies = [];
    let seq = 0;
    window.__timer = setInterval(() => {
      for (const id of [taskId, "unrelated-task"])
        window.__event({
          hostId: "local",
          method: "stream.delta",
          params: { taskId: id, delta: " fixture" + ++seq },
        });
    }, 22);
    let down;
    field.addEventListener(
      "keydown",
      () => {
        down = performance.now();
      },
      true,
    );
    field.addEventListener("input", (e) => {
      const at = down ?? performance.now(),
        v = e.target.value;
      requestAnimationFrame(() => {
        if (field.value.startsWith(v))
          window.__latencies.push(performance.now() - at);
      });
    });
  }, id);
  await editor.pressSequentially(
    "abcdefghijklmnopqrstuvwxyz0123456789".repeat(3),
    { delay: 20 },
  );
  await expect(editor).toHaveValue(
    "abcdefghijklmnopqrstuvwxyz0123456789".repeat(3),
  );
  await page.waitForTimeout(100);
  const times = await page.evaluate(() => {
    clearInterval(window.__timer);
    return window.__latencies.sort((a, b) => a - b);
  });
  clock.steadyStreamInput = {
    samples: times.length,
    p50: times[Math.ceil(times.length * 0.5) - 1],
    p95: times[Math.ceil(times.length * 0.95) - 1],
    max: times.at(-1),
    thresholdMs: 80,
    start: "renderer keydown capture",
    end: "next animation frame with updated DOM text",
    platform: platform(),
    arch: arch(),
    loadStart,
    loadEnd: loadavg(),
  };
  assert.ok(
    times.length >= 100 && clock.steadyStreamInput.p95 <= 80,
    JSON.stringify(clock),
  );
  checks.push(
    "At least 100 real keyboard inputs measured with active and unrelated streaming; P95 key input to frame and verified draft <= 80 ms",
  );
  await editor.fill("");

  await button("New task in folder · " + cwd)
    .first()
    .click();
  await editor.press("ArrowUp");
  await expect(editor).toHaveValue(/Project starter/);
  assert.ok(calls.filter((x) => x.m === "task.promptHistory").at(-1).p.cwd);
  await editor.press("ArrowDown");
  await expect(editor).toHaveValue("");
  checks.push(
    "New-task recall returned first human prompts in the active host/project, without inheriting text from other projects or sending",
  );
  await openTask();
  await editor.fill("");
  waitForReply = new Promise((r) => (releaseReply = r));
  await editor.fill("pause for queue");
  await button("Send message").click();
  await expect
    .poll(() => vendor.filter((x) => x.prompt === "pause for queue").length)
    .toBe(1);
  await editor.fill("Keep this queued human draft");
  await button("Send message").click();
  await expect(page.getByText("Queued", { exact: true }).last()).toBeVisible();
  await button("Stop turn").click();
  await expect(button("Return to draft")).toBeVisible();
  const beforeRecover = db.prepare("select count(*) n from deliveries").get().n;
  await button("Return to draft").click();
  await expect(editor).toHaveValue("Keep this queued human draft");
  assert.equal(
    db.prepare("select count(*) n from deliveries").get().n,
    beforeRecover,
  );
  assert.equal(
    vendor.filter((x) => x.prompt === "Keep this queued human draft").length,
    0,
  );
  checks.push(
    "An actually queued follow-up displayed queued, became recoverable after interruption, and returned to the draft with zero extra dispatch",
  );
  // Simulate a prior renderer snapshot which had no membership fields. The next
  // full Host refresh must correct both cached lists and the visible sidebar.
  await page.evaluate(() => {
    for (const [kind, key] of [["projects","isParallelMember"],["inbox","parallelGroupId"]]) {
      const cache = "glint." + kind + ".v2.local";
      const rows = JSON.parse(localStorage.getItem(cache) || "[]");
      localStorage.setItem(cache, JSON.stringify(rows.map(({[key]: ignored, ...rest}) => rest)));
    }
  });
  await page.reload();
  await expect.poll(() => page.evaluate(members => {
    const projects = JSON.parse(localStorage.getItem("glint.projects.v2.local") || "[]");
    const tasks = JSON.parse(localStorage.getItem("glint.inbox.v2.local") || "[]");
    return members.every(m => projects.some(p => p.cwd === m.cwd && p.isParallelMember) &&
      tasks.some(t => t.id === m.id && t.parallelGroupId === m.groupId));
  }, privateMembers)).toBe(true);
  await assertPrivateMemberSidebar();
  checks.push("Both private workspaces and both completed member tasks stayed out of the normal sidebar; a complete online refresh repaired the two membership markers in old Host caches");
  assert.deepEqual(errors, []);
  if (evidence)
    await writeFile(
      join(evidence, "web-ui-v12.json"),
      JSON.stringify(
        {
          passed: true,
          checks,
          viewportWidth,
          scope:
            "Production renderer/SQLite/parallel file engine; offline deterministic provider, isolated fixture directories",
          outcome,
          clock,
          errors,
        },
        null,
        2,
      ) + "\n",
    );
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} catch (e) {
  console.error(e.message,"last RPCs",calls.slice(-8).map(x=>x.m));
  console.error(
    "Checkpoint",
    checks,
    "UI:",
    page ? (await page.locator("body").innerText()).slice(-2600) : "",
  );
  throw e;
} finally {
  registered = false;
  await browser?.close();
  await server?.close();
  service.close();
  await rm(tmp, { recursive: true, force: true });
}
