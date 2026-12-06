import { build } from "vite";
import { build as bundleHost } from "esbuild";
/** Real Electron/Host interaction test. --live adds one short Codex turn in a throwaway workspace. */
import { execFileSync } from "node:child_process";
import { _electron, expect } from "@playwright/test";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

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
async function fixtureTaskService() {
  const { createTaskService } = await import(
    "../packages/daemon/src/tasks/service.ts"
  );
  return createTaskService({
    dataDir: join(data, "state"),
    adapter: {
      async open() {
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
function twoPagePdf(firstColor = "1 0 0") {
  const stream = (color) => {
    const content = color + " rg 0 0 200 240 re f\n";
    return (
      "<< /Length " + content.length + " >>\nstream\n" + content + "endstream"
    );
  };
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 240] /Contents 4 0 R /Resources << >> >>",
    stream(firstColor),
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 240] /Contents 6 0 R /Resources << >> >>",
    stream("0 0 1"),
  ];
  let raw = "%PDF-1.4\n",
    entries = ["0000000000 65535 f "];
  for (const [i, object] of objects.entries()) {
    entries.push(String(raw.length).padStart(10, "0") + " 00000 n ");
    raw += i + 1 + " 0 obj\n" + object + "\nendobj\n";
  }
  raw += " ".repeat(160000) + "\n";
  const offset = raw.length;
  return (
    raw +
    "xref\n0 " +
    entries.length +
    "\n" +
    entries.join("\n") +
    "\ntrailer\n<< /Size " +
    entries.length +
    " /Root 1 0 R >>\nstartxref\n" +
    offset +
    "\n%%EOF\n"
  );
}

const errors = [];
async function stopHost() {
  try {
    const { port } = JSON.parse(
      await readFile(join(data, "state/daemon.lock"), "utf8"),
    );
    const token = (
      await readFile(join(data, "state/auth-token"), "utf8")
    ).trim();
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/rpc");
    await new Promise((ok, no) => {
      ws.once("open", ok);
      ws.once("error", no);
    });
    for (const [id, method, params] of [
      ["auth", "system.hello", { token }],
      ["shutdown", "system.shutdown", { stopRunningTasks: true }],
    ]) {
      const result = new Promise((ok, no) => {
        const timer = setTimeout(
          () => no(Error("Host shutdown timeout")),
          3000,
        );
        ws.once("message", (b) => {
          clearTimeout(timer);
          ok(b);
        });
      });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      await result;
    }
    ws.close();
    await delay(120);
  } catch {
    /* The temporary host may already be stopped. */
  }
}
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
        "A[Input] --> B[Output]",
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
  page.on("pageerror", (e) => errors.push(e.message));
  if (!replay) {
    await page.getByRole("heading", { name: "开始新的任务" }).waitFor();
    await page
      .getByRole("combobox", { name: "场景", exact: true })
      .selectOption("software-dev");
    await page
      .getByRole("button", { name: /检查|修复|审查|测试/ })
      .first()
      .click({ timeout: 15000 });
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
    await editor.fill("");
    checks.push("profile starter populates a draft");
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
    await page
      .getByRole("button", { name: "Search tasks", exact: false })
      .first()
      .click();
    await page
      .getByRole("textbox", { name: "Search", exact: true })
      .fill("no such task");
    await page.getByText("No matching tasks").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Toggle workspace panel" }).click();
    await page
      .getByText("Create a task to browse files and results here.")
      .waitFor();
    checks.push("keyboard modal and workspace panel");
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
    await page
      .getByRole("combobox", { name: "Choose agent" })
      .selectOption("codex");
    await page
      .getByRole("textbox", { name: "Task message" })
      .fill("Reply with UI_SMOKE_OK. Do not call tools or change files.");
    await page.getByRole("button", { name: "Send message" }).click();
    await page.waitForFunction(
      () => !!document.querySelector(".task-heading h1"),
      {},
      { timeout: 65000 },
    );
    await page.getByRole("button", { name: "counts.tsv", exact: true }).click();
    await page.getByRole("cell", { name: "S02" }).waitFor();
    await page.getByRole("button", { name: "observed_n", exact: true }).click();
    checks.push("real task workspace and sortable TSV");
    await page.getByRole("button", { name: "Terminal", exact: true }).click();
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
      .getByRole("button", { name: "Search tasks", exact: false })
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
    await page.getByRole("button", { name: /Renderer file checks/ }).click();
    const btn = (name) => page.getByRole("button", { name, exact: true });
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
    await btn("Diff").click();
    await page
      .locator(".diff-file")
      .filter({ hasText: "version.txt" })
      .getByText("-old", { exact: true })
      .waitFor();
    await btn("Toggle split view").click();
    assert.ok(await page.locator(".split-diff").first().isVisible());
    await btn("Files").click();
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
    await page.locator(".doc-preview .diagram svg").first().waitFor();
    checks.push(
      "Markdown table, KaTeX and Mermaid rendered from a workspace file",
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
    await page
      .getByRole("button", {
        name: "Reopen handoff draft · " + seededPreview.digest.slice(0, 8),
      })
      .click();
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
    await page.getByRole("button", { name: "Terminal", exact: true }).click();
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
      "open inspector automatically attached a new real PTY after an offline segment handoff; shell reported the selected venv",
    );
  }
  if (replay) {
    const { tasks } = await rpc("task.list");
    assert.equal(tasks[0].readOnly, true);
    await page.getByText("Read-only replay", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Review receipt" }).nth(1).click();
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
    assert.equal(
      await page
        .getByRole("button", { name: "Terminal", exact: true })
        .isDisabled(),
      true,
    );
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
  await stopHost();
  if (failed && liveRelay && process.env.GLINT_KEEP_UI_FAILURE === "1")
    console.error("Retained isolated UI evidence:", dir);
  else await rm(dir, { recursive: true, force: true });
}
