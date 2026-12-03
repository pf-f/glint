// Chrome exercises the actual renderer, SQLite task service and file service.
// A deterministic offline receiver and a controllable catalog isolate UI behavior.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createFiles } from "../packages/daemon/src/files.ts";

const root = resolve(import.meta.dirname, ".."),
  tmp = await mkdtemp(join(tmpdir(), "glint-ui-v11-"));
const project = join(tmp, "Analysis"),
  state = join(tmp, "state"),
  calls = [],
  sent = [],
  errors = [],
  checks = [];
const evidence = process.argv[2];
if (evidence) await mkdir(evidence, { recursive: true });
await mkdir(project);
await writeFile(
  join(project, "counts.csv"),
  "sample,value\n" +
    Array.from(
      { length: 50000 },
      (_, i) => "sample-" + i + "," + (50000 - i),
    ).join("\n"),
);
let server,
  browser,
  page,
  registered = false,
  delayHost = false,
  verified = false;
let openGate, replyGate;
let delayedRemoteRead;
const tasks = createTaskService({
  dataDir: state,
  beforeFirstTurn: ({ taskId, cwd }) => files.begin(taskId, cwd),
  fileChanges: (taskId) => files.call("fs.changedFiles", { taskId }),
  adapter: {
    async open(options) {
      await openGate;
      const key = options.vendorSessionId || crypto.randomUUID();
      return {
        vendorSessionId: key,
        loadSession: true,
        async send(text) {
          sent.push(text);
          await replyGate;
          await writeFile(join(project, "result-note.txt"), text);
          return {
            status: "completed",
            text: "Results are ready. [counts.csv](counts.csv)",
            vendorSessionId: key,
            vendorTurnId: crypto.randomUUID(),
          };
        },
        async close() {},
        async interrupt() {},
      };
    },
  },
  publish(e) {
    if (registered)
      page
        .evaluate(
          (ev) =>
            window.__testEvent?.({
              hostId: "local",
              method: "events.push",
              params: ev,
            }),
          e,
        )
        .catch(() => {});
  },
});
const files = createFiles(
  tmp,
  async (id) =>
    (await tasks.call("task.open", { taskId: id, limit: 1 })).task.cwd,
);
async function task(title) {
  const r = await tasks.call("task.create", {
    cwd: project,
    providerId: "codex",
    modelId: "codex-test",
    initialPrompt: title,
    title,
  });
  await tasks.waitForIdle();
  return r.task.id;
}
try {
  const A = await task("Compare samples"),
    B = await task("Prepare figures");
  const db = new DatabaseSync(join(state, "host.sqlite"));
  db.exec("BEGIN");
  const insert = db.prepare(
    "INSERT INTO events(id,taskId,segmentId,type,payload,ts) VALUES(?,?,?,?,?,?)",
  );
  for (let i = 0; i < 10000; i++)
    insert.run(
      "history-" + i,
      A,
      null,
      "agent.message",
      JSON.stringify({ text: "Historical result " + i }),
      new Date().toISOString(),
    );
  const seq = db
    .prepare("SELECT max(seq) AS n FROM events WHERE taskId=?")
    .get(A).n;
  db.prepare("UPDATE tasks SET contentSeq=?,lastEventSeq=? WHERE id=?").run(
    seq,
    seq,
    A,
  );
  db.exec("COMMIT");
  db.close();
  server = await createServer({
    configFile: join(root, "packages/web/vite.config.mjs"),
    cacheDir: join(tmp, "vite"),
    server: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  await server.listen();
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({ channel: "chrome", headless: true });
  page = await browser.newPage({ viewport: { width: 1310, height: 850 } });
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(45000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.exposeBinding("__glintRpc", async ({ frame }, h, m, p) => {
    assert.equal(frame, page.mainFrame());
    assert.equal(new URL(frame.url()).origin, origin);
    calls.push({ h, m, p });
    if (m === "host.list") {
      if (delayHost) await sleep(10000);
      return {
        hosts: [
          { id: "local", label: "This Mac", status: "connected" },
          { id: "remote-test", label: "Analysis server", status: "connected" },
        ],
      };
    }
    if (m === "settings.get")
      return {
        settings: {
          language: "en",
          theme: "light",
          permissionMode: "workspace_auto",
        },
      };
    if (m === "provider.list")
      return {
        providers: ["codex", "antigravity", "opencode"].map((id) => ({
          id,
          installed: null,
          status: "unknown",
          displayName: {
            codex: "Codex",
            antigravity: "Antigravity",
            opencode: "OpenCode",
          }[id],
        })),
      };
    if (m === "profile.list")
      return { profiles: [{ id: "general", name: "General", starters: [] }] };
    if (m === "provider.listModels") {
      if (p.forceRefresh && p.providerId === "opencode") verified = true;
      return p.providerId === "opencode"
        ? {
            status: verified ? "ready" : "unknown",
            models: verified
              ? [
                  {
                    id: "opencode/free-fixture",
                    label: "Free fixture",
                    verifiedFree: true,
                  },
                  { id: "unverified", verifiedFree: false },
                ]
              : [],
          }
        : {
            status: "ready",
            models: [{ id: "codex-test", label: "Known test model" }],
          };
    }
    if (h === "remote-test" && m === "task.list") {
      if (delayedRemoteRead && p.taskIds?.includes("slow-remote-item")) {
        delayedRemoteRead.started = true;
        await sleep(5000);
        delayedRemoteRead.finished = true;
      }
      return { tasks: [] };
    }
    if (h === "remote-test" && m === "workspace.list")
      return { workspaces: [] };
    if (m.startsWith("fs.")) return files.call(m, p);
    const allowed = [
      "task.list",
      "task.open",
      "task.markSeen",
      "task.branches",
      "events.list",
      "workspace.list",
      "workspace.update",
      "task.update",
      "task.prepareReference",
      "task.create",
      "handoff.preparePreview",
      "handoff.updatePreview",
      "handoff.confirm",
      "handoff.get",
      "handoff.cancel",
    ];
    assert.ok(allowed.includes(m), "Unexpected RPC " + m);
    return tasks.call(m, p);
  });
  await page.addInitScript(() => {
    if (!localStorage.getItem("glint.test.seeded")) {
      localStorage.setItem(
        "glint.inbox.v1",
        JSON.stringify({ "previous-device": [] }),
      );
      localStorage.setItem("glint.test.seeded", "true");
    }
    const setItem = Storage.prototype.setItem;
    window.__cacheWrites = [];
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && /^glint\.(projects|inbox)/.test(key))
        window.__cacheWrites.push(key);
      return setItem.call(this, key, value);
    };
    window.glint = {
      rpc: (h, m, p = {}) => window.__glintRpc(h, m, p),
      onEvent: (fn) => {
        window.__testEvent = fn;
        return () => {
          if (window.__testEvent === fn) delete window.__testEvent;
        };
      },
      badge() {},
      desktopInfo: async () => ({
        version: "1.1.0",
        platform: "darwin",
        arch: "x64",
        translated: true,
      }),
    };
  });
  const btn = (name, scope = page) =>
    scope.getByRole("button", { name, exact: true });
  const modal = () => page.getByRole("dialog");
  const editor = () => page.getByRole("textbox", { name: "Task message" });
  const open = async (title) => {
    await page
      .locator(".inbox-body .task-row")
      .filter({ hasText: title })
      .last()
      .click();
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
  };
  await page.goto(origin);
  await btn("New task ⌘ N").or(page.locator(".new-task")).first().waitFor();
  await page.getByRole("heading", { name: "Start a new task" }).waitFor();
  registered = true;
  assert.ok(
    !calls.some(
      (c) =>
        ["provider.listModels", "env.scan"].includes(c.m) ||
        (c.m === "provider.list" && !c.p.cachedOnly),
    ),
  );
  checks.push("Cold start made zero provider or environment probes");
  await editor().fill("Pending project draft");
  await open("Compare samples");
  await page.getByText("Historical result 9999", { exact: true }).waitFor();
  const firstOpen = calls.filter(
    (c) => c.m === "task.open" && c.p.taskId === A,
  );
  assert.equal(firstOpen.length, 1);
  assert.equal(firstOpen[0].p.tail, true);
  assert.equal(await page.locator(".timeline article.message").count(), 120);
  await btn("Load earlier timeline").click();
  await page.getByText("Historical result 9760", { exact: true }).waitFor();
  assert.equal(await page.locator(".timeline article.message").count(), 240);
  checks.push(
    "10,000-event task opened one 120-event tail; manual prepend added exactly 120",
  );
  await editor().fill("Draft A");
  await open("Prepare figures");
  await editor().fill("Draft B");
  await open("Compare samples");
  assert.equal(await editor().inputValue(), "Draft A");
  await page.reload();
  await page
    .getByRole("heading", { name: "Compare samples", exact: true })
    .waitFor();
  assert.equal(await editor().inputValue(), "Draft A");
  await open("Prepare figures");
  assert.equal(await editor().inputValue(), "Draft B");
  const localCalls = calls.filter(
    (c) => c.h === "local" && c.m === "task.list",
  ).length;
  const detailCalls = calls.filter((c) => c.m === "task.open").length;
  await page.evaluate(() =>
    window.__testEvent({
      hostId: "remote-test",
      method: "events.push",
      params: { taskId: "remote-item", type: "segment.completed" },
    }),
  );
  await sleep(350);
  assert.equal(calls.filter((c) => c.m === "task.open").length, detailCalls);
  assert.equal(
    calls.filter((c) => c.h === "local" && c.m === "task.list").length,
    localCalls,
  );
  assert.ok(
    calls.some(
      (c) =>
        c.h === "remote-test" &&
        c.m === "task.list" &&
        c.p.taskIds?.includes("remote-item"),
    ),
  );
  checks.push(
    "Task drafts survived switching and reload; unrelated remote events reloaded only affected task IDs on their host",
  );
  await page.waitForFunction(
    () => !!localStorage.getItem("glint.inbox.v2.previous-device"),
  );
  await page.waitForFunction(() =>
    ["glint.inbox.v2.local", "glint.projects.v2.local", "glint.projects.v2.remote-test"]
      .every(key => window.__cacheWrites.includes(key)));
  await page.evaluate(() => {
    window.__cacheWrites = [];
    for (let i = 0; i < 40; i++)
      window.__testEvent({
        hostId: "remote-test",
        method: "events.push",
        params: { taskId: "remote-item", type: "segment.completed" },
      });
  });
  await page.waitForFunction(() =>
    window.__cacheWrites.includes("glint.inbox.v2.remote-test"),
  );
  assert.deepEqual(await page.evaluate(() => window.__cacheWrites), [
    "glint.inbox.v2.remote-test",
  ]);
  checks.push(
    "Legacy inbox migrated; forty remote events coalesced to one idle write of that host's snapshot without touching another host",
  );
  delayedRemoteRead = { started: false, finished: false };
  await page.evaluate(() => {
    void window.__testEvent({
      hostId: "remote-test",
      method: "events.push",
      params: { taskId: "slow-remote-item", type: "segment.completed" },
    });
  });
  await expect.poll(() => delayedRemoteRead.started).toBe(true);
  await editor().fill("Local draft while the remote server is slow");
  assert.equal(delayedRemoteRead.finished, false);
  await expect.poll(() => delayedRemoteRead.finished, { timeout: 10000 }).toBe(true);
  assert.equal(await editor().inputValue(), "Local draft while the remote server is slow");
  checks.push("Local draft accepted input while a remote task read took five seconds and retained it after the response");
  delayHost = true;
  await page.reload();
  await editor().waitFor();
  const inputAt = Date.now();
  await editor().fill("Typing while the Host is delayed");
  assert.equal(await editor().inputValue(), "Typing while the Host is delayed");
  assert.ok(Date.now() - inputAt < 1500);
  await sleep(10200);
  assert.equal(await editor().inputValue(), "Typing while the Host is delayed");
  delayHost = false;
  checks.push(
    "A delayed 10-second Host response preserved immediate input and the unsent draft",
  );
  await btn("Handoff to another agent").click();
  const receiver = modal().getByRole("combobox", {
    name: "Agent",
    exact: true,
  });
  await receiver.selectOption("opencode");
  await btn("Check models", modal()).click();
  await modal()
    .getByRole("option", { name: "opencode/free-fixture", exact: true }).click();
  assert.equal(await receiver.inputValue(), "opencode");
  assert.equal(await modal().getByRole("option", {name:"unverified", exact:true}).count(), 0);
  await modal()
    .getByRole("combobox", { name: "Provider session", exact: true })
    .selectOption("new");
  await btn("Review handoff", modal()).click();
  await modal().locator("pre.frozen").waitFor();
  await btn("Edit handoff message", modal()).click();
  await modal().locator("textarea").fill("Exactly revised test instructions.");
  await btn("Freeze revised preview", modal()).click();
  assert.equal(
    await modal().locator("pre.frozen").innerText(),
    "Exactly revised test instructions.",
  );
  await page.screenshot({ path: join(evidence || tmp, "handoff.png") });
  let openProvider, reply;
  openGate = new Promise(resolve => { openProvider = resolve; });
  replyGate = new Promise(resolve => { reply = resolve; });
  await btn("Confirm and start", modal()).dblclick();
  await modal().waitFor({ state: "hidden" });
  try {
    await page.getByText("Connecting to the provider", { exact: true }).waitFor();
    openProvider();
    await page.getByText("Waiting for the provider’s first response", { exact: true }).waitFor();
  } finally {
    openProvider();
    reply();
    openGate = replyGate = undefined;
  }
  await tasks.waitForIdle();
  await page.getByText("Waiting for the provider’s first response", { exact: true }).waitFor({ state: "hidden" });
  checks.push("Handoff shows provider connection and first-response stages before real output, then clears the status");
  assert.equal(
    sent.filter((x) => x === "Exactly revised test instructions.").length,
    1,
  );
  checks.push(
    "Cold OpenCode remained selectable and selected; explicit diagnostic showed only verified free rows; edited frozen message dispatched once",
  );
  await btn("Handoff to another agent").click();
  await modal()
    .getByRole("combobox", { name: "Agent", exact: true })
    .selectOption("codex");
  await modal()
    .getByRole("option", { name: "codex-test", exact: true }).click();
  await modal()
    .getByRole("combobox", { name: "Provider session", exact: true })
    .locator("option:not([value=auto]):not([value=new]):enabled")
    .first()
    .waitFor({ state: "attached" });
  const opts = await modal()
    .getByRole("combobox", { name: "Provider session", exact: true })
    .locator("option")
    .evaluateAll((nodes) =>
      nodes.map((n) => ({ value: n.value, disabled: n.disabled })),
    );
  const resume = opts.find(
    (v) => !["auto", "new"].includes(v.value) && !v.disabled,
  );
  assert.ok(resume);
  await modal()
    .getByRole("combobox", { name: "Provider session", exact: true })
    .selectOption(resume.value);
  await btn("Review handoff", modal()).click();
  await modal().locator("pre.frozen").waitFor();
  await tasks.call("task.sendPrompt", {
    taskId: B,
    prompt: "Source changed after preview",
  });
  await tasks.waitForIdle();
  await btn("Confirm and start", modal()).click();
  await btn("Prepare from the latest task state", modal()).click();
  await btn("Review handoff", modal()).click();
  await modal().locator("pre.frozen").waitFor();
  await btn("Cancel", modal()).click();
  checks.push(
    "Explicit prior branch selected; stale frozen approval rejected after source changed, refreshed and cancelled without dispatch",
  );
  // Simulate another window advancing the task after its editor was dismissed by reload.
  const oldDraft = (
    await tasks.call("handoff.preparePreview", {
      taskId: B,
      toProviderId: "codex",
      toModelId: "codex-test",
      userExtraNote: "Persist this draft.",
    })
  ).handoffDraft;
  await tasks.call("task.sendPrompt", {
    taskId: B,
    prompt: "Change while the handoff editor was closed.",
  });
  await tasks.waitForIdle();
  const dispatchesBeforeReopen = sent.length;
  await page.reload();
  await btn("Reopen handoff draft · " + oldDraft.digest.slice(0, 8)).click();
  await modal().locator("pre.frozen").waitFor();
  assert.equal(await btn("Confirm and start", modal()).isDisabled(), true);
  assert.equal(sent.length, dispatchesBeforeReopen);
  await btn("Cancel", modal()).click();
  checks.push(
    "Reopened a persisted handoff after its source advanced, kept outgoing text visible, disabled confirmation and dispatched nothing",
  );
  await btn("Handoff to another agent").click();
  await modal().getByRole("combobox", { name: "Agent", exact: true }).selectOption("codex");
  await modal().getByRole("option", { name: "codex-test", exact: true }).click();
  await modal().getByRole("combobox", { name: "Provider session", exact: true }).selectOption(resume.value);
  await btn("Review handoff", modal()).click();
  await modal().locator("pre.frozen").waitFor();
  openGate = new Promise(resolve => { openProvider = resolve; });
  try {
    await btn("Confirm and start", modal()).click();
    await page.getByText("Resuming the provider session", { exact: true }).waitFor();
  } finally {
    openProvider();
    openGate = undefined;
  }
  await tasks.waitForIdle();
  await page.getByText("Resuming the provider session", { exact: true }).waitFor({ state: "hidden" });
  checks.push("Returning to a chosen existing branch shows the resume stage until the provider responds");
  await btn("Reference in new task").click();
  await modal().getByRole("checkbox").last().check();
  await btn("Preview reference", modal()).click();
  await modal().locator("pre.frozen").waitFor();
  await btn("Open new task draft", modal()).click();
  assert.equal(calls.filter((c) => c.m === "task.create").length, 0);
  await editor().fill("Follow up independently");
  await btn("Send message").click();
  await page
    .getByRole("heading", { name: "Follow up independently", exact: true })
    .waitFor();
  await tasks.waitForIdle();
  const created = calls.find((c) => c.m === "task.create");
  assert.ok(created.p.referenceId && created.p.referenceDigest);
  assert.equal(created.p.cwd, await realpath(project));
  checks.push(
    "Explicit source material previewed and frozen for a separate task in the same project; opening the draft did not submit",
  );
  await open("Prepare figures");
  await btn("Outputs and changes").click();
  await page
    .locator(".output-row")
    .filter({ hasText: "result-note.txt" })
    .click();
  await page.locator(".file-text").waitFor();
  checks.push(
    "Task's persistent output action opened an actual changed file in the right-hand preview",
  );
  await btn("Files").click();
  await btn("counts.csv").click();
  await page
    .getByText("50000 × 2 · UTF-8", { exact: true })
    .waitFor({ timeout: 20000 });
  await btn("value").click();
  await page.waitForFunction(
    () => document.querySelector(".csv-row")?.cells[1]?.textContent === "1",
  );
  await btn("Next page").click();
  await page.waitForFunction(
    () => document.querySelector(".csv-row")?.cells[1]?.textContent === "201",
  );
  await page.locator(".table-scroll").evaluate((e) => (e.scrollTop = 480));
  await sleep(100);
  await btn("Files").click();
  await btn("Preview").click();
  await page.locator(".csv-row").first().waitFor();
  await page.waitForFunction(
    () => document.querySelector(".table-scroll")?.scrollTop >= 470,
  );
  assert.ok((await page.locator(".csv-row").count()) < 60);
  assert.equal(await page.locator(".paginate span").innerText(), "2");
  await open("Compare samples");
  await open("Prepare figures");
  await page.locator(".table-scroll").waitFor();
  await page.waitForFunction(
    () => document.querySelector(".table-scroll")?.scrollTop >= 470,
  );
  assert.equal(await page.locator(".paginate span").innerText(), "2");
  await page.screenshot({ path: join(evidence || tmp, "workspace.png") });
  checks.push(
    "50,000-row physical CSV: global sort, second page, virtual row count and scroll restored after switching panes",
  );
  await btn("Archive this task").click();
  await btn("Archived tasks").click();
  const archived = modal()
    .locator(".archive-row")
    .filter({ hasText: "Prepare figures" });
  await btn("View", archived).click();
  await page.getByText("Archived · read only", { exact: true }).waitFor();
  assert.equal(await editor().count(), 0);
  await btn("Archived tasks").click();
  await btn("Restore", archived).click();
  await archived.waitFor({ state: "hidden" });
  await btn("Close", modal()).click();
  await open("Prepare figures");
  checks.push("Archived and restored the same persisted task through its host");
  await btn("New task in folder · " + (await realpath(project))).click();
  await page.getByRole("heading", { name: "Start a new task" }).waitFor();
  assert.ok(
    await page
      .locator(".folder-choice")
      .innerText()
      .then((v) => v.includes("Analysis")),
  );
  await page.locator(".project-line>button").filter({hasText:"Analysis"}).first().click();
  await btn("Archive project").click();
  await btn("Archived tasks").click();
  await btn("Restore project", modal()).click();
  await btn("Close", modal()).click();
  await open("Prepare figures");
  checks.push(
    "A project opened a fresh draft with its own host and folder; archived project restored through archive management",
  );
  await btn("Settings ⌘ ,")
    .or(page.locator(".sidebar-foot button").filter({ hasText: "Settings" }))
    .first()
    .click();
  await modal()
    .getByText(/1.1.0 · x64/)
    .waitFor();
  await modal()
    .getByText(/Apple Silicon/)
    .waitFor();
  checks.push(
    "About shows executable architecture and translated build notice",
  );
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
  if (evidence)
    await writeFile(
      join(evidence, "web-ui.json"),
      JSON.stringify(
        {
          passed: true,
          mode: "Chrome / real SQLite and 50,000-row file / deterministic offline provider and catalog",
          checks,
          consoleErrors: errors,
        },
        null,
        2,
      ) + "\n",
    );
} catch (e) {
  console.error("Completed:", checks, "Browser errors:", errors);
  throw e;
} finally {
  registered = false;
  await browser?.close();
  await server?.close();
  tasks.close();
  await rm(tmp, { recursive: true, force: true });
}
