import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  Menu,
  Tray,
  Notification,
  nativeImage,
  nativeTheme,
  protocol,
  shell,
  session,
  screen,
} from "electron";
import { execFile, spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  open,
  rename,
  writeFile,
  rm,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { HostConnection } from "../../daemon/src/transport";
import { badgeBitmap } from "./badge";
import { revealWindow, TaskNavigation, WindowsTaskToasts, type TaskTarget } from "./windows-toasts";
import { ownsNotificationShortcut, setDesktopIdentity, windowsTaskToast } from "./identity";

const launchClock = { entry: Date.now(), ready: 0, window: 0, navigation: 0 };
setDesktopIdentity(app);
protocol.registerSchemesAsPrivileged([
  {
    scheme: "glint-media",
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true,
    },
  },
]);
const data = path.resolve(
  process.env.GLINT_HOME || path.join(os.homedir(), ".glint"),
);
const startupPreferences = readFile(path.join(data, "config", "device-settings.json"), "utf8")
  .then(JSON.parse).catch(() => ({}));
if (process.env.GLINT_HOME) app.setPath("userData", path.join(data, "desktop"));
const runtime = () =>
  app.isPackaged
    ? path.join(process.resourcesPath, "runtime")
    : path.join(app.getAppPath(), "runtime");
const web = () => path.join(app.getAppPath(), "web", "index.html");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let win: BrowserWindow | null = null,
  tray: Tray | null = null,
  connected: HostConnection | null = null,
  pending: Promise<HostConnection> | null = null,
  quitting = false,
  retry: NodeJS.Timeout | undefined;
let prefs: Record<string, any> = {},
  badge = 0,
  lang = "zh";
