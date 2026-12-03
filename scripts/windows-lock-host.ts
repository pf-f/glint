import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
// This client talks only to the private Host it spawned from Installed.
export async function startHost(
  state: string,
  result: Record<string, unknown>,
) {
  const runtime = join(dirname(process.execPath), "resources", "runtime");
  const manifest = JSON.parse(
    await readFile(join(runtime, "manifest.json"), "utf8"),
  );
  for (const file of ["windows-psec.cs", "daemon.cjs"]) {
    const actual = createHash("sha256")
      .update(await readFile(join(runtime, file)))
      .digest("hex");
    assert.equal(actual, manifest.files[file]);
  }
  result.runtimeBuildId = manifest.buildId;
  result.installedExecutable = process.execPath;
  const child = spawn(process.execPath, [join(runtime, "daemon.cjs")], {
    cwd: state,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      GLINT_HOME: state,
      GLINT_RUNTIME_DIR: runtime,
      GLINT_PROFILES_DIR: join(runtime, "profiles"),
    },
  });
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  const pending = new Map<string, (r: any) => void>();
  let ws: WebSocket | undefined;
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((ok, no) => {
      if (ws?.readyState !== WebSocket.OPEN)
        return no(Error("Private Host disconnected"));
      const key = randomUUID();
      const deadline = setTimeout(() => {
        pending.delete(key);
        no(Error("Timeout during " + method));
      }, 45000);
      pending.set(key, (r) => {
        clearTimeout(deadline);
        r.error
          ? no(
              Object.assign(Error(r.error.message), {
                code:
                  r.error.data?.errorCode ?? r.error.data?.code ?? r.error.code,
              }),
            )
          : ok(r.result);
      });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: key, method, params }));
    });
  async function close() {
    if (ws?.readyState === WebSocket.OPEN)
      await call("system.shutdown", { stopRunningTasks: true }).catch(() => {});
    ws?.close();
    if (child.exitCode === null && child.signalCode === null)
      await Promise.race([exited, sleep(3000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  try {
    let lock: any;
    for (let i = 0; i < 200; i++) {
      assert.ok(
        child.exitCode === null && child.signalCode === null,
        "private Host exited during launch",
      );
      try {
        lock = JSON.parse(
          await readFile(join(state, "state", "daemon.lock"), "utf8"),
        );
        break;
      } catch {}
      await sleep(100);
    }
    assert.ok(lock);
    assert.equal(lock.pid, child.pid);
    ws = new WebSocket("ws://127.0.0.1:" + lock.port + "/rpc");
    await new Promise<void>((ok, no) => {
      ws!.onopen = () => ok();
      ws!.onerror = () => no(Error("Host connection failed"));
    });
    ws.onmessage = (e) => {
      const r = JSON.parse(e.data);
      const cb = pending.get(r.id);
      if (cb) {
        pending.delete(r.id);
        cb(r);
      }
    };
    ws.onclose = () => {
      for (const cb of pending.values())
        cb({ error: { message: "Private Host disconnected" } });
      pending.clear();
    };
    const token = (
      await readFile(join(state, "state", "auth-token"), "utf8")
    ).trim();
    const hello = await call("system.hello", { token });
    assert.equal(hello.instanceId, lock.instanceId);
    result.hostId = hello.hostId;
    return { call, close };
  } catch (error) {
    await close();
    throw error;
  }
}
