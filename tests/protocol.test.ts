import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import WebSocket from "ws";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";

test(
  "real daemon handshake, subscriptions, HTTP signed media and cursor contract",
  { timeout: 45000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "glint-protocol-")),
      cwd = join(root, "work"),
      state = join(root, "state");
    await mkdir(cwd);
    const media = join(cwd, "media");
    await mkdir(media);
    await writeFile(join(media, "test.png"), "test-media-content");
    const svc = createTaskService({
      dataDir: state,
      adapter: {
        async open() {
          return {
            async close() {},
            async interrupt() {},
            async send() {
              return { status: "completed", text: "done" };
            },
          };
        },
      },
    });
    const task = (
      await svc.call("task.create", {
        cwd,
        providerId: "codex",
        initialPrompt: "test",
      })
    ).task;
    await svc.waitForIdle();
    await svc.shutdown();
    const config = join(root, "config", "device-settings.json");
    await mkdir(join(root, "config"), {recursive:true});
    await writeFile(config, JSON.stringify({nativeGrouping:"off", theme:"dark"}));
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "packages/daemon/src/main.ts"],
      { env: { ...process.env, GLINT_HOME: root }, stdio: "ignore" },
    );
    const exited = once(child, "exit");
    t.after(async () => {
      child.kill();
      await exited;
      await rm(root, { recursive: true, force: true });
    });
    let lock: any;
    for (const deadline = Date.now() + 20000; Date.now() < deadline; ) {
      if (child.exitCode !== null || child.signalCode)
        throw Error("Isolated test daemon exited before ready");
      try {
        lock = JSON.parse(await readFile(join(state, "daemon.lock"), "utf8"));
        break;
      } catch {
        await delay(30);
      }
    }
    assert.ok(lock?.port);
    const token = await readFile(join(state, "auth-token"), "utf8");
    assert.equal(
      lock.tokenFingerprint,
      createHash("sha256").update(token).digest("hex"),
    );
    if (process.platform === "win32") {
      // Check the user profile ACL instead of the synthesized POSIX mode.
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$ErrorActionPreference='Stop'
        $acl = [IO.File]::GetAccessControl('auth-token')
        foreach ($ace in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
          if ($ace.AccessControlType -eq 'Allow' -and ($ace.FileSystemRights -band 1) -and
              $ace.IdentityReference.Value -in 'S-1-1-0','S-1-5-11','S-1-5-32-545') { exit 1 }
        }`], {cwd:state, windowsHide:true});
    } else assert.equal((await stat(join(state, "auth-token"))).mode & 0o777, 0o600);
    const endpoint = "ws://127.0.0.1:" + lock.port + "/rpc";
    const denied = new WebSocket(endpoint);
    await once(denied, "open");
    denied.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "x",
        method: "system.ping",
        params: {},
      }),
    );
    assert.equal((await once(denied, "close"))[0], 1008);
    const ws = new WebSocket(endpoint, {
      headers: {
        Host: "localhost:" + lock.port,
        Authorization: "Bearer " + token,
      },
    });
    await once(ws, "open");
    t.after(() => ws.terminate());
    const notices: any[] = [];
    const pending = new Map<string, (r: any) => void>();
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.id) pending.get(m.id)?.(m);
      else notices.push(m);
    });
    const call = (method: string, params: any = {}) =>
      new Promise<any>((ok) => {
        const id = randomUUID();
        pending.set(id, (m) => {
          pending.delete(id);
          ok(m);
        });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    const hello = (await call("system.hello", { subscribeAllInbox: true }))
      .result;
    assert.equal(hello.hostInfo.arch, process.arch);
    assert.equal(hello.inboxSnapshot[0].id, task.id);
    assert.equal((await call("system.ping", { ts: 5 })).result.ts, 5);
    assert.deepEqual((await call("settings.get")).result.settings, {nativeGrouping:"project", theme:"dark"});
    assert.equal(JSON.parse(await readFile(config, "utf8")).nativeGrouping, "project");
    assert.equal((await call("settings.update", {values:{nativeGrouping:"glint"}})).result.settings.nativeGrouping, "glint");
    assert.equal((await call("settings.update", {values:{nativeGrouping:"off"}})).result.settings.nativeGrouping, "project");
    // The UI can dismiss Settings and read it back before either write has
    // completed. Queue all three frames in order, without waiting for replies.
    const [, , readback] = await Promise.all([
      call("settings.update", {values:{language:"en"}}),
      call("settings.update", {values:{theme:"light"}}),
      call("settings.get"),
    ]);
    const expected = { nativeGrouping:"project", language:"en", theme:"light" };
    assert.deepEqual(readback.result.settings, expected);
    assert.deepEqual(JSON.parse(await readFile(config, "utf8")), expected);
    const ref = {taskId:task.id};
    assert.deepEqual((await call("task.open", ref)).result.groupingStatus, {failed:false});
    assert.deepEqual((await call("task.groupingStatus", ref)).result, {failed:false});
    assert.deepEqual((await call("task.retryGrouping", ref)).result, {failed:false});
    assert.equal((await call("unknown.method")).error.code, -32601);
    await call("task.update", { taskId: task.id, title: "renamed" });
    assert.ok(
      notices.some(
        (m) =>
          m.method === "events.push" &&
          m.params.type === "task.updated" &&
          m.params.v === 1,
      ),
    );
    const view = (await call("task.open", { taskId: task.id })).result;
    const seen = (
      await call("task.markSeen", {
        taskId: task.id,
        upToSeq: view.task.lastEventSeq,
      })
    ).result;
    assert.equal(seen.attentionState, "idle");
    const preview = (
      await call("fs.readFilePreview", { taskId: task.id, path: "media/test.png" })
    ).result;
    const response = await fetch(preview.rawUrl, {
      headers: { Range: "bytes=5-9" },
    });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), "media");
    const bad = new URL(preview.rawUrl);
    bad.searchParams.set("path", "other.png");
    assert.equal((await fetch(bad)).status, 403);
    assert.equal(
      (
        await fetch(preview.rawUrl, {
          headers: { Origin: "https://example.invalid" },
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(preview.rawUrl, { headers: { Range: "bytes=9999-" } }))
        .status,
      416,
    );
    await rm(join(media, "test.png"));
    await writeFile(join(root, "test.png"), "private");
    if (process.platform === "win32") {
      await rm(media, {recursive:true});
      await symlink(root, media, "junction");
    } else await symlink(join(root, "test.png"), join(media, "test.png"));
    assert.ok((await fetch(preview.rawUrl)).status >= 400);
    assert.equal(
      (await call("system.shutdown", { stopRunningTasks: false })).result
        .stoppedCount,
      0,
    );
  },
);
