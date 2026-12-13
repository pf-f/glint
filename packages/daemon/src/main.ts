import { createMediaStream } from "./media-stream.ts";
import { rpcError } from "../../protocol/src/errors.ts";
import { createServer } from "node:http";
import {
  randomBytes,
  timingSafeEqual,
  randomUUID,
  createHash,
} from "node:crypto";
import {
  mkdir,
  writeFile,
  readFile,
  rename,
  rm,
  stat,
  chmod,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { DatabaseSync } from "node:sqlite";
import { createTaskService } from "./tasks/service";
import { createTurnReview } from "./tasks/review-diff.ts";
import { createParallelFiles } from "./tasks/parallel-files";
import { assertParallelIsolation } from "./providers/parallel-isolation";
import { createAdapters } from "./providers/index";
import type { TaskAdapter } from "../../protocol/src/tasks";
import { createRemote } from "./remote";
import { createFiles } from "./files";
import { createAttachmentUploads } from "./attachment-upload";
import { createTerminals } from "./terminal";

import { hostLog } from "./host-log";

async function run() {
  process.umask(0o077);
  const data = path.resolve(
      process.env.GLINT_HOME || path.join(os.homedir(), ".glint"),
    ),
    state = path.join(data, "state"),
    runtime =
      process.env.GLINT_RUNTIME_DIR || path.dirname(process.argv[1] || ".");
  const remoteOnly = process.argv.includes("--remote");
  await mkdir(state, { recursive: true, mode: 0o700 });
  const owner = new DatabaseSync(path.join(state, "owner.sqlite"));
  try {
    owner.exec(
      "PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (id INTEGER);",
    );
  } catch (e: any) {
    if (String(e.message).includes("locked")) {
      owner.close();
      return;
    }
    throw e;
  }
  // Earlier development builds kept the database in the data root. SQLite snapshots include committed WAL pages.
  const oldDb = path.join(data, "host.sqlite"),
    newDb = path.join(state, "host.sqlite");
  if (
    !(await stat(newDb).catch(() => null)) &&
    (await stat(oldDb).catch(() => null))
  ) {
    const dest = newDb + "." + randomUUID() + ".tmp";
    const source = new DatabaseSync(oldDb, { readOnly: true });
    try {
      source.prepare("VACUUM INTO ?").run(dest);
      await chmod(dest, 0o600);
      await rename(dest, newDb);
    } finally {
      source.close();
      await rm(dest, { force: true });
    }
  }
  const manifest = await readFile(path.join(runtime, "manifest.json"), "utf8")
    .then((v) => JSON.parse(v))
    .catch(() => null);
  const buildId = manifest?.buildId ?? null;
  const instanceId = randomUUID(),
    token = randomBytes(32).toString("hex");
  const infoFile = path.join(state, "daemon.lock"),
    keyFile = path.join(state, "auth-token"),
    configFile = path.join(data, "config", "device-settings.json");
  await mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
  if (!(await stat(configFile).catch(() => null))) {
    const previous = path.join(data, "settings.json");
    try {
      await rename(previous, configFile);
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(await readFile(configFile, "utf8"));
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  let saving = Promise.resolve();
  function saveSettings(values: Record<string, unknown>) {
    const op = saving.then(async () => {
      const merged = { ...settings };
      for (const [k, v] of Object.entries(values || {})) {
        if (
          ![
            "language",
            "theme",
            "fontSize",
            "sendKey",
            "notify",
            "sound",
            "closeBehavior",
            "activeBehavior",
            "permissionMode",
            "protectInstallDelete",
            "nativeGrouping",
            "windowBounds",
          ].includes(k)
        )
          continue;
        if (v == null || (typeof v === "object" && k !== "windowBounds"))
          continue;
        if (k === "nativeGrouping") {
          if (v === "project" || v === "glint") merged[k] = v;
          else if (v === "off") merged[k] = "project"; // Received from a 1.6.0 client.
          continue;
        }
        merged[k] = v;
      }
      const tmp = configFile + ".tmp";
      await writeFile(tmp, JSON.stringify(merged), { mode: 0o600 });
      await rename(tmp, configFile);
      settings = merged;
      return { settings };
    });
    saving = op.then(
      () => {},
      () => {},
    );
    return op;
  }
  if (settings.nativeGrouping === "off") await saveSettings({nativeGrouping: "project"});
  else if (settings.nativeGrouping !== "glint") settings.nativeGrouping = "project";
  const clients = new Set<WebSocket>();
  const direct = new WeakMap<
    WebSocket,
    { all: boolean; tasks: Set<string>; terminals: Set<string> }
  >();
  const notify = (h: string, m: string, p: any) => {
    const raw = JSON.stringify({
      jsonrpc: "2.0",
      method: "gateway.event",
      params: { hostId: h, method: m, params: p },
    });
    for (const c of clients)
      if (c.readyState === WebSocket.OPEN) {
        if (c.bufferedAmount >= 8 * 1024 * 1024)
          c.close(1013, "Reconnect and replay");
        else {
          const subscription = direct.get(c);
          if (!subscription) c.send(raw);
          else if (
            m === "host.connectionState" ||
            (h === "local" &&
              (m.startsWith("terminal.")
                ? subscription.terminals.has(p.terminalId)
                : subscription.tasks.has(p.taskId) ||
                  (m === "events.push" && subscription.all)))
          )
            c.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: m,
                params:
                  m === "stream.delta"
                    ? { ...p, ...p.payload, payload: undefined }
                    : p,
              }),
            );
        }
      }
  };
  const adapters = createAdapters({
    dataDir: data,
    groupMode: () => settings.nativeGrouping === "glint" ? "glint" : "project",
    onGroupingChanged: (taskId) => notify("local", "task.groupingChanged", {taskId}),
    onCatalogChanged: (providerId) => notify("local", "provider.catalogChanged", { providerId }),
  });
  const files = createFiles(data, async (id) => {
    const loc = tasks.taskLocation(id);
    return { cwd: loc.cwd, projectCwd: loc.projectCwd };
  });
  const uploads = createAttachmentUploads(data);
  const review = createTurnReview(data);
  const tasks = createTaskService({
    parallel: {
      files: createParallelFiles(data),
      assertIsolation: assertParallelIsolation,
      probe: (p) => adapters.probeCollaboration(p),
      managedWorktrees: path.join(data, "worktrees"),
      freezeReview: review.freeze,
      enabled: () => settings.parallelEnabled !== false,
    },
    inspectNativeSession: adapters.inspectNativeSession,
    resolveAttachments: uploads.read,
    attachmentDataDir: data,
    captureReview: review.capture,
    discardReview: review.discard,
    canArchiveTask: (id: string): boolean => !terms.hasTask(id),
    dataDir: state,
    adapter: adapters as unknown as TaskAdapter,
    resolveLaunch: (p) =>
      adapters.resolveLaunch({
        ...p,
        protectInstallDelete: settings.protectInstallDelete !== false,
      }) as any,
    publish: (e) =>
      notify(
        "local",
        e.type === "stream.delta" ? "stream.delta" : "events.push",
        e,
      ),
    beforeFirstTurn: (t) => files.begin(t.taskId, t.cwd),
    fileChanges: (taskId) =>
      files.call("fs.changedFiles", { taskId }) as Promise<Record<string, any>>,
    changedFiles: async (taskId) =>
      ((await files.call("fs.changedFiles", { taskId })) as any).files.map(
        (f: any) => f.path,
      ),
  });
  if (!tasks.isReplay) {
    await adapters.startGrouping();
    void adapters.warmCatalogs().catch(() => {});
  }
  const terms = createTerminals(
    async (id) => {
      const loc = tasks.taskLocation(id);
      return { task: loc, segments: [{ envKey: loc.envKey }] };
    },
    (p) => adapters.call("env.inspect", p),
    (m, p) => notify("local", m, p),
    (cwd) => tasks.checkTerminal(undefined, cwd),
  );
  const remote = createRemote(data, runtime, (h, m, p) => {
    if (m === "gateway.event") {
      notify(h, p.method, p.params);
    } else notify(h, m, p);
  });
  let httpPort = 0,
    stopping = false,
    shutdownRequested = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    hostLog(data, "stopping");
    try {
      await remote.close().catch(() => {});
      try { terms.close(); } catch {}
      try { uploads.close?.(); } catch {}
      await tasks.shutdown().catch(() => {});
      await adapters.stopGrouping().catch(() => {});
      await saving;
      for (const c of clients) {
        try { c.terminate(); } catch {}
      }
      try { server.close(); } catch {}
    } finally {
      await rm(infoFile, { force: true }).catch(() => {});
      await rm(keyFile, { force: true }).catch(() => {});
      try { owner.close(); } catch {}
      process.exit(0);
    }
  }
  const media = createMediaStream(token, async (id) => tasks.taskLocation(id).cwd);
  const server = createServer((req, res) => {
    void media.serve(req, res, httpPort).catch(() => res.destroy());
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 48 * 1024 * 1024,
    perMessageDeflate: false,
  });
  server.on("upgrade", (req, socket, head) => {
    if (
      req.url !== "/rpc" ||
      !["127.0.0.1:" + httpPort, "localhost:" + httpPort].includes(
        String(req.headers.host),
      ) ||
      req.headers.origin
    ) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) =>
      wss.emit("connection", ws, req),
    );
  });
  async function route(
    method: string,
    p: any,
    requestId: string,
  ): Promise<any> {
    if (stopping || shutdownRequested) throw Error("ERR_HOST_STOPPING");
    if (method === "system.ping")
      return {
        buildId,
        hostId: tasks.hostId,
        instanceId,
        ts: p.ts,
        serverTs: Date.now(),
        openTerminalsCount: terms.count(),
        activeTasksCount: tasks.activeCount(),
        capabilities: tasks.parallelCapabilities(),
      };
    if (method === "system.shutdown") {
      if ((tasks.activeCount() || terms.count()) && !p.stopRunningTasks)
        throw Error("ERR_TASKS_RUNNING");
      shutdownRequested = true;
      setTimeout(() => void shutdown(), 40);
      return { accepted: true, stoppedCount: tasks.activeCount() };
    }
    if (
      tasks.isReplay &&
      ![
        "host.list",
        "settings.get",
        "settings.update",
        "profile.list",
        "profile.getDetail",
        "provider.list",
        "fs.listDir",
        "fs.search",
        "fs.gitDiff",
        "fs.readFilePreview",
        "fs.readChunk",
        "fs.getProtectedPaths",
        "task.list",
        "task.open",
        "task.groupingStatus",
        "task.markSeen",
        "task.branches",
        "workspace.list",
        "events.list",
        "handoff.get",
      ].includes(method)
    )
      throw Error("ERR_REPLAY_READ_ONLY");
    if (method === "gateway.forward") {
      if (remoteOnly) throw Error("ERR_REMOTE_SCOPE");
      return remote.forward(p.hostId, p.method, p.params);
    }
    if (method.startsWith("host.")) {
      if (remoteOnly) throw Error("ERR_REMOTE_SCOPE");
      if (tasks.isReplay && method === "host.list")
        return { hosts: [{ id: "local", label: "Glint Demo", status: "connected", latencyMs: 0 }] };
      return remote.call(method, p);
    }
    if (method === "settings.get") {
      // RPC frames can run concurrently. Read only after previously accepted
      // updates have finished their atomic file replacement.
      await saving;
      return { settings };
    }
    if (method === "settings.update")
      return saveSettings(p.values ?? p.settings ?? {});
    if (method === "fs.getProtectedPaths" || method === "fs.setProtectedPaths")
      return tasks.call(method, p);
    if (method.startsWith("fs.")) {
      const r: any = await files.call(method, p);
      if (method === "fs.listDir" && p.taskId) {
        const lock: any = await tasks.call("fs.getProtectedPaths", {
          taskId: p.taskId,
        });
        for (const entry of r.entries)
          entry.isProtected = lock.protectedPaths.some(
            (dir: string) =>
              entry.path === dir || entry.path.startsWith(dir + path.sep),
          );
      }
      if (
        method === "fs.readFilePreview" &&
        ["pdf", "image"].includes(r.kind) &&
        p.taskId
      ) {
        const loc = tasks.taskLocation(p.taskId);
        r.rawUrl = media.url(
          httpPort,
          p.taskId,
          loc.cwd,
          r.path,
          r.size,
          r.mtimeMs,
        );
      }
      return r;
    }
    if (method === "attachment.upload") return uploads.call(p);
    if (method.startsWith("terminal.")) {
      if (method === "terminal.open" && p.taskId) tasks.checkTerminal(p.taskId);
      return terms.call(method, p);
    }
    if (method === "provider.listModels" && p.checkTaskSession === true && !p.cachedOnly && p.cwd) {
      const catalog = await adapters.call(method, p);
      const permissionMode = p.permissionMode || settings.permissionMode || "workspace_auto";
      if (!["read_only", "workspace_auto", "full_access"].includes(permissionMode))
        throw Error("ERR_INVALID_PERMISSION");
      const workspace = await tasks.call("fs.getProtectedPaths", { cwd: p.cwd });
      const locked = workspace.protectedPaths.length > 0;
      const taskSession = await adapters.probeCollaboration({
        cwd: workspace.cwd, providerId: p.providerId, modelId: p.modelId || undefined,
        mode: permissionMode === "read_only" ? "review" : "write", protection: locked ? "strict" : "trusted",
        forceRefresh: true, taskSample: { permissionMode, locked },
      });
      return { ...catalog, taskSession: { ...taskSession, locked, scope: "same_volume_fixture" } };
    }
    if (/^(provider|profile|env)\./.test(method))
      return adapters.call(method, p);
    if (method.startsWith("parallel.") || method === "overview.list") return tasks.call(method, p);
    return tasks.call(method, { ...p, requestId: p.requestId || requestId });
  }
  wss.on("connection", (ws, req) => {
    let authed = false;
    const timer = setTimeout(() => {
      if (!authed) ws.terminate();
    }, 5000);
    timer.unref();
    ws.on("error", () => {});
    ws.on("close", () => {
      clearTimeout(timer);
      clients.delete(ws);
    });
    ws.on("message", async (raw) => {
      let id: string | null = null;
      try {
        let m;
        try {
          m = JSON.parse(raw.toString());
        } catch {
          throw Error("ERR_PARSE");
        }
        if (
          !m ||
          m.jsonrpc !== "2.0" ||
          typeof m.id !== "string" ||
          typeof m.method !== "string" ||
          !m.params ||
          typeof m.params !== "object" ||
          Array.isArray(m.params)
        )
          throw Error("ERR_BAD_REQUEST");
        id = m.id;
        let result;
        if (!authed) {
          const supplied = Buffer.from(
              String(
                m.params.token ||
                  /^Bearer ([a-f0-9]{64})$/.exec(
                    req.headers.authorization || "",
                  )?.[1] ||
                  "",
              ),
            ),
            expected = Buffer.from(token);
          if (
            m.method !== "system.hello" ||
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected)
          ) {
            ws.close(1008);
            return;
          }
          if (
            m.params.protocolVersion !== undefined &&
            m.params.protocolVersion !== 1
          ) {
            ws.close(1002);
            return;
          }
          authed = true;
          if (!m.params.gatewayEnvelope)
            direct.set(ws, {
              all: m.params.subscribeAllInbox === true,
              tasks: new Set(),
              terminals: new Set(),
            });
          clients.add(ws);
          clearTimeout(timer);
          result = {
            protocolVersion: 1,
            buildId,
            capabilities: tasks.parallelCapabilities(),
            daemonVersion: manifest?.version ?? "development",
            instanceId,
            hostId: tasks.hostId,
            platform: process.platform,
            arch: process.arch,
            hostInfo: {
              platform: process.platform,
              arch: process.arch,
              hostname: os.hostname(),
              homeDir: os.homedir(),
            },
            inboxSnapshot: (await tasks.call("task.list", {})).tasks.map(
              ({ goal, ...summary }: Record<string, unknown>) => summary,
            ),
          };
        } else {
          result = await route(m.method, m.params, m.id);
          if (m.method === "task.open" || m.method === "task.create")
            direct.get(ws)?.tasks.add(result.task.id);
          if (m.method === "terminal.open")
            direct.get(ws)?.terminals.add(result.terminalId);
          if (m.method === "terminal.close")
            direct.get(ws)?.terminals.delete(m.params.terminalId);
        }
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      } catch (e: any) {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: rpcError(e),
            }),
          );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  httpPort = (server.address() as any).port;
  await writeFile(keyFile + ".tmp", token, { mode: 0o600 });
  await rename(keyFile + ".tmp", keyFile);
  await writeFile(
    infoFile + ".tmp",
    JSON.stringify({
      buildId,
      instanceId,
      hostId: tasks.hostId,
      pid: process.pid,
      tokenFingerprint: createHash("sha256").update(token).digest("hex"),
      port: httpPort,
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  await rename(infoFile + ".tmp", infoFile);
  hostLog(data, "started");
  if (!tasks.isReplay) {
    void tasks.recoverInterruptedBranches().catch(() => {});
    if (!remoteOnly) void remote.restore().catch(() => {});
  }
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}
run().catch((err) => {
  try { hostLog(process.env.GLINT_HOME || path.join(os.homedir(), ".glint"), "failed", err); } catch {}
  console.error("Glint Host:", err.code || "HOST_STARTUP_FAILED");
  process.exitCode = 1;
});