let badgeWindow: BrowserWindow | null = null;
let boundsTimer: NodeJS.Timeout | undefined;
type Media = {
  host: string;
  taskId: string;
  path: string;
  mime: string;
  mtimeMs: number;
  size: number;
};
const media = new Map<string, Media>();
const remoteCache = new Map<string, any>();
const label = (zh: string, en: string) => (lang === "en" ? en : zh);
let windowsToasts: WindowsTaskToasts | undefined;
const taskNavigation = new TaskNavigation(({ hostId, taskId, focusApproval }) => {
  notify(hostId, "desktop.openTask", { taskId, focusApproval });
});
function openNotification(target: TaskTarget) {
  if (quitting) return;
  show();
  taskNavigation.select(target);
}
function showNotice(
  options: { title: string; body: string; silent: boolean },
  target?: TaskTarget,
) {
  if (process.platform === "win32" &&
      !ownsNotificationShortcut(app.getPath("appData"), process.execPath, shell.readShortcutLink)) {
    tray?.displayBalloon({
      title: options.title, content: options.body,
      noSound: options.silent, respectQuietTime: true,
    });
    return;
  }
  if (!Notification.isSupported()) return;
  const toast = windowsToasts && target ? windowsTaskToast(options) : undefined;
  const notice = new Notification(toast ?? options);
  if (target && toast && windowsToasts) {
    const routes = windowsToasts;
    void routes.remember(toast.id, target);
    notice.once("click", () => void routes.click(toast.id));
    // A timed-out banner fires close but may still be in Notification Center.
    notice.once("failed", () => void routes.forget(toast.id));
  } else if (target) notice.once("click", () => openNotification(target));
  notice.show();
}
function notify(hostId: string, method: string, params: any) {
  win?.webContents.send("glint:event", { hostId, method, params });
  if (
    method === "events.push" &&
    prefs.notify !== false &&
    !win?.isFocused() &&
    [
      "approval.requested",
      "question.requested",
      "segment.completed",
      "segment.failed",
    ].includes(params?.type)
  ) {
    showNotice({
      title:
        params.type === "approval.requested"
          ? label("Glint · 待审批", "Glint · Approval requested")
          : label("Glint · 任务更新", "Glint · Task update"),
      body: params.payload?.title || label("点此查看任务", "Open this task"),
      silent: prefs.sound === false,
    }, {
      hostId,
      taskId: params.taskId,
      focusApproval: params.type === "approval.requested" || params.type === "question.requested",
    });
  }
}
let localDisconnected = false;
function scheduleLocalReconnect(attempt = 0) {
  if (quitting || connected?.ws.readyState === 1) return;
  clearTimeout(retry);
  const delayMs = Math.min(5000, Math.round(700 * Math.pow(1.6, attempt)));
  retry = setTimeout(() => {
    if (quitting || connected?.ws.readyState === 1) return;
    acquire().catch(() => {
      if (!quitting && connected?.ws.readyState !== 1)
        scheduleLocalReconnect(Math.min(attempt + 1, 6));
    });
  }, delayMs);
}
async function acquire() {
  if (connected?.ws.readyState === 1) return connected;
  if (pending) return pending;
  pending = (async () => {
    const { HostConnection } = await import("../../daemon/src/transport");
    let started = false,
      last: Error | undefined;
    for (let i = 0; i < 51; i++) {
      let session: HostConnection | undefined;
      try {
        const [lock, auth] = await Promise.all([
          readFile(path.join(data, "state", "daemon.lock"), "utf8"),
          readFile(path.join(data, "state", "auth-token"), "utf8"),
        ]);
        const meta = JSON.parse(lock), key = auth.trim();
        session = new HostConnection(
          meta.port,
          meta.port,
          (m, p) => {
            if (m === "gateway.event") notify(p.hostId, p.method, p.params);
          },
          () => {
            if (connected === session) {
              connected = null;
              localDisconnected = true;
              notify("local", "host.connectionState", {
                state: "disconnected",
                hostId: "local",
              });
              if (!quitting) scheduleLocalReconnect(0);
            }
          },
        );
        const hello = await session.hello(key);
        const expected = await readFile(
          path.join(runtime(), "manifest.json"),
          "utf8",
        ).then((v) => JSON.parse(v).buildId);
        if (hello.buildId !== expected) {
          const state = await session.call("system.ping", {});
          if (!state.activeTasksCount && !state.openTerminalsCount) {
            await session.call("system.shutdown", { stopRunningTasks: false });
            session.close();
            for (
              let n = 0;
              n < 75 && existsSync(path.join(data, "state", "daemon.lock"));
              n++
            )
              await sleep(100);
            started = false;
            continue;
          }
          // Updating a client must leave a live provider or terminal on its existing host.
          notify("local", "desktop.updatePending", {
            current: hello.buildId,
            expected,
          });
        }
        connected = session;
        clearTimeout(retry);
        if (localDisconnected) {
          localDisconnected = false;
          notify("local", "host.connectionState", {
            state: "connected",
            hostId: "local",
          });
        }
        return session;
      } catch (e: any) {
        last = e;
        session?.close();
      }
      if (!started) {
        started = true;
        const child = spawn(
          process.execPath,
          [path.join(runtime(), "daemon.cjs")],
          {
            cwd: runtime(),
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: "1",
              GLINT_HOME: data,
              GLINT_RUNTIME_DIR: runtime(),
            },
            detached: true,
            windowsHide: true,
            stdio: "ignore",
          },
        );
        child.on("error", (e) => {
          last = e;
        });
        child.unref();
      }
      // A new Host publishes its lock as soon as its listener is ready. Give
      // the first handshake a few short retries without shortening the later
      // retry window for translated or busy hosts.
      await sleep(i < 4 ? 50 : 200);
    }
    throw last || Error("ERR_LOCAL_HOST_STARTUP");
  })().finally(() => {
    pending = null;
  });
  return pending;
}
async function rpc(host: string, method: string, params: any): Promise<any> {
  if (
    typeof host !== "string" ||
    !/^([a-z]+\.)[A-Za-z]+$/.test(method) ||
    !params ||
    typeof params !== "object" ||
    Array.isArray(params)
  )
    throw Error("ERR_BAD_REQUEST");
  if (/^(gateway|system)\./.test(method) && method !== "system.ping")
    throw Error("ERR_FORBIDDEN");
  const cacheKey = params.archived === true ? host + "/archived" : host;
  let result: any;
  try {
    const c = await acquire();
    result =
      host === "local"
        ? await c.call(method, params)
        : await c.call("gateway.forward", { hostId: host, method, params });
  } catch (e: any) {
    if (host !== "local" && method === "task.list") {
      const cached = await offlineIndex(cacheKey);
      if (cached) {
        const ids = Array.isArray(params.taskIds) ? new Set(params.taskIds) : null;
        return { ...cached, tasks: ids ? cached.tasks.filter((t: any) => ids.has(t.id)) : cached.tasks, offline: true };
      }
    }
    throw e;
  }
  if (host !== "local" && method === "task.list") {
    const rows = (result.tasks || []).map((t: any) => ({
      id: t.id, cwd: t.cwd, title: t.title, workspaceId: t.workspaceId, archived: t.archived,
      projectCwd: t.projectCwd, parentTaskId: t.parentTaskId, parallelGroupId: t.parallelGroupId, isScratch: t.isScratch,
      workspaceArchived: t.workspaceArchived, attentionState: t.attentionState, attentionReason: t.attentionReason,
      status: t.status, providerId: t.providerId, modelId: t.modelId, profileId: t.profileId,
      updatedAt: t.updatedAt, lastEventSeq: t.lastEventSeq,
    }));
    const ids = Array.isArray(params.taskIds) ? new Set(params.taskIds) : null;
    const previous = ids ? await offlineIndex(cacheKey) : undefined;
    const tasks = ids ? [...rows, ...(previous?.tasks || []).filter((t: any) => !ids.has(t.id))] : rows;
    const index = { tasks, cachedAt: new Date().toISOString() };
    remoteCache.set(cacheKey, index);
    void cacheIndex(cacheKey, index);
  }
  if (
    host === "local" &&
    (method === "settings.get" || method === "settings.update")
  ) {
    prefs = result.settings;
    const language = prefs.language || "zh";
    if (lang !== language) {
      lang = language;
      refreshMenu();
    }
  }
  if (method === "fs.readFilePreview" && result.mime) {
    const key = createHash("sha256")
      .update(
        JSON.stringify([host, params.taskId, result.path, result.mtimeMs]),
      )
      .digest("hex");
    media.set(key, {
      host,
      taskId: params.taskId,
      path: result.path,
      mime: result.mime,
      size: result.size,
      mtimeMs: result.mtimeMs,
    });
    if (media.size > 512) media.delete(media.keys().next().value!);
    result.dataUrl = "glint-media://preview/" + key;
  }
  return result;
}
// Keep offline summaries independent so updating one Host never rewrites another.
const indexSaves = new Map<string, Promise<void>>();
const indexFile = (host: string) => path.join(data, "desktop-index",
  createHash("sha256").update(host).digest("hex") + ".json");
