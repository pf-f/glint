// Run with node tests/remote-recovery-loopback.mjs after building the app.
// All host state, keys and the synthetic remote home are in one private directory.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "@playwright/test";
import WebSocket from "ws";
import { prepareTunnelRecovery } from "../scripts/remote-recovery.mjs";

const exec = promisify(execFile);
const scratch = await mkdtemp(path.join(os.tmpdir(), "glint-recovery-test-"));
const state = path.join(scratch, "state");
const runtime = path.resolve(
  "release/mac-arm64/Glint.app/Contents/Resources/runtime",
);
const executablePath = path.resolve(runtime, "../../MacOS/Glint");
const target = "glint-loopback-recovery";
const serviceRoot = "tmp/glint-qa/glint-" + randomUUID() + "/service";
const home = path.join(scratch, "remote");
const service = path.join(home, serviceRoot);
const control = path.join(scratch, "mux");
const config = path.join(scratch, "ssh-config");
const serverConfig = path.join(scratch, "sshd-config");
const clientArgs = ["-F", config, "-S", control];
let server,
  app,
  hostId,
  rpc,
  master = false;
async function shutdownLocal() {
  const lock = await readFile(path.join(state, "state/daemon.lock"), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  if (!lock) return;
  const token = (
    await readFile(path.join(state, "state/auth-token"), "utf8")
  ).trim();
  const socket = new WebSocket("ws://127.0.0.1:" + lock.port + "/rpc");
  try {
    await new Promise((ok, no) => {
      const timer = setTimeout(
        () => no(Error("local daemon shutdown timed out")),
        5000,
      );
      socket.on("error", (e) => {
        clearTimeout(timer);
        no(e);
      });
      const send = (id, method, params) =>
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      socket.on("open", () => send(1, "system.hello", { token }));
      socket.on("message", (msg) => {
        const m = JSON.parse(msg);
        if (m.error) {
          clearTimeout(timer);
          no(Error(m.error.message));
        } else if (m.id === 1) {
          assert.equal(m.result.instanceId, lock.instanceId);
          send(2, "system.shutdown", { stopRunningTasks: false });
        } else if (m.id === 2) {
          clearTimeout(timer);
          ok();
        }
      });
    });
  } finally {
    socket.terminate();
  }
}
try {
  const probe = net.createServer();
  await new Promise((ok) => probe.listen(0, "127.0.0.1", ok));
  const port = probe.address().port;
  await new Promise((ok) => probe.close(ok));
  for (const name of ["client", "host"]) {
    await exec("/usr/bin/ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      path.join(scratch, name),
    ]);
  }
  await writeFile(
    path.join(scratch, "known_hosts"),
    "[127.0.0.1]:" +
      port +
      " " +
      (await readFile(path.join(scratch, "host.pub"), "utf8")),
  );
  await writeFile(
    config,
    [
      "Host " + target,
      " HostName 127.0.0.1",
      " User " + os.userInfo().username,
      " Port " + port,
      " IdentityFile " + path.join(scratch, "client"),
      " IdentitiesOnly yes",
      " StrictHostKeyChecking yes",
      " UserKnownHostsFile " + path.join(scratch, "known_hosts"),
    ].join("\n") + "\n",
  );
  const force = path.join(scratch, "private-shell");
  await writeFile(
    force,
    '#!/bin/sh\nexport HOME="' +
      home +
      '"\ncd "$HOME" || exit 1\nexec /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n',
    { mode: 0o700 },
  );
  await writeFile(
    serverConfig,
    [
      "ListenAddress 127.0.0.1",
      "Port " + port,
      "PidFile " + path.join(scratch, "sshd.pid"),
      "HostKey " + path.join(scratch, "host"),
      "AuthorizedKeysFile " + path.join(scratch, "client.pub"),
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "ForceCommand " + force,
    ].join("\n") + "\n",
  );
  const { buildId } = JSON.parse(
    await readFile(path.join(runtime, "manifest.json"), "utf8"),
  );
  await mkdir(path.join(service, "server"), { recursive: true });
  await mkdir(path.join(service, "runtime"));
  await symlink(process.execPath, path.join(service, "runtime/node"));
  await symlink(runtime, path.join(service, "server", buildId));
  await writeFile(path.join(service, "server/current"), buildId + "\n");
  server = spawn("/usr/sbin/sshd", ["-D", "-f", serverConfig], {
    stdio: "ignore",
  });
  for (let i = 0; ; i++) {
    if (
      await exec("/usr/bin/ssh", ["-F", config, target, "true"]).then(
        () => true,
        () => false,
      )
    )
      break;
    if (i >= 60) throw Error("isolated loopback sshd did not start");
    await delay(100);
  }
  await exec("/usr/bin/ssh", [...clientArgs, "-MNf", target]);
  master = true;
  const masterStatus = async () =>
    (
      await exec("/usr/bin/ssh", [...clientArgs, "-O", "check", target])
    ).stderr.trim();
  const originalMaster = await masterStatus();
  const recovery = await prepareTunnelRecovery({
    scratch,
    state,
    target,
    serviceRoot,
  });
  const env = {
    ...process.env,
    ...recovery.env,
    GLINT_HOME: state,
    GLINT_SSH_CONFIG: config,
    GLINT_SSH_CONTROL_PATH: control,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({ executablePath, env, timeout: 45000 });
  const page = await app.firstWindow();
  await page.waitForFunction(() => typeof window.glint?.rpc === "function");
  rpc = (host, method, params = {}) =>
    page.evaluate(
      ([h, m, p]) => window.glint.rpc(h, m, p),
      [host, method, params],
    );
  hostId = (
    await rpc("local", "host.save", {
      sshTarget: target,
      remoteRoot: serviceRoot,
    })
  ).host.id;
  const connected = await rpc("local", "host.connect", { hostId });
  assert.equal(connected.status, "connected");
  for (let i = 0; i < 2; i++) {
    const receipt = await recovery.verify({ hostId, rpc });
    assert.equal(receipt.passed, true);
    console.log(JSON.stringify(receipt));
  }
  assert.equal(await masterStatus(), originalMaster);
  assert.equal(
    (await exec("/usr/bin/ssh", [...clientArgs, target, "printf preserved"]))
      .stdout,
    "preserved",
  );
  console.log(
    "PASS · the original OpenSSH master still serves another independent channel",
  );
} finally {
  try {
    if (hostId)
      await rpc("local", "host.disconnect", { hostId, stopRemoteDaemon: true });
  } finally {
    await app?.close().catch(() => {});
    await shutdownLocal().catch(() => {});
    if (master)
      await exec("/usr/bin/ssh", [...clientArgs, "-O", "exit", target]).catch(
        () => {},
      );
    server?.kill();
    // On exceptional teardown retain the isolated lock and logs until its Host stops.
    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      (await readFile(path.join(service, "state/daemon.lock")).then(
        () => true,
        () => false,
      ))
    )
      await delay(80);
    if (
      await readFile(path.join(service, "state/daemon.lock")).then(
        () => true,
        () => false,
      )
    )
      console.error("Private Host state retained in " + scratch);
    else
      await rm(scratch, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
  }
}
