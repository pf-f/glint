import { twoPagePdf } from "./pdf-fixture.mjs";
import { build } from "vite";
import { build as bundleHost } from "esbuild";
/** Real Electron/Host interaction test. --live adds one short Codex turn in a throwaway workspace. */
import { execFileSync } from "node:child_process";
import { _electron, expect } from "@playwright/test";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { stopFixtureHost } from "./stop-fixture-host.mjs";

const require = createRequire(import.meta.url);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(tmpdir(), "glint-renderer-"));
const data = join(dir, "state");
const appDir = join(dir, "app");
const work = join(dir, "work");
const live = process.argv.includes("--live");
const liveRelay = process.argv.includes("--live-relay");
const fixture = process.argv.includes("--fixture");
const replay = process.argv.includes("--replay");
if ([live, liveRelay, fixture, replay].filter(Boolean).length > 1)
  throw Error("Choose one evidence mode.");
let fixtureId, seededPreview;
let failed = false;
const checks = [];
const mod = process.platform === "darwin" ? "Meta" : "Control";
const terminalShortcut = (page) => page.keyboard.press(mod + "+j");
async function fixtureTaskService({ startupTimeout = false, pricingFailure = false } = {}) {
  const { createTaskService } = await import(
    "../packages/daemon/src/tasks/service.ts"
  );
  return createTaskService({
    dataDir: join(data, "state"),
    adapter: {
      async open() {
        if (pricingFailure) throw Object.assign(new Error("无法验证 OpenCode 官方免费价格，已阻止调用。"), {
          code: "ERR_FREE_MODEL_UNCONFIRMED", delivery: "not_sent",
        });
        if (startupTimeout) throw Object.assign(new Error("助理启动超时，消息尚未发送。"), {
          code: "ERR_PROVIDER_STARTUP_TIMEOUT", delivery: "not_sent",
        });
        return {
          async send() {
            return {
              status: "completed",
              text: "Offline setup for renderer interaction testing.",
            };
          },
          async close() {},
          async interrupt() {},
        };
      },
    },
  });
}
let desktop, lastPage;
const errors = [];
try {
  if (replay) {
    const { prepareDemo } = await import("../packages/desktop/src/relay-demo.ts");
    prepareDemo(data);
  }
  await mkdir(work);
  await writeFile(
    join(work, "counts.tsv"),
    "sample_id\tobserved_n\nS01\t1\nS02\t2\nS03\t1\n",
  );
  if (fixture) {
    const catalogAgent = join(dir, "agy-fixture");
    await writeFile(catalogAgent, [
      "#!/bin/sh",
      'case "$1" in',
      '--version) printf "agy 1.0.0\\n" ;;',
      'models) printf "gemini-fixture\\tGemini Fixture\\n" ;;',
      `usage) printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}' ;;`,
      '*) exit 1 ;;',
      'esac',
      "",
    ].join("\n"), { mode: 0o700 });
    await mkdir(join(data, "provider-settings"), { recursive: true });
    await writeFile(join(data, "provider-settings", "antigravity.txt"), catalogAgent);
    await writeFile(join(work, "two-pages.pdf"), twoPagePdf());
    await mkdir(join(work, "raw_data"));
    await writeFile(join(work, "matrix.h5ad"), Buffer.from([0, 1, 0, 2]));
    await writeFile(join(work, "version.txt"), "old\n");
    execFileSync("/usr/bin/git", ["init", "-q", work]);
    execFileSync("/usr/bin/git", ["-C", work, "add", "version.txt"]);
    execFileSync("/usr/bin/git", [
      "-C",
      work,
      "-c",
      "user.name=UI Fixture",
      "-c",
      "user.email=fixture@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    ]);
    await writeFile(join(work, "version.txt"), "new\n");
    await writeFile(
      join(work, "large.csv"),
      [
        "id,value",
        ...Array.from({ length: 700 }, (_, i) => i + "," + String(700 - i)),
      ].join("\n"),
    );
    const service = await fixtureTaskService();
    try {
      fixtureId = (
        await service.call("task.create", {
          cwd: work,
          title: "Renderer file checks",
          providerId: "codex",
          initialPrompt: "Offline renderer fixture.",
        })
      ).task.id;
      await service.waitForIdle();
      seededPreview = (
        await service.call("handoff.preparePreview", {
          taskId: fixtureId,
          toProviderId: "codex",
          attachments: ["counts.tsv"],
          userExtraNote: "Inspect the frozen table snapshot.",
        })
      ).handoffDraft;
    } finally {
      service.close();
    }
    await cp(
      join(root, "packages/web/src/assets/glint-mark.png"),
      join(work, "plot.png"),
    );
    await writeFile(
      join(work, "report.md"),
      [
        "# Analysis",
        "",
        "| id | n |",
        "| --- | --- |",
        "| A | 1 |",
        "",
        "```mermaid",
        "graph LR",
        "A[Input]",
        "```",
        "",
        "```mermaid",
        "graph LR",
        "A[Raw CSV] --> B[Validate Schema] --> C[Aggregate Totals] --> D[Publish Report] --> E[Review Results] --> F[Deliver]",
        "```",
        "",
        "$$x^2$$",
      ].join("\n"),
    );
  }
  await cp(join(root, "dist/app"), appDir, { recursive: true });
  // Native resources from the local build, current Host and preload from source.
  for (const [entry, out, external] of [
    [
      "daemon/src/main.ts",
      "runtime/daemon.cjs",
      ["node-pty", "bufferutil", "utf-8-validate"],
    ],
    [
      "desktop/src/main.ts",
      "main.cjs",
      ["electron", "bufferutil", "utf-8-validate"],
    ],
    ["desktop/src/preload.ts", "preload.cjs", ["electron"]],
  ])
    await bundleHost({
      entryPoints: [join(root, "packages", entry)],
      outfile: join(appDir, out),
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node22",
      external,
      logLevel: "warning",
      define: { "import.meta.url": "__glintModuleURL" },
      banner:
        out === "preload.cjs"
          ? {}
          : {
              js: "const __glintModuleURL=require('node:url').pathToFileURL(__filename).href;",
            },
    });
  await cp(join(root, "profiles"), join(appDir, "runtime/profiles"), {
    recursive: true,
  });

  await build({
    configFile: join(root, "packages/web/vite.config.mjs"),
    build: { outDir: join(appDir, "web"), emptyOutDir: true },
    logLevel: "warn",
  });
  const env = { ...process.env, GLINT_HOME: data };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await _electron.launch({
    executablePath: require("electron"),
    args: [appDir],
    env,
    timeout: 45000,
  });
  const page = await desktop.firstWindow();
  lastPage = page;
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(e.message));
  if (!replay) {
    await page.getByRole("heading", { name: "开始新的会话" }).waitFor();
    await page.getByRole("button", { name: "更多会话操作", exact: true }).click();
    await page.getByRole("combobox", { name: "启动预设", exact: true }).selectOption("software-dev");
    await page.keyboard.press("Escape");
    await page.getByRole("textbox", { name: "任务消息" }).fill("检查项目草稿");
    assert.ok(
      (await page.getByRole("textbox", { name: "任务消息" }).inputValue())
        .length > 1,
    );
    const draftBeforeReload = await page
      .getByRole("textbox", { name: "任务消息" })
      .inputValue();
    await page.reload();
    await page.getByRole("textbox", { name: "任务消息" }).waitFor();
    assert.equal(
      await page.getByRole("textbox", { name: "任务消息" }).inputValue(),
      draftBeforeReload,
    );
    checks.push("unsent draft with its profile restored after window reload");
    const folder = page.locator(".folder-choice");
    const original = await folder.innerText();
    await folder.click();
    await page.getByRole("button", { name: "输入目录路径…" }).click();
    const picker = page.getByRole("dialog");
    const path = picker.getByRole("textbox", { name: "目录" });
    const confirm = picker.getByRole("button", { name: "使用此目录" });
    const target = picker.getByRole("status");
    await expect(confirm).toBeEnabled();
    await expect(target.locator("code")).not.toBeEmpty();
    await path.fill(work + sep + ".");
    await path.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(target).toContainText("检查路径");
    await expect(confirm).toBeDisabled();
    await path.press("Enter");
    await expect(target.locator("code")).toHaveText(await realpath(work));
    const missing = join(dir, "restored-folder");
    await path.fill(missing);
    await path.press("Enter");
    await expect(picker.getByRole("alert")).toContainText("找不到");
    await expect(confirm).toBeDisabled();
    await mkdir(missing);
    await picker.getByRole("button", { name: "重试" }).click();
    await expect(target.locator("code")).toHaveText(await realpath(missing));
    await expect(confirm).toBeEnabled();
    await picker.getByRole("button", { name: "取消" }).click();
    assert.equal(await folder.innerText(), original);
    assert.equal(await page.getByRole("textbox", { name: "任务消息" }).inputValue(), draftBeforeReload);
    checks.push("directory preview, retry after folder restoration, cancel without changing draft");
    const editor = page.getByRole("textbox", { name: "任务消息" });
    await folder.click();
    await page.getByRole("button", { name: "输入目录路径…" }).click();
    await path.fill(missing);
    await path.press("Enter");
    await expect(confirm).toBeEnabled();
    // A composer write must be read even when the parent has not re-rendered.
    await page.evaluate((text) => {
      const editor = document.querySelector('textarea[aria-label="任务消息"]');
      const value = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      value.call(editor, text);
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    }, "latest text before folder confirmation");
    await expect(editor).toHaveValue("latest text before folder confirmation");
    await confirm.click();
    await expect(editor).toHaveValue("latest text before folder confirmation");
    await page.reload();
    await expect(editor).toHaveValue("latest text before folder confirmation");
    checks.push("directory change preserves the latest plain text before and after reload");
    if (fixture) {
      const capsule = page.getByRole("button", { name: "模型与思考强度", exact: true });
      await capsule.click();
      await page.getByRole("button", { name: "Antigravity", exact: true }).click();
      await page.getByRole("option", { name: "gemini-fixture", exact: true }).click();
      await expect(capsule).toContainText("Gemini Fixture");
      const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlKuO8AAAAASUVORK5CYII=";
      const csvText = "name,count\nAda,3\n";
      // Chromium sends dragenter before a native drop. A synthetic drop alone
      // never activates the overlay and misses a stopped bubbling event.
      const dragged = join(dir, "desktop sample.csv");
      await writeFile(dragged, csvText);
      const dragSession = await page.context().newCDPSession(page);
      const dragTo = async (element, ...actions) => {
        const bounds = await element.boundingBox();
        const x = Math.round(bounds.x + bounds.width / 2), y = Math.round(bounds.y + bounds.height / 2);
        for (const type of actions) await dragSession.send("Input.dispatchDragEvent", {
          type, x, y, data: { items: [], files: [dragged], dragOperationsMask: 1 },
        });
      };
      const overlay = page.locator(".drop-overlay");
      await editor.evaluate(input => {
        input.addEventListener("drop", e => { input.dataset.drop = e.isTrusted ? "native" : "synthetic"; }, { once:true });
      });
      await dragTo(editor, "dragEnter", "dragOver");
      await expect(overlay).toBeVisible();
      await dragTo(editor, "drop");
      await expect(editor).toHaveAttribute("data-drop", "native");
      await expect(overlay).toHaveCount(0, { timeout: 800 });
      await expect(page.locator(".attachments button")).toHaveCount(1);
      await expect(editor).toHaveValue("latest text before folder confirmation");
      for (const end of ["escape", "cancel", "blur"]) {
        await dragTo(editor, "dragEnter", "dragOver");
        await expect(overlay).toBeVisible();
        if (end === "escape") await page.keyboard.press("Escape");
        if (end === "blur") await page.evaluate(() => window.dispatchEvent(new Event("blur")));
        await dragTo(editor, "dragCancel");
        await expect(overlay).toHaveCount(0, { timeout: end === "cancel" ? 3000 : 800 });
        await expect(page.locator(".attachments button")).toHaveCount(1);
      }
      await dragSession.detach();
      checks.push("native input drop attached exactly once, cleared the overlay, and Escape, missing leave and blur cancelled without new uploads");
      await editor.evaluate((input, { png }) => {
        const paste = new DataTransfer();
        paste.items.add(new File([Uint8Array.from(atob(png), (byte) => byte.charCodeAt(0))], "clipboard.png", { type: "image/png" }));
        input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: paste, bubbles: true, cancelable: true }));
      }, { png: pngBase64 });
      const csv = page.locator(".attachments").getByRole("button", { name: "desktop sample.csv" });
      const png = page.locator(".attachments").getByRole("button", { name: "clipboard.png" });
      await expect(csv).toBeVisible();
      await expect(png).toBeVisible();
      const uploads = join(data, "uploads");
      const stored = new Map();
      for (const id of await readdir(uploads)) {
        stored.set(await readFile(join(uploads, id, "name"), "utf8"), await readFile(join(uploads, id, "content")));
      }
      assert.equal(stored.get("desktop sample.csv").toString(), csvText);
      assert.deepEqual(stored.get("clipboard.png"), Buffer.from(pngBase64, "base64"));
      await folder.click();
      await page.getByRole("button", { name: "输入目录路径…" }).click();
      await path.fill(work);
      await path.press("Enter");
      await confirm.click();
      await page.reload();
      await expect(editor).toHaveValue("latest text before folder confirmation");
      await expect(csv).toBeVisible();
      await expect(png).toBeVisible();
      await expect(capsule).toContainText("Gemini Fixture");
      checks.push("renderer paste PNG and drop CSV retained exact uploaded bytes, draft text, and selected model after changing project and reloading");
      await editor.evaluate((input) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(36 * 1024 * 1024)], "cancel-me.bin"));
        input.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      });
      await page.getByRole("button", { name: "取消上传", exact: true }).click();
      await expect(page.locator(".attachment-uploading")).toHaveCount(0);
      await expect(page.locator(".attachments button")).toHaveCount(2);
      assert.equal((await readdir(uploads)).length, 2);
      checks.push("cancelling a large upload removed the staging file and preserved both existing uploads");
      for (const id of await readdir(uploads)) {
        if ((await readFile(join(uploads, id, "name"), "utf8")) === "desktop sample.csv")
          await rm(join(uploads, id), { recursive: true });
      }
      await page.reload();
      await expect(page.locator("button.missing-upload")).toHaveText("desktop sample.csv");
      const submit = page.getByRole("button", { name: "发送消息", exact: true });
      await expect(submit).toBeDisabled();
      await csv.click();
      await expect(png).toBeVisible();
      await expect(submit).toBeEnabled();
      checks.push("unavailable upload was identified after reload, blocked sending and could be removed separately");
    }
    await editor.fill("");
    checks.push("launch preset can be chosen without sending a task");
  }
  const rpc = (method, params = {}) =>
    page.evaluate(
      ([m, p]) => window.glint.rpc("local", m, p),
      [method, params],
    );
  assert.equal(
    (await rpc("task.list")).tasks.length,
    fixture || replay ? 1 : 0,
  );
  checks.push("unsent activity created no task");
  await page
    .getByRole("button", { name: "设置", exact: false })
    .first()
    .click();
  await page.getByRole("combobox", { name: "language" }).selectOption("en");
  await page
    .getByRole("button", { name: "Appearance & chat", exact: true })
    .click();
  await page.getByRole("combobox", { name: "theme" }).selectOption("dark");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  assert.equal((await rpc("settings.get")).settings.language, "en");
  assert.equal((await rpc("settings.get")).settings.theme, "dark");
  checks.push("language and appearance saved by the real host");
  if (!replay) {
    const draftTab = page.locator('.workspace-tab-title[aria-current="page"]');
    await expect(draftTab).toHaveText("New chat");
    await page.reload();
    await expect(draftTab).toHaveText("New chat");
    checks.push("the active draft tab follows the language switch and survives reload");
    await page
      .getByRole("button", { name: "Search", exact: true })
      .first()
      .click();
    await page
      .getByRole("textbox", { name: "Search", exact: true })
      .fill("no such task");
    await page.getByText("No matching tasks").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /Files and changes/ }).click();
    await page.locator(".inspector").waitFor();
    await terminalShortcut(page);
    const terminal = page.locator(".terminal-drawer .terminal-wrap[data-terminal-id]");
    await terminal.waitFor();
    const terminalId = await terminal.getAttribute("data-terminal-id");
    await page.getByRole("button", { name: "Hide terminal", exact: true }).click();
    await terminalShortcut(page);
    await expect(terminal).toHaveAttribute("data-terminal-id", terminalId);
    await page.getByRole("button", { name: "Hide terminal", exact: true }).click();
    await page.getByRole("button", { name: "Add tab", exact: true }).click();
    await page.getByRole("button", { name: "Open terminal tab", exact: true }).click();
    await expect(page.locator(".terminal-tab .terminal-wrap")).toHaveAttribute("data-terminal-id", terminalId);
    await page.getByRole("button", { name: "Close tab · Terminal", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Task message" })).toBeVisible();
    checks.push("keyboard search, Files and Changes, taskless PTY, retained shell and terminal tab");
  }
  if (liveRelay)
    await (
      await import("./web-ui-live-relay.mjs")
    ).liveRelay({ page, desktop, rpc, work, checks });
  if (live) {
    await desktop.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [path],
      });
    }, work);
    await page.locator(".folder-choice").click();
    await page.getByRole("button", { name: "Choose a folder…", exact:true }).click();
    await page.getByRole("button", { name: "Model and reasoning effort" }).click();
    await page.getByRole("button", { name: "Codex", exact: true }).click();
    await page.getByRole("option", { name: "Provider default", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Task message" })
      .fill("Reply with UI_SMOKE_OK. Do not call tools or change files.");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForFunction(
      () => !!document.querySelector(".message.user"),
      {},
      { timeout: 65000 },
    );
    await page.getByRole("button", { name: "counts.tsv", exact: true }).click();
    await page.getByRole("cell", { name: "S02" }).waitFor();
    await page.getByRole("button", { name: "observed_n", exact: true }).click();
    checks.push("real task workspace and sortable TSV");
    await terminalShortcut(page);
    const terminal = page.locator(".xterm-helper-textarea");
    await terminal.waitFor();
    await terminal.focus();
    await page.keyboard.type("pwd > glint-ui-terminal-result.txt");
    await page.keyboard.press("Enter");
    for (let i = 0; i < 50; i++) {
      if (
        await readFile(
          join(work, "glint-ui-terminal-result.txt"),
          "utf8",
        ).catch(() => "")
      )
        break;
      await delay(100);
    }
    assert.equal(
      (await readFile(join(work, "glint-ui-terminal-result.txt"), "utf8"))
        .trim()
        .split("/")
        .at(-1),
      "work",
    );
    checks.push("terminal ran in the selected workspace");
    const rows = await rpc("task.list");
    assert.equal(rows.tasks.length, 1);
    await page
      .getByRole("button", { name: "Search", exact: true })
      .first()
      .click();
    await page
      .getByRole("textbox", { name: "Search", exact: true })
      .fill("counts.tsv");
    await page
      .getByRole("button", { name: /counts\.tsv/ })
      .last()
      .click();
    await page.getByRole("cell", { name: "S02" }).waitFor();
    checks.push("search opens a real workspace file");
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll(".message.agent")).some((x) =>
          x.textContent.includes("UI_SMOKE_OK"),
        ),
      {},
      { timeout: 90000 },
    );
    checks.push("Codex response displayed in the task timeline");
  }
  if (fixture) {
    const workFolder = await realpath(work);
    const project = page.locator(".project-line").getByTitle(workFolder, { exact: true });
    if (await project.getAttribute("aria-expanded") === "false") await project.click();
    await page.locator(".project-tasks").getByRole("button", { name: "Renderer file checks", exact: true }).click();
    const btn = (name) => page.getByRole("button", { name, exact: true });
    await expect(page.locator(".message.user")).toBeVisible();
    await expect(page.locator(".message.user .message-content")).toHaveText("Offline renderer fixture.");
    await page.locator(".message.agent").getByRole("button", { name: "Fork in new tab", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Continue the fork" })).toBeVisible();
    await page.getByText("Chat history summary", { exact: true }).click();
    await expect(page.locator(".draft-reference pre")).toContainText("Offline renderer fixture.");
    const forkEditor = page.getByRole("textbox", { name: "Task message" });
    await forkEditor.fill("An independent fork draft");
    await page.locator(".workspace-tabs").getByRole("button", { name: "Renderer file checks", exact: true }).click();
    await expect(page.locator(".message.agent")).toBeVisible();
    await page.locator(".workspace-tabs").getByRole("button", { name: "Forked chat", exact: true }).click();
    await expect(forkEditor).toHaveValue("An independent fork draft");
    await page.locator(".workspace-tabs").getByRole("button", { name: "Renderer file checks", exact: true }).click();
    assert.equal((await rpc("task.list")).tasks.length, 1);
    checks.push("completed turn fork opened a sibling tab with frozen history, isolated draft, and no dispatch");
    await page
      .locator(".file-line")
      .filter({ hasText: "raw_data" })
      .getByRole("button", { name: "Protect directory" })
      .click();
    await page
      .locator(".file-line")
      .filter({ hasText: "raw_data" })
      .getByRole("button", { name: "Remove protection" })
      .waitFor();
    assert.ok(
      (
        await rpc("fs.getProtectedPaths", { taskId: fixtureId })
      ).protectedPaths.some((p) => p.endsWith("/raw_data")),
    );
    await page
      .locator(".file-line")
      .filter({ hasText: "raw_data" })
      .getByRole("button", { name: "Remove protection" })
      .click();
    await btn("matrix.h5ad").click();
    await page
      .locator(".pane-empty code")
      .getByText(/matrix.h5ad/)
      .waitFor();
    await btn("Changes").click();
    await page
      .locator(".diff-file")
      .filter({ hasText: "version.txt" })
      .getByText("-old", { exact: true })
      .waitFor();
    await btn("Toggle split view").click();
    assert.ok(await page.locator(".split-diff").first().isVisible());
    await btn("Files").click();
    await page.getByRole("button", { name: /Settings/ }).first().click();
    await btn("Profiles").first().click();
    await page.locator(".profile-row").first().click();
    await btn("Preview export").click();
    await btn("Confirm writing these files").waitFor();
    assert.equal(
      await readFile(join(work, "AGENTS.md")).then(
        () => true,
        () => false,
      ),
      false,
    );
    await btn("Confirm writing these files").click();
    await page.getByText("Profile exported.", { exact: true }).waitFor();
    assert.ok((await readFile(join(work, "AGENTS.md"), "utf8")).length > 0);
    await btn("Revert an export…").click();
    await btn("Confirm revert").click();
    await page.getByText("Previous files restored.", { exact: true }).waitFor();
    assert.equal(
      await readFile(join(work, "AGENTS.md")).then(
        () => true,
        () => false,
      ),
      false,
    );
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Close", exact: true })
      .click();
    checks.push(
      "file lock persisted and removed, opaque research file metadata, Git unified/split diff, explicit profile export preview/apply/revert",
    );
    await page.getByRole("button", { name: "large.csv", exact: true }).click();
    await page.getByRole("cell", { name: "700", exact: true }).waitFor();
    await page.getByText("700 × 2 · UTF-8", { exact: true }).waitFor();
    assert.ok((await page.locator(".csv-row").count()) < 60);
    await page
      .locator(".table-scroll")
      .evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.getByRole("cell", { name: "199", exact: true }).waitFor();
    await page.getByRole("button", { name: "value", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".csv-row")?.cells[1].textContent === "1",
    );
    await page.getByRole("button", { name: "Next page", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".csv-row")?.cells[1].textContent === "201",
    );
    await page.reload();
    await page.locator(".table-scroll").waitFor();
    assert.ok((await page.title()).includes(work.split("/").at(-1)));
    await page.getByRole("button", { name: "Full panel", exact: true }).click();
    assert.ok(await page.locator(".inspector.fullscreen").isVisible());
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: "Close file large.csv", exact: true })
      .click();
    await page
      .locator(".pane-empty code")
      .getByText(/matrix.h5ad/)
      .waitFor();
    checks.push(
      "700-row CSV virtualized, sorted globally and paged; selection and host/path title restored; fullscreen and file close verified",
    );
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await page.getByRole("button", { name: "report.md", exact: true }).click();
    await page
      .locator(".doc-preview .markdown h1")
      .getByText("Analysis")
      .waitFor();
    await page
      .locator(".doc-preview .katex")
      .first()
      .waitFor({ timeout: 15000 });
    {
      const diagrams = page.locator(".doc-preview .diagram");
      await diagrams.nth(1).locator("svg").first().waitFor();
      const wide = diagrams.nth(1);
      const viewport = wide.locator(".diagram-viewport");
      const toggle = wide.getByRole("button", { name: "Fit width", exact: true });
      await toggle.waitFor();
      await expect(diagrams.first().getByRole("button")).toHaveCount(0);
      assert.equal(await diagrams.locator("svg :is(foreignObject,script,image,a,filter),svg [href]").count(), 0);
      const size = () => viewport.evaluate(node => ({
        scale: node.querySelector("svg").getScreenCTM().a,
        overflow: node.scrollWidth - node.clientWidth,
        parentOverflow: node.closest(".markdown").scrollWidth - node.closest(".markdown").clientWidth,
      }));
      const original = await size();
      assert.ok(original.scale >= 0.99 && original.overflow > 0 && original.parentOverflow <= 1);
      await viewport.focus();
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => viewport.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
      await toggle.press("Enter");
      const actual = wide.getByRole("button", { name: "Actual size", exact: true });
      await expect(actual).toBeFocused();
      const fitted = await size();
      assert.ok(fitted.scale < original.scale && fitted.overflow <= 1);
      await actual.press("Space");
      await expect(toggle).toBeFocused();
      assert.deepEqual(await size(), original);
    }
    checks.push(
      "Markdown table, KaTeX and Mermaid rendered from a workspace file",
      "Wide Mermaid diagrams scroll locally at natural size and toggle fit by keyboard; compact diagrams omit controls",
    );
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await page.getByRole("button", { name: "plot.png", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".media-view img")?.naturalWidth > 0,
    );
    await page.getByRole("button", { name: "Zoom in", exact: true }).click();
    await page.getByText("125%", { exact: true }).waitFor();
    checks.push("signed media decoded and zoomed");
    await cp(
      join(root, "build/tray@2x.png"),
      join(work, "plot.png"),
    );
    await page.waitForFunction(
      () => document.querySelector(".media-view img")?.naturalWidth === 36,
      null,
      { timeout: 20000 },
    );
    await page.getByText("125%", { exact: true }).waitFor();
    checks.push(
      "overwritten PNG refreshed on its new mtime with zoom preserved",
    );
    await page.getByRole("button", { name: "Files", exact: true }).click();
    await page
      .getByRole("button", { name: "two-pages.pdf", exact: true })
      .click();
    const meta = await rpc("fs.readFilePreview", {
      taskId: fixtureId,
      relOrAbsPath: "two-pages.pdf",
    });
    const range = await desktop.evaluate(async ({ session }, url) => {
      const response = await session.defaultSession.fetch(url, {
        headers: { Range: "bytes=0-7" },
      });
      return [
        response.status,
        await response.text(),
        response.headers.get("content-range"),
      ];
    }, meta.dataUrl);
    assert.deepEqual(range, [206, "%PDF-1.4", "bytes 0-7/" + meta.size]);
    await page.waitForFunction(
      () =>
        document.querySelector(".pdf-viewport canvas")?.dataset.page === "1",
      null,
      { timeout: 20000 },
    );
    const readCanvas = () =>
      page
        .locator(".pdf-viewport canvas")
        .evaluate((c) => [
          c.width,
          ...c.getContext("2d").getImageData(c.width >> 1, c.height >> 1, 1, 1)
            .data,
        ]);
    const first = await readCanvas();
    assert.ok(first[1] > 240 && first[3] < 15);
    await page.getByRole("button", { name: "Next page", exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelector(".pdf-viewport canvas")?.dataset.page === "2",
    );
    const second = await readCanvas();
    assert.ok(second[3] > 240 && second[1] < 15);
    await page.getByRole("button", { name: "Zoom in", exact: true }).click();
    await page.waitForFunction(
      (w) => document.querySelector(".pdf-viewport canvas")?.width > w,
      second[0],
    );
    await page
      .getByRole("button", { name: "Previous page", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelector(".pdf-viewport canvas")?.dataset.page === "1",
    );
    await page.locator(".pdf-viewport").dispatchEvent("wheel", { deltaY: -20 });
    await page.getByText("135%", { exact: true }).waitFor();
    await writeFile(join(work, "two-pages.pdf"), twoPagePdf("0 1 0"));
    await page.waitForFunction(
      () => {
        const c = document.querySelector(".pdf-viewport canvas");
        if (!c?.width) return false;
        const rgba = c
          .getContext("2d")
          .getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
        return rgba[1] > 240 && rgba[0] < 15;
      },
      null,
      { timeout: 20000 },
    );
    await page.getByText("135%", { exact: true }).waitFor();
    checks.push(
      "same-path modified PDF repainted from red to green while retaining wheel zoom",
    );
    checks.push(
      "signed PDF range returned 206; two real PDF pages rendered different pixels and zoom increased canvas resolution",
    );
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(960, 620),
    );
    await page.waitForFunction(() => innerWidth <= 960);
    const compact = await page.evaluate(() => {
      const box = document.querySelector(".composer").getBoundingClientRect();
      const view = document.querySelector(".inspector").getBoundingClientRect();
      return {
        noOverflow: document.documentElement.scrollWidth <= innerWidth,
        composer:
          box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
        inspector: view.right <= innerWidth && view.width > 180,
      };
    });
    assert.deepEqual(compact, {
      noOverflow: true,
      composer: true,
      inspector: true,
    });
    checks.push(
      "960 × 620 native window keeps all three panes and the composer in bounds",
    );
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(1280, 820),
    );
    await page.waitForFunction(() => innerWidth >= 1200);
    await btn("More chat actions").click();
    await btn("Reopen handoff draft").click();
    await page.locator("pre.frozen").waitFor();
    await page
      .getByRole("dialog")
      .getByText(/counts.tsv · [0-9]+ B/)
      .click();
    await page.getByRole("button", { name: "View frozen snapshot" }).click();
    assert.match(
      await page.locator(".snapshot-file pre").innerText(),
      /S02\s+2/,
    );
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .last()
      .click();
    const detail = await rpc("task.open", { taskId: fixtureId });
    assert.equal(detail.segments.length, 1);
    assert.equal(detail.handoffs.at(-1).state, "cancelled");
    checks.push(
      "handoff frozen attachment inspected, cancelled; no new segment created",
    );
    await terminalShortcut(page);
    const shell = page.locator(".terminal-wrap[data-terminal-id]");
    await shell.waitFor();
    const original = await shell.getAttribute("data-terminal-id");
    const prefix = join(detail.task.cwd, ".venv");
    execFileSync("/usr/bin/python3", ["-m", "venv", "--without-pip", prefix]);
    const envKey = "venv:" + prefix;
    const service = await fixtureTaskService();
    try {
      const prepared = await service.call("handoff.preparePreview", {
        taskId: fixtureId,
        toProviderId: "antigravity",
        toProfileId: "data-analysis",
        envKey,
      });
      await service.call("handoff.confirm", {
        handoffId: prepared.handoffDraft.id,
        digest: prepared.digest,
      });
      await service.waitForIdle();
    } finally {
      service.close();
    }
    const after = await rpc("task.open", { taskId: fixtureId });
    assert.equal(after.task.envKey, envKey);
    await rpc("task.update", {
      taskId: fixtureId,
      title: "Renderer file checks · new environment",
    });
    await page.waitForFunction(
      (before) => {
        const id = document.querySelector(".terminal-wrap")?.dataset.terminalId;
        return id && id !== before;
      },
      original,
      { timeout: 25000 },
    );
    await shell.getByText(envKey, { exact: true }).waitFor();
    const input = page.locator(".xterm-helper-textarea");
    await input.focus();
    await page.keyboard.type("printenv VIRTUAL_ENV > env-proof.txt");
    await page.keyboard.press("Enter");
    for (let i = 0; i < 50; i++) {
      if (await readFile(join(work, "env-proof.txt"), "utf8").catch(() => ""))
        break;
      await delay(100);
    }
    assert.equal(
      (await readFile(join(work, "env-proof.txt"), "utf8")).trim(),
      prefix,
    );
    checks.push(
      "terminal drawer attached a new real PTY after a fixture handoff; shell reported the selected venv",
    );
    await terminalShortcut(page);
    const failing = await fixtureTaskService({ startupTimeout: true });
    let failedTask;
    try {
      ({ task: failedTask } = await failing.call("task.create", {
        cwd: work, providerId: "antigravity", title: "Unsent prompt",
        initialPrompt: "Check the totals.", attachments: ["counts.tsv"],
      }));
      await failing.waitForIdle();
    } finally {
      failing.close();
    }
    await page.reload();
    await page.locator(".project-tasks").getByRole("button", {name: "Unsent prompt", exact:true}).click();
    await expect(page.locator(".failed-turn")).toContainText("timed out before sending");
    await expect(page.locator(".message.user")).toContainText("Unsent");
    await expect(page.locator(".message.user").getByRole("button", {name:"Fork in new tab"})).toHaveCount(0);
    const retryEditor = page.getByRole("textbox", { name: "Task message" });
    await retryEditor.fill("Updated requirement.");
    if (process.env.GLINT_UI_RECOVERY_DIR) {
      await mkdir(process.env.GLINT_UI_RECOVERY_DIR, {recursive:true});
      await page.screenshot({path:join(process.env.GLINT_UI_RECOVERY_DIR,"01-failed.png")});
    }
    await btn("Return to draft").click();
    await expect(retryEditor).toHaveValue("Updated requirement.\n\nCheck the totals.");
    await expect(page.locator(".attachments")).toContainText("counts.tsv");
    await expect(btn("Return to draft")).toHaveCount(0);
    await expect(page.locator(".message.user")).toContainText("Draft restored");
    await expect(page.locator(".timeline")).not.toContainText("Restore the draft to retry");
    await expect(page.locator(".message.user .turn-footer")).toHaveCSS("opacity","1");
    await expect(page.locator(".failed-turn")).toHaveCount(0);
    const restored = await rpc("task.open", {taskId:failedTask.id});
    assert.equal(restored.queuedDrafts.length, 0);
    assert.equal(restored.segments.length, 1);
    assert.equal(restored.events.filter(e => e.type === "user.message").length, 1);
    if (process.env.GLINT_UI_RECOVERY_DIR)
      await page.screenshot({path:join(process.env.GLINT_UI_RECOVERY_DIR,"02-restored.png")});
    checks.push("startup timeout restored the unsent text and attachment next to an existing draft, without a second dispatch");
    const noPrice = await fixtureTaskService({ pricingFailure: true });
    try {
      await noPrice.call("task.create", {
        cwd: work, providerId: "opencode", modelId: "opencode/fixture",
        title: "Unverified price", initialPrompt: "Check pricing.",
      });
      await noPrice.waitForIdle();
    } finally {
      noPrice.close();
    }
    await page.reload();
    await page.locator(".project-tasks").getByRole("button", {name:"Unverified price", exact:true}).click();
    await expect(page.locator(".failed-turn")).toContainText("OpenCode pricing could not be verified");
    await expect(page.locator(".failed-turn")).not.toContainText("无法验证");
    await expect(page.locator(".message.user")).toContainText("Unsent");
    checks.push("English timeline translates an undelivered pricing failure from its code");
  }
  if (replay) {
    const { tasks } = await rpc("task.list");
    assert.equal(tasks[0].readOnly, true);
    await page.getByText("Read-only replay", { exact: true }).waitFor();
    const switchNote = page.locator(".switch-note").nth(1);
    await switchNote.locator("summary").click();
    await switchNote.getByRole("button", { name: "View handoff record" }).click();
    await page.getByText("Recorded handoff", { exact: true }).waitFor();
    await page.locator(".route-summary").getByText("Antigravity → OpenCode").waitFor();
    await page.getByRole("button", { name: "Close", exact: true }).last().click();
    await page
      .locator(".message.agent")
      .getByRole("link", { name: "report.md", exact: true })
      .first()
      .click();
    await page
      .locator(".doc-preview")
      .getByText(/S02 出现两次/)
      .waitFor();
    await page.getByRole("button", { name: "Files", exact: true }).click();
    checks.push(
      "sample links open the corresponding local file preview",
    );
    await terminalShortcut(page);
    await expect(page.locator(".terminal-area")).toHaveCount(0);
    assert.equal(
      await page.getByRole("textbox", { name: "Task message" }).count(),
      0,
    );
    await page.locator(".file-line").getByRole("button", { name: "counts.tsv", exact: true }).click();
    await page.getByRole("cell", { name: "S02", exact: true }).waitFor();
    await page
      .getByRole("button", { name: "Settings", exact: false })
      .first()
      .click();
    await page.getByRole("combobox", { name: "language" }).selectOption("zh");
    await page.getByRole("button", { name: "关闭", exact: true }).click();
    await page.getByText("只读演示", { exact: true }).waitFor();
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(1280, 820),
    );
    await page
      .locator(".message.agent")
      .filter({ hasText: "已核对两张表" })
      .evaluate((node) => node.scrollIntoView({ block: "center" }));
    await page.waitForFunction(() => document.fonts.status === "loaded");
    await page.screenshot({
      path:
        process.env.GLINT_UI_CAPTURE_PATH ||
        (process.argv.includes("--capture")
          ? join(root, ".glint-build/relay-example.png")
          : join(dir, "replay.png")),
    });
    checks.push(
      "four synthetic segments opened read-only, receipt, transcript and TSV preview visible, controls sealed",
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        mode: liveRelay
          ? "live-controls-codex-opencode"
          : live
            ? "live-codex"
            : fixture
              ? "offline-test-receiver"
              : replay
                ? "synthetic-handoff"
                : "empty-host",
        checks,
        uncaughtErrors: errors,
      },
      null,
      2,
    ),
  );
} catch (e) {
  failed = true;
  if (lastPage)
    console.error(
      "Renderer check state",
      JSON.stringify({
        checks,
        errors,
        dialogs: await lastPage.locator('[role="dialog"]').allTextContents(),
        alerts: await lastPage.locator('[role="alert"]').allTextContents(),
        pane: (await lastPage.locator(".inspector").allTextContents())
          .join(" ")
          .slice(0, 400),
        title: await lastPage.title(),
        sidebar: (await lastPage.locator(".sidebar").allTextContents()).join(" ").slice(0, 650),
        hostLogTail: (
          await readFile(join(data, "logs/daemon.log"), "utf8").catch(() => "")
        ).slice(-2200),
      }),
    );
  throw e;
} finally {
  if (desktop) {
    const child = desktop.process();
    const kill = setTimeout(() => {
      if (child.exitCode == null) child.kill("SIGKILL");
    }, 5000);
    try {
      await desktop.close().catch(() => {});
    } finally {
      clearTimeout(kill);
    }
  }
  await stopFixtureHost(data);
  if (failed && liveRelay && process.env.GLINT_KEEP_UI_FAILURE === "1")
    console.error("Retained isolated UI evidence:", dir);
  else await rm(dir, { recursive: true, force: true });
}