function cacheIndex(host: string, index: object) {
  const file = indexFile(host);
  const save = (indexSaves.get(host) ?? Promise.resolve()).then(async () => {
    if (remoteCache.get(host) !== index) return;
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file + ".tmp", JSON.stringify(index), { mode: 0o600 });
    await rename(file + ".tmp", file);
  }).catch(() => {}).finally(() => {
    if (indexSaves.get(host) === save) indexSaves.delete(host);
  });
  indexSaves.set(host, save);
  return save;
}
async function offlineIndex(host: string) {
  if (remoteCache.has(host)) return remoteCache.get(host);
  try { return JSON.parse(await readFile(indexFile(host), "utf8")); }
  catch {
    try { return JSON.parse(await readFile(path.join(data, "desktop-index.json"), "utf8"))[host]; }
    catch { return undefined; }
  }
}
function fromWorkbench(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
  return !!win && e.sender === win.webContents &&
    e.senderFrame === win.webContents.mainFrame &&
    e.senderFrame.url.split("#")[0] === pathToFileURL(web()).href;
}
function trusted(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
  if (!fromWorkbench(e)) throw Error("ERR_UNTRUSTED_WINDOW");
}
const quoteShell = (x: string) => "'" + x.replaceAll("'", "'\\''") + "'";
function openWindowsTerminal(program: string, args: string[], env: Record<string, string> = {}) {
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  const setup = Object.entries(env).map(([key, value]) =>
    "[Environment]::SetEnvironmentVariable(" + [key, value, "Process"].map(quote).join(",") + ")",
  );
  const command = [...setup, "& " + [program, ...args].map(quote).join(" ")].join("; ");
  return openWindowsPowerShell(command);
}
async function openWindowsPowerShell(command: string) {
  const system = process.env.SystemRoot || "C:\\Windows";
  const powershell = path.join(system, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  const shellArgs = ["-NoLogo", "-NoProfile", "-NoExit", "-EncodedCommand", encoded];
  const launch = (binary: string, args: string[], windowsVerbatimArguments = false) =>
    new Promise<boolean>((resolve) => {
      const child = spawn(binary, args, { stdio: "ignore", windowsHide: true, windowsVerbatimArguments });
      child.once("spawn", () => { child.unref(); resolve(true); });
      child.once("error", () => resolve(false));
    });
  const opened = await launch("wt.exe", ["-w", "new", "new-tab", powershell, ...shellArgs]) ||
    await launch(path.join(system, "System32/cmd.exe"),
      ["/d", "/s", "/c", 'start "" "' + powershell + '" ' + shellArgs.join(" ")], true);
  return { opened, command };
}
async function openTerminalCommand(command: string) {
  if (process.platform !== "darwin") return { command, opened: false };
  // Launch Services opens a fresh Terminal without scripting the user's existing sessions.
  const dir = await mkdtemp(path.join(os.tmpdir(), "glint-login-"));
  const file = path.join(dir, "Glint.command");
  const script =
    "#!/bin/sh\n/bin/rm -f -- " +
    quoteShell(file) +
    "\n/bin/rmdir " +
    quoteShell(dir) +
    " 2>/dev/null || true\n" +
    command +
    "\n";
  await writeFile(file, script, { mode: 0o700 });
  try {
    await new Promise<void>((resolve, reject) =>
      execFile(
        "/usr/bin/open",
        ["-a", "Terminal", file],
        { timeout: 12000 },
        (err) => (err ? reject(err) : resolve()),
      ),
    );
    return { opened: true, command };
  } catch {
    await rm(dir, { recursive: true, force: true });
    return { opened: false, command };
  }
}
async function openDemo() {
  const demoHome =
    process.env.GLINT_DEMO_HOME ||
    path.join(app.getPath("appData"), "Glint Demo", "Orders-1");
  if (path.resolve(demoHome) === data) {
    show();
    return;
  }
  try {
    const { prepareDemo } = await import("./relay-demo.ts");
    prepareDemo(demoHome);
    const env: NodeJS.ProcessEnv = { ...process.env, GLINT_HOME: demoHome };
    delete env.ELECTRON_RUN_AS_NODE;
    const demo = spawn(
      process.execPath,
      [
        ...(app.isPackaged ? [] : [app.getAppPath()]),
        "--glint-replay-home=" + demoHome,
      ],
      { env, detached: true, stdio: "ignore" },
    );
    demo.on("error", (e) => dialog.showErrorBox("Glint", e.message));
    demo.unref();
  } catch (e: any) {
    dialog.showErrorBox(
      label("无法打开演示", "Could not open demo"),
      e.message,
    );
  }
}
function show() {
  if (!win) void makeWindow();
  else revealWindow(win);
  app.dock?.show();
}
function syncBadge(n: number) {
  const count = Math.max(0, Math.min(Math.trunc(n) || 0, 9999));
  if (count === badge && badgeWindow === win) return;
  badge = count;
  badgeWindow = win;
  app.dock?.setBadge(badge ? String(badge) : "");
  if (process.platform === "win32" && win) {
    const icon = badge ? nativeImage.createFromBitmap(badgeBitmap(badge), {width: 16, height: 16}) : null;
    win.setOverlayIcon(icon, badge ? label("待处理 ", "Needs attention ") + badge : "");
  }
  refreshMenu();
}
function refreshMenu() {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: label("打开 Glint", "Open Glint"), click: show },
      { label: label("待处理", "Needs you") + " (" + badge + ")", click: show },
      { type: "separator" },
      {
        label: label("退出 Glint，保留后台", "Quit, keep tasks running"),
        click: () => app.quit(),
      },
      {
        label: label("停止本机任务并退出…", "Stop local tasks and quit…"),
        click: async () => {
          try {
            const c = await acquire();
            const tasks = await c.call("task.list", {});
            const names = (tasks.tasks || [])
              .filter((t: any) =>
                ["working", "needs_you"].includes(t.attentionState),
              )
              .map((t: any) => t.title)
              .join("\n");
            const v = await dialog.showMessageBox({
              type: "warning",
              message: label(
                "停止本机任务并退出？",
                "Stop local tasks and quit?",
              ),
              detail:
                names ||
                label("本机后台服务将关闭。", "The local Host will stop."),
              buttons: [
                label("取消", "Cancel"),
                label("停止并退出", "Stop and quit"),
              ],
              cancelId: 0,
              defaultId: 0,
            });
            if (v.response === 1) {
              quitting = true;
              try {
                await c.call("system.shutdown", { stopRunningTasks: true });
              } catch {}
              app.quit();
            }
          } catch {
            quitting = false;
            app.quit();
          }
        },
      },
    ]),
  );
}
async function makeWindow() {
  if (win) return;
  const b = prefs.windowBounds || {};
  const visible =
    Number.isFinite(b.x) &&
    Number.isFinite(b.y) &&
    screen
      .getAllDisplays()
      .some(
        ({ workArea: a }) =>
          b.x + 80 > a.x &&
          b.x < a.x + a.width - 80 &&
          b.y >= a.y &&
          b.y < a.y + a.height - 40,
      );
  launchClock.window = Date.now();
  win = new BrowserWindow({
    ...(visible ? { x: b.x, y: b.y } : {}),
    width: Math.max(960, Math.min(Number(b.width) || 1280, 2400)),
    height: Math.max(620, Math.min(Number(b.height) || 820, 1800)),
    minWidth: 960,
    minHeight: 620,
    title: "Glint",
    icon: process.platform === "win32" ? path.join(runtime(), "icon.ico") : undefined,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#131416" : "#f6f7f9",
    webPreferences: {
      preload: path.join(app.getAppPath(), "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  const saveBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (win) {
        const bounds = win.getNormalBounds();
        void rpc("local", "settings.update", {
          values: { windowBounds: bounds },
        }).catch(() => {});
      }
    }, 500);
  };
  win.on("resize", saveBounds);
  win.on("move", saveBounds);
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    const w = win;
    if (!w) return;
    void (async () => {
      if (prefs.closeBehavior === "ask") {
        const r = await dialog.showMessageBox(w, {
          message: label(
            "退出 Glint？后台任务会继续。",
            "Quit Glint? Tasks will continue in the background.",
          ),
          buttons: [label("取消", "Cancel"), label("退出", "Quit")],
          cancelId: 0,
        });
        if (r.response === 1) app.quit();
        return;
      }
      if ((prefs.closeBehavior ?? (process.platform === "darwin" ? "tray" : "active")) === "tray") {
        w.hide();
        return;
      }
      const pingHost = connected?.ws.readyState === 1
        ? Promise.race([
            connected.call("system.ping", {}).then(
              (v: any) => v.activeTasksCount + (v.openTerminalsCount || 0),
            ),
            sleep(1500).then(() => null),
          ]).catch(() => null)
        : Promise.resolve(0);
      const count = await pingHost;
      if (count === 0) {
        app.quit();
        return;
      }
      w.hide();
      if (count && prefs.notify !== false)
        showNotice({
          title: "Glint",
          body: label(
            count + " 个本机任务继续在后台运行。",
            count + " local tasks continue in the background.",
          ),
          silent: true,
        });
    })();
  });
  win.on("closed", () => {
    taskNavigation.reset();
    win = null;
  });
  // Negotiate the local Host while the workbench loads. The renderer can
  // still edit a draft with a slow Host. Its RPCs share this same handshake.
  win.webContents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) taskNavigation.reset();
  });
  win.webContents.once("did-start-loading", () => void acquire().catch(() => {}));
  launchClock.navigation = Date.now();
  await win.loadFile(web());
}
function mediaResponse(req: Request) {
  const key = new URL(req.url).pathname.slice(1),
    m = media.get(key);
  if (!m) return new Response("", { status: 404 });
  const range = req.headers.get("Range"),
    match = range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0,
    end = m.size - 1;
  if (range) {
    if (!match) return new Response("", { status: 416 });
    if (!match[1]) start = Math.max(0, m.size - Number(match[2]));
    else start = Number(match[1]);
    if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
    if (!Number.isSafeInteger(start) || start > end || start < 0)
      return new Response("", { status: 416 });
  }
  const length = Math.max(0, end - start + 1);
  let cursor = start;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cursor > end) {
        controller.close();
        return;
      }
      try {
        const r = await rpc(m.host, "fs.readChunk", {
          taskId: m.taskId,
          relOrAbsPath: m.path,
          mtimeMs: m.mtimeMs,
          offset: cursor,
          length: Math.min(256 * 1024, end - cursor + 1),
        });
        const bytes = Buffer.from(r.base64, "base64");
        if (!bytes.length) throw Error("ERR_MEDIA_CHANGED");
        cursor += bytes.length;
        controller.enqueue(bytes);
      } catch (e) {
        controller.error(e);
      }
    },
  });
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      "Cache-Control": "private, no-cache",
      "Content-Type": m.mime,
      "Content-Length": String(length),
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      ...(range
        ? { "Content-Range": "bytes " + start + "-" + end + "/" + m.size }
        : {}),
    },
  });
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", show);
  app.on("before-quit", () => {
    quitting = true;
    clearTimeout(retry);
  });
  app.on("window-all-closed", () => {});
  app.on("activate", show);
  app
    .whenReady()
    .then(async () => {
      launchClock.ready = Date.now();
      // The saved window preferences are local. A slow or offline Host must never delay the window.
      prefs = await startupPreferences;
      lang = prefs.language || "zh";
      session.defaultSession.setPermissionRequestHandler(
        (contents, permission, answer) =>
          answer(
            permission === "clipboard-sanitized-write" &&
              contents === win?.webContents &&
              contents.getURL() === pathToFileURL(web()).href,
          ),
      );
      session.defaultSession.webRequest.onHeadersReceived(
        { urls: [pathToFileURL(web()).href] },
        (details, answer) => {
          if (details.resourceType !== "mainFrame") {
            answer({ responseHeaders: details.responseHeaders });
            return;
          }
          answer({
            responseHeaders: {
              ...details.responseHeaders,
              "Content-Security-Policy": [
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: glint-media:; font-src 'self' data:; frame-src glint-media:; object-src glint-media:; connect-src 'self' glint-media:; worker-src 'self' blob:; base-uri 'none'; form-action 'none'",
              ],
            },
          });
        },
      );
      protocol.handle("glint-media", mediaResponse);
      ipcMain.on("glint:events-ready", (e) => {
        if (fromWorkbench(e)) taskNavigation.subscribe();
      });
      ipcMain.handle("glint:rpc", (e, h, m, p) => {
        trusted(e);
        if (m === "host.authenticateSsh") throw Error("ERR_FORBIDDEN");
        return rpc(h, m, p).catch(error => {
          if (typeof error?.code === "string" && error.code !== "ERR_RPC" && /^ERR_[A-Z0-9_]+$/.test(error.code) &&
              !error.message.startsWith(error.code))
            throw Error(error.code + ": " + error.message);
          throw error;
        });
      });
      ipcMain.handle("glint:hostAuthenticateSsh", (e, hostId, credential, kind, deployKey) => {
        trusted(e);
        if (typeof hostId !== "string" || typeof credential !== "string" ||
            !["password", "passphrase"].includes(kind) || typeof deployKey !== "boolean")
          throw Error("ERR_SSH_CREDENTIAL");
        return rpc("local", "host.authenticateSsh", { hostId, credential, kind, deployKey });
      });
      ipcMain.handle("glint:version", (e) => {
        trusted(e);
        return app.getVersion();
      });
      ipcMain.handle("glint:desktopInfo", (e) => {
        trusted(e);
        return { version: app.getVersion(), platform: process.platform, arch: process.arch, launchClock,
          translated: process.platform === "darwin" && app.runningUnderARM64Translation };
      });
      ipcMain.handle("glint:pick", async (e, kind) => {
        trusted(e);
        const r = await dialog.showOpenDialog(win!, {
          properties: [kind === "directory" ? "openDirectory" : "openFile"],
        });
        return r.canceled ? null : r.filePaths[0];
      });
      ipcMain.on("glint:badge", (e, n) => {
        trusted(e);
        syncBadge(n);
      });
      ipcMain.handle("glint:login", async (e, h, provider) => {
        trusted(e);
        if (!["codex", "antigravity", "opencode"].includes(provider))
          throw Error("ERR_PROVIDER_UNKNOWN");
        const login = await rpc(h, "provider.loginEnvironment", { providerId: provider });
        if (!login?.binaryPath || !Array.isArray(login.args))
          throw Error("ERR_PROVIDER_LOGIN_ENVIRONMENT");
        const binary = login.binaryPath, args = login.args;
        const env: Record<string, string> = {};
        for (const key of ["CODEX_HOME", "CODEX_SQLITE_HOME"])
          if (provider === "codex" && typeof login.env?.[key] === "string") env[key] = login.env[key];
        if (h === "local" && process.platform === "win32")
          return openWindowsTerminal(binary, args, env);
        const assignments = Object.entries(env).map(([key, value]) => key + "=" + quoteShell(value));
        let command = [...assignments, ...[binary, ...args].map(quoteShell)].join(" ");
        if (h !== "local") {
          const hosts = await rpc("local", "host.list", {}),
            entry = hosts.hosts.find((item: any) => item.id === h);
          if (!entry) throw Error("ERR_HOST_NOT_FOUND");
          const identity = entry.glintIdentityFile || entry.identityFile;
          const idOnly = entry.glintIdentityFile ? ["-o", "IdentitiesOnly=yes"] : [];
          if (process.platform === "win32")
            return openWindowsTerminal("ssh.exe", [
              "-t", "-o", "StrictHostKeyChecking=yes",
              ...(entry.port ? ["-p", String(entry.port)] : []),
              ...idOnly,
              ...(identity ? ["-i", identity] : []),
              entry.sshTarget, command,
            ]);
          const hasSharedSession = await new Promise<boolean>((resolve) =>
            execFile(
              "/usr/bin/ssh",
              [
                "-S",
                "~/.ssh/glint-%C",
                "-O",
                "check",
                ...(entry.port ? ["-p", String(entry.port)] : []),
                entry.sshTarget,
              ],
              { timeout: 2000 },
              (e) => resolve(!e),
            ),
          );
          command =
            "ssh -t -o StrictHostKeyChecking=yes " +
            (hasSharedSession ? "-o ControlPath=~/.ssh/glint-%C " : "") +
            (entry.port ? "-p " + Number(entry.port) + " " : "") +
            (entry.glintIdentityFile ? "-o IdentitiesOnly=yes " : "") +
            (identity
              ? "-i " + quoteShell(identity) + " "
              : "") +
            quoteShell(entry.sshTarget) +
            " " +
            quoteShell(command);
        }
        return openTerminalCommand(command);
      });
      ipcMain.handle("glint:nativeSession", async (event, host, taskId, expectedSegmentId, destination = "default") => {
        trusted(event);
        if (!["default", "opencode-project"].includes(destination)) throw Error("ERR_INVALID");
        const args = { taskId, expectedSegmentId };
        const dest = await rpc(host, "task.nativeOpen", args);
        try {
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,127}$/.test(dest.vendorSessionId)) throw Error("ERR_NATIVE_SESSION_MISSING");
          if (destination === "opencode-project") {
            if (host !== "local" || process.platform !== "darwin" || dest.providerId !== "opencode")
              throw Error("ERR_NATIVE_UNAVAILABLE");
            // The public desktop link opens a project. It cannot select an existing chat.
            const url = new URL("opencode://open-project");
            url.searchParams.set("directory", dest.cwd);
            await shell.openExternal(url.href);
            return { opened: true, target: "project" };
          }
          if (dest.providerId === "codex" && host === "local" && process.platform === "darwin") {
            try {
              await shell.openExternal("codex://threads/" + encodeURIComponent(dest.vendorSessionId));
              return { opened: true, target: "desktop" };
            } catch { /* A user may have only the CLI installed. */ }
          }
          const argv = dest.providerId === "codex" ? ["resume", dest.vendorSessionId]
            : dest.providerId === "antigravity" ? ["--conversation", dest.vendorSessionId]
            : dest.providerId === "opencode" ? [dest.cwd, "--session", dest.vendorSessionId] : null;
          if (!argv) throw Error("ERR_PROVIDER_UNKNOWN");
          const command = "cd " + quoteShell(dest.cwd) + " && " + [dest.binary, ...argv].map(quoteShell).join(" ");
          if (host !== "local") {
            const { hosts } = await rpc("local", "host.list", {});
            const entry = hosts.find((item: any) => item.id === host);
            if (!entry?.sshTarget) throw Error("ERR_HOST_NOT_FOUND");
            const identity = entry.glintIdentityFile || entry.identityFile;
            const args = [
              "-t", "-o", "StrictHostKeyChecking=yes",
              ...(entry.port ? ["-p", String(entry.port)] : []),
              ...(entry.glintIdentityFile ? ["-o", "IdentitiesOnly=yes"] : []),
              ...(identity ? ["-i", identity] : []),
              entry.sshTarget, command,
            ];
            if (process.platform === "win32") return openWindowsTerminal("ssh.exe", args);
            return openTerminalCommand(["ssh", ...args].map(quoteShell).join(" "));
          }
          if (process.platform === "win32") {
            const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
            const nativeCommand = "Set-Location -ErrorAction Stop -LiteralPath " + quote(dest.cwd) + "; & " +
              [dest.binary, ...argv].map(quote).join(" ");
            return openWindowsPowerShell(nativeCommand);
          }
          return await openTerminalCommand(command);
        } catch (err) {
          await rpc(host, "task.nativeReturn", { ...args, confirmedStopped:true }).catch(() => {});
          throw err;
        }
      });
      ipcMain.handle("glint:hostLogin", async (e, id) => {
        trusted(e);
        const { hosts } = await rpc("local", "host.list", {});
        const h = hosts.find((v: any) => v.id === id && v.sshTarget);
        if (!h) throw Error("ERR_HOST_NOT_FOUND");
        const identity = h.glintIdentityFile || h.identityFile;
        const idOnly = h.glintIdentityFile ? ["-o", "IdentitiesOnly=yes"] : [];
        if (process.platform === "win32")
          return openWindowsTerminal("ssh.exe", [
            "-o", "StrictHostKeyChecking=ask", ...(h.port ? ["-p", String(h.port)] : []),
            ...idOnly,
            ...(identity ? ["-i", identity] : []), h.sshTarget,
          ]);
        const args = [
          "ssh",
          "-MNf",
          "-o",
          "ControlPersist=2h",
          "-o",
          "StrictHostKeyChecking=ask",
          "-S",
          path.join(os.homedir(), ".ssh", "glint-%C"),
          ...(h.port ? ["-p", String(h.port)] : []),
          ...idOnly,
          ...(identity ? ["-i", identity] : []),
          h.sshTarget,
        ];
        await mkdir(path.join(os.homedir(), ".ssh"), {
          recursive: true,
          mode: 0o700,
        });
        return openTerminalCommand(args.map(quoteShell).join(" "));
      });
      ipcMain.handle("glint:openFile", async (e, h, t, f) => {
        trusted(e);
        const d = await rpc(h, "fs.readFilePreview", {
          taskId: t,
          relOrAbsPath: f,
        });
        if (!d.mime) throw Error("ERR_UNSUPPORTED_FORMAT");
        if (h === "local") return shell.openPath(d.path);
        const dest = await dialog.showSaveDialog(win!, {
          defaultPath: path.basename(f),
        });
        if (dest.canceled || !dest.filePath) return;
        const tmp = dest.filePath + "." + randomUUID() + ".part";
        const fd = await open(tmp, "wx", 0o600);
        try {
          for (let offset = 0; offset < d.size; ) {
            const r = await rpc(h, "fs.readChunk", {
              taskId: t,
              relOrAbsPath: f,
              mtimeMs: d.mtimeMs,
              offset,
              length: Math.min(262144, d.size - offset),
            });
            const bytes = Buffer.from(r.base64, "base64");
            if (!bytes.length) throw Error("ERR_MEDIA_CHANGED");
            await fd.writeFile(bytes);
            offset += bytes.length;
          }
          await fd.close();
          await rename(tmp, dest.filePath);
          return shell.openPath(dest.filePath);
        } finally {
          await fd.close().catch(() => {});
          await rm(tmp, { force: true });
        }
      });
      ipcMain.handle("glint:revealFile", async (e, host, taskId, item) => {
        trusted(e);
        if (host !== "local" || typeof item !== "string" || !item || !taskId)
          throw Error("ERR_LOCAL_TASK_REQUIRED");
        const { task } = await rpc(host, "task.open", { taskId, limit: 1 });
        const folder = await realpath(task.cwd);
        const file = await realpath(path.resolve(folder, item));
        const relative = path.relative(folder, file);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
          throw Error("ERR_PATH_OUTSIDE_WORKSPACE");
        shell.showItemInFolder(file);
      });
      // AppKit can take time to register its menu bar item. Start loading the
      // Mac window first so the renderer can prepare the workspace concurrently.
      // Finish the first navigation before AppKit installs synchronous tray/menu items.
      if (process.platform === "win32") {
        const routes = new WindowsTaskToasts(data, openNotification);
        await routes.restore();
        windowsToasts = routes;
        Notification.handleActivation(details => void routes.activate(details));
        // Start the COM presenter for clicks on prior toasts even before our
        // first new notification. Only the installed copy may own the link.
        if (ownsNotificationShortcut(app.getPath("appData"), process.execPath, shell.readShortcutLink))
          Notification.isSupported();
      }
      if (process.platform === "darwin") await makeWindow();
      const imgPath = path.join(runtime(), process.platform === "win32" ? "icon.ico" : "tray.png");
      if (existsSync(imgPath)) {
        if (process.platform === "darwin") {
          const icon = nativeImage.createFromPath(imgPath);
          icon.setTemplateImage(true);
          tray = new Tray(icon);
        } else {
          tray = new Tray(imgPath);
        }
        tray.setToolTip("Glint");
        tray.on("click", show);
        if (process.platform === "win32") tray.on("balloon-click", show);
        refreshMenu();
      }
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: "Glint",
            submenu: [
              { role: "about" },
              {
                id: "recorded-relay",
                label: label("打开接力示例", "Open handoff example"),
                click: () => void openDemo(),
              },
              { type: "separator" },
              { role: "hide" },
              { role: "quit" },
            ],
          },
          {
            label: label("编辑", "Edit"),
            submenu: [
              { role: "undo" },
              { role: "redo" },
              { type: "separator" },
              { role: "cut" },
              { role: "copy" },
              { role: "paste" },
              { role: "selectAll" },
            ],
          },
          {
            label: label("显示", "View"),
            submenu: [
              { role: "resetZoom" },
              { role: "zoomIn" },
              { role: "zoomOut" },
              { role: "togglefullscreen" },
            ],
          },
          ...(process.platform === "darwin" ? [{
            role: "windowMenu" as const,
            label: label("窗口", "Window"),
            submenu: [{ role: "minimize" as const }, { role: "zoom" as const },
              { type: "separator" as const }, { role: "front" as const }],
          }] : []),
        ]),
      );
      if (process.platform !== "darwin") await makeWindow();
    })
    .catch((e) => dialog.showErrorBox("Glint", e.message));
}
