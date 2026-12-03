// Development harness. Only this Playwright window has a read-only bridge to its disposable Host.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const root = resolve(import.meta.dirname, "..");
const temp = await mkdtemp(join(tmpdir(), "glint-browser-debug-"));
const child = spawn(
  process.execPath,
  ["--import", "tsx", join(root, "packages/daemon/src/main.ts")],
  {
    cwd: root,
    env: {
      ...process.env,
      GLINT_HOME: temp,
      GLINT_PROFILES_DIR: join(root, "profiles"),
      GLINT_RUNTIME_DIR: join(root, "dist/app/runtime"),
    },
    stdio: "ignore",
  },
);
const done = once(child, "exit");
let server, browser, connection;
try {
  let state;
  for (let i = 0; i < 100 && !state; i++) {
    state = await readFile(join(temp, "state/daemon.lock"), "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (!state) await delay(80);
  }
  assert.equal(state?.pid, child.pid);
  connection = new HostConnection(
    state.port,
    state.port,
    () => {},
    () => {},
  );
  await connection.hello(
    (await readFile(join(temp, "state/auth-token"), "utf8")).trim(),
  );
  server = await createServer({
    configFile: join(root, "packages/web/vite.config.mjs"),
    cacheDir: join(temp, "vite"),
    server: { host: "127.0.0.1", port: 0, strictPort: true },
    logLevel: "error",
  });
  await server.listen();
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  const allowed = [
    "host.list",
    "task.list",
    "provider.list",
    "provider.listModels",
    "profile.list",
    "profile.getDetail",
    "env.scan",
    "settings.get",
  ];
  const calls = new Set();
  await page.exposeBinding(
    "glintDebugRead",
    async ({ frame }, host, method, params) => {
      if (
        frame !== page.mainFrame() ||
        new URL(frame.url()).origin !== origin ||
        host !== "local" ||
        !allowed.includes(method)
      )
        throw Error("Out-of-scope debug request");
      calls.add(method);
      if (method === "provider.listModels")
        return connection.call(method, { ...params, cachedOnly: true });
      return connection.call(method, params || {});
    },
  );
  await page.addInitScript(() => {
    window.glint = {
      rpc: (host, method, params) =>
        window.glintDebugRead(host, method, params),
      onEvent: () => () => {},
      badge: () => {},
    };
  });
  await page.goto(origin);
  await page.getByRole("heading", { name: "开始新的任务" }).waitFor();
  const shortcutsOnly = process.argv.includes("--shortcuts-only");
  if (!shortcutsOnly) {
    await page
      .getByRole("combobox", { name: "场景", exact: true })
      .selectOption("data-analysis");
    await page.getByRole("combobox", { name: "脚本环境" }).waitFor();
    await page.getByRole("button", { name: /数据集体检/ }).click();
    assert.ok(
      (await page.getByRole("textbox", { name: "任务消息" }).inputValue()).length,
    );
    assert.ok(
      calls.has("task.list") &&
        calls.has("profile.list") &&
        calls.has("provider.list"),
    );
  }
  const emulation = await page.context().newCDPSession(page);
  const userAgent = await page.evaluate(() => navigator.userAgent);
  const shortcutChecks = [];
  for (const [platform, key, prefix, language] of [
    ["MacIntel", "Meta", "⌘ ", "zh"],
    ["Win32", "Control", "Ctrl+", "en"],
    ["Linux x86_64", "Control", "Ctrl+", "zh"],
  ]) {
    await connection.call("settings.update", { values: { sendKey: "mod", language } });
    await emulation.send("Emulation.setUserAgentOverride", { userAgent, platform });
    await page.reload();
    const hints = page.locator(".sidebar kbd");
    await hints.first().waitFor();
    assert.deepEqual(await hints.allTextContents(), ["N", "K", ","].map((k) => prefix + k));
    const footerKey = key === "Meta" ? "⌘ ↵" : "Ctrl+Enter";
    await page.getByText(footerKey + (language === "en" ? " send" : " 发送"), { exact: true }).waitFor();
    await page.keyboard.press(`${key}+k`);
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press(`${key}+,`);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: language === "en" ? "Appearance & chat" : "外观与交互" }).click();
    const sendKey = dialog.getByRole("combobox", { name: "sendKey" });
    await sendKey.waitFor();
    assert.equal(await sendKey.locator('option[value="mod"]').textContent(), prefix + "Enter");
    const copy = await dialog.innerText();
    assert.ok(copy.includes(key === "Meta" ? "按住 ⌘ " : language === "en" ? "Hold Ctrl " : "按住 Ctrl "));
    assert.ok(!copy.includes(key === "Meta" ? "Ctrl" : "⌘"));
    await page.keyboard.press("Escape");
    await page.keyboard.press(`${key}+n`);
    await page.getByRole("heading", { name: language === "en" ? "Start a new task" : "开始新的任务" }).waitFor();
    shortcutChecks.push(platform);
  }
  console.log(
    JSON.stringify(
      {
        passed: true,
        browser: await browser.version(),
        origin: "loopback dev server",
        host: state.hostId,
        methods: [...calls].sort(),
        shortcutPlatforms: shortcutChecks,
        actions: shortcutsOnly ? ["verify platform shortcuts"] : [
          "open",
          "switch to data analysis",
          "environment picker visible",
          "fill unsent starter",
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await server?.close();
  connection?.close();
  if (child.exitCode == null) child.kill("SIGTERM");
  await done;
  await rm(temp, { recursive: true, force: true });
}
