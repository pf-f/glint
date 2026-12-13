import { lstat, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";

// Close the desktop first, then use the isolated Host's control channel.
// Renderer RPC intentionally blocks shutdown, and a live desktop reconnects.
export async function stopFixtureHost(home) {
  const state = join(home, "state");
  const lock = join(state, "daemon.lock");
  const exists = () => lstat(lock).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (!(await exists())) return;
  const root = await realpath(tmpdir());
  const path = await realpath(home);
  if (dirname(dirname(path)) !== root ||
      !/^glint-(?:continuity|renderer)-[A-Za-z0-9]+$/.test(basename(dirname(path))) ||
      !["home", "state"].includes(basename(path)) || await realpath(state) !== join(path, "state"))
    throw Error("Expected an isolated desktop test Host");
  try {
    const { port } = JSON.parse(await readFile(lock, "utf8"));
    const token = (await readFile(join(state, "auth-token"), "utf8")).trim();
    const connection = new HostConnection(port, port, () => {}, () => {});
    try {
      await connection.hello(token);
      await connection.call("system.shutdown", { stopRunningTasks: true }, 5000);
    } finally {
      connection.close();
    }
  } catch (error) {
    // The desktop may have stopped its own idle Host while quitting.
    if (await exists()) throw error;
  }
  for (let attempt = 0; attempt < 150; attempt++) {
    if (!(await exists())) return;
    await sleep(100);
  }
  throw Error("The test Host did not finish shutting down. Retained its temporary home.");
}
