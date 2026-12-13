// Exercises the actual OpenSSH/scp/forward path on loopback using a temporary account key.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  cp,
  writeFile,
  appendFile,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir, homedir, userInfo } from "node:os";
import path from "node:path";
import net from "node:net";
import assert from "node:assert/strict";
import { createRemote } from "../packages/daemon/src/remote.ts";

const exec = promisify(execFile),
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const local = await mkdtemp(path.join(tmpdir(), "glint-ssh-"));
const rel = path.join(".cache", "glint-ssh-test-" + randomUUID()),
  remote = path.join(homedir(), rel);
const runtime = path.resolve(process.argv[2] || "dist/app/runtime");
const report = {
  date: new Date().toISOString(),
  platform: process.platform,
  mode: "loopback system sshd, public key, multiplexed ssh; no vendor calls",
  checks: [] as string[],
};
const env = { ...process.env };
const tracePath = process.env.GLINT_SSH_FIXTURE_TRACE;
const lifecycle: Array<{ at: number; stage: string }> = [];
const mark = (stage: string) => {
  if (tracePath) lifecycle.push({ at: Date.now(), stage });
};
let daemon: ReturnType<typeof spawn> | undefined,
  gateway: ReturnType<typeof createRemote> | undefined,
  hostId = "",
  port = 0;
const cfg = path.join(local, "ssh_config"),
  control = path.join(local, "mux");
const sha = (b: string | Buffer) =>
  createHash("sha256").update(b).digest("hex");
async function waitFor(predicate: () => Promise<unknown>, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await predicate()) return;
    await sleep(120);
  }
  throw Error("Timed out waiting for test condition");
}
try {
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw Error("This test needs OpenSSH server on Unix.");
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as net.AddressInfo).port;
  await new Promise((r) => server.close(r));
  for (const k of ["client", "host"])
    await exec("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      path.join(local, k),
    ]);
  await writeFile(
    path.join(local, "known_hosts"),
    "[127.0.0.1]:" +
      port +
      " " +
      (await readFile(path.join(local, "host.pub"), "utf8")),
  );
  await writeFile(
    cfg,
    [
      "Host glint-local-test",
      " HostName 127.0.0.1",
      " User " + userInfo().username,
      " Port " + port,
      " IdentityFile " + path.join(local, "client"),
      " IdentitiesOnly yes",
      " StrictHostKeyChecking yes",
      " UserKnownHostsFile " + path.join(local, "known_hosts"),
    ].join("\n") + "\n",
  );
  const serverConfig = path.join(local, "sshd_config");
  await writeFile(
    serverConfig,
    [
      "ListenAddress 127.0.0.1",
      "Port " + port,
      "PidFile " + local + "/sshd.pid",
      "HostKey " + local + "/host",
      "AuthorizedKeysFile " + local + "/client.pub",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "UsePAM no",
      "Subsystem sftp internal-sftp",
    ].join("\n") + "\n",
  );
  daemon = spawn("/usr/sbin/sshd", ["-D", "-f", serverConfig], {
    stdio: "ignore",
  });
  await waitFor(() =>
    exec("ssh", [
      "-F",
      cfg,
      "-o",
      "BatchMode=yes",
      "glint-local-test",
      "true",
    ]).then(
      () => true,
      () => false,
    ),
  );
  await exec("ssh", ["-F", cfg, "-MNf", "-S", control, "glint-local-test"]);
  process.env.GLINT_SSH_CONFIG = cfg;
  process.env.GLINT_SSH_CONTROL_PATH = control;
  const state = path.join(local, "state");
  await mkdir(state);
  await mkdir(path.join(remote, "runtime"), { recursive: true, mode: 0o700 });
  const launches = path.join(remote, "native-starts");
  const readLaunches = async () => (await readFile(launches, "utf8")).trim().split("\n");
  await writeFile(path.join(remote, "runtime", "node"), [
    "#!/bin/sh",
    'if [ "${2:-}" = --remote ]; then printf "%s\\n" "${GLINT_RUNTIME_DIR##*/}" >> "$GLINT_HOME/native-starts"; fi',
    "exec '" + process.execPath.replaceAll("'", "'\\''") + "' \"$@\"",
    "",
  ].join("\n"), { mode: 0o700 });
  const events: string[] = [];
  const make = (rt: string) => {
    const tag = rt === runtime ? "installed" : "upgrade-fixture";
    mark("created " + tag + " gateway");
    return createRemote(state, rt, (_h, m, p) => {
      if (m === "host.connectionState") {
        events.push(p.state);
        mark(tag + " " + p.state);
      }
    });
  };
  gateway = make(runtime);
  const draftProbe = await gateway.call("host.testSsh", { sshTarget:"glint-local-test", remoteRoot:rel }) as any;
  assert(draftProbe.reachable && draftProbe.hasNode20Plus && draftProbe.remoteOs);
  assert.equal(((await gateway.call("host.list", {})) as any).hosts.length, 1);
  report.checks.push("unsaved SSH alias preflight returned OS and Node capabilities without registering a host");
  const saved = (await gateway.call("host.save", {
    sshTarget: "glint-local-test",
    remoteRoot: rel,
  })) as any;
  hostId = saved.host.id;
  const savedAgain = (await gateway.call("host.save", {
    sshTarget: "glint-local-test",
    remoteRoot: rel,
  })) as any;
  assert.equal(savedAgain.host.id, hostId);
  const params = { hostId },
    pre = (await gateway.call("host.testSsh", params)) as any;
  assert(pre.reachable && !pre.daemonInstalled, JSON.stringify(pre));
  await assert.rejects(
    () => gateway!.call("host.connect", params),
    /BOOTSTRAP_REQUIRED/,
  );
  assert.equal(await stat(path.join(remote, "server")).catch(() => null), null);
  report.checks.push(
    "SSH alias and host key verified, preflight and declined installation left server absent",
  );
  await gateway.call("host.bootstrapAndConnect", {
    ...params,
    confirmBootstrap: true,
  });
  const before = await gateway.forward(hostId, "system.ping", {});
  const listings = (await gateway.call("host.list", {}) as any).hosts;
  assert.ok(Number.isFinite(listings.find((h:any)=>h.id === hostId)?.latencyMs));
  report.checks.push("connected host exposes a measured transport round-trip");
  assert(before.instanceId && before.buildId);
  report.checks.push(
    "consented scp installation, checksums, loopback JSON-RPC through a shared OpenSSH master",
  );
  const sample = Buffer.from(("item,value\nssh," + randomUUID() + "\n").repeat(8000));
  const { uploadId, reference } = await gateway.forward(hostId, "attachment.upload", {
    action: "begin", name: "远程样本.csv", size: sample.length,
  });
  const chunk = 256 * 1024;
  const firstPart = { action: "chunk", uploadId, offset: 0, base64: sample.subarray(0, chunk).toString("base64") };
  await gateway.forward(hostId, "attachment.upload", firstPart);
  const childPids = (
    await exec("ps", ["-axo", "pid=,ppid=,command="])
  ).stdout.split("\n");
  const line = childPids.find((line) => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    return (
      m &&
      Number(m[2]) === process.pid &&
      m[3].includes("glint-local-test") &&
      m[3].includes("ExitOnForwardFailure=yes")
    );
  });
  assert(line, "owned fixture tunnel not found");
  process.kill(Number(line.trim().split(/\s+/)[0]), "SIGTERM");
  await waitFor(
    async () =>
      events.includes("reconnecting") && events.at(-1) === "connected",
  );
  assert.equal(
    (await gateway.forward(hostId, "system.ping", {})).instanceId,
    before.instanceId,
  );
  report.checks.push(
    "killed only test tunnel, automatic reconnection preserved the same remote process",
  );
  await gateway.forward(hostId, "attachment.upload", firstPart);
  await gateway.forward(hostId, "attachment.upload", {
    action: "chunk", uploadId, offset: chunk, base64: sample.subarray(chunk).toString("base64"),
  });
  assert.equal((await gateway.forward(hostId, "attachment.upload", { action: "finish", uploadId })).reference, reference);
  assert.equal(sha(await readFile(path.join(remote, "uploads", uploadId, "content"))), sha(sample));
  assert.deepEqual((await gateway.forward(hostId, "attachment.upload", { action: "retain", references: [reference] })).missing, []);
  report.checks.push("resumed two-part upload on the same Host after tunnel interruption, including a duplicate chunk and byte verification");
  await gateway.call("host.disconnect", params);
  await gateway.call("host.connect", params);
  assert.equal(
    (await gateway.forward(hostId, "system.ping", {})).instanceId,
    before.instanceId,
  );
  await gateway.close();
  assert.deepEqual(await readLaunches(), [before.buildId]);
  report.checks.push("reconnect and tunnel restoration used the live Host without launching a candidate");
  mark("closed installed gateway");
  const next = path.join(local, "runtime");
  await cp(runtime, next, { recursive: true });
  await appendFile(
    path.join(next, "daemon.cjs"),
    "\n// isolated version upgrade fixture\n",
  );
  const manifest = JSON.parse(
    await readFile(path.join(next, "manifest.json"), "utf8"),
  );
  manifest.files["daemon.cjs"] = sha(
    await readFile(path.join(next, "daemon.cjs")),
  );
  manifest.buildId = sha(JSON.stringify(manifest.files)).slice(0, 24);
  await writeFile(path.join(next, "manifest.json"), JSON.stringify(manifest));
  gateway = make(next);
  assert(((await gateway.call("host.testSsh", params)) as any).updateRequired);
  await assert.rejects(
    () => gateway!.call("host.connect", params),
    /UPDATE_REQUIRED/,
  );
  await gateway.call("host.bootstrapAndConnect", {
    ...params,
    confirmBootstrap: true,
  });
  const after = await gateway.forward(hostId, "system.ping", {});
  assert.equal(after.hostId, before.hostId);
  assert.equal(after.buildId, manifest.buildId);
  assert.notEqual(after.instanceId, before.instanceId);
  assert.deepEqual(await readLaunches(), [before.buildId, after.buildId]);
  report.checks.push(
    "version mismatch requires consent; idle update kept stable host identity and started the verified new build",
  );
  await gateway.call("host.disconnect", { ...params, stopRemoteDaemon: true });
  assert.equal(
    await stat(path.join(remote, "state/daemon.lock")).catch(() => null),
    null,
  );
  report.checks.push(
    "explicit shutdown stopped the test Host; disconnect preserved the shared SSH master",
  );
  await gateway.close();
  gateway = make(runtime);
  await assert.rejects(() => gateway!.call("host.connect", params), /UPDATE_REQUIRED/);
  assert.deepEqual(await readLaunches(), [before.buildId, after.buildId]);
  await gateway.call("host.bootstrapAndConnect", { ...params, confirmBootstrap: true });
  const restarted = await gateway.forward(hostId, "system.ping", {});
  assert.equal(restarted.hostId, before.hostId);
  assert.equal(restarted.buildId, before.buildId);
  assert.deepEqual(await readLaunches(), [before.buildId, after.buildId, restarted.buildId]);
  await gateway.call("host.disconnect", { ...params, stopRemoteDaemon: true });
  report.checks.push("a stopped Host upgraded with consent and launched only the selected replacement build");
  await exec("ssh", [
    "-F",
    cfg,
    "-S",
    control,
    "-O",
    "check",
    "glint-local-test",
  ]);
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (tracePath) {
    try {
      const log = await readFile(path.join(remote, "logs/daemon.log"), "utf8").catch(() => "");
      const processes = log.trim().split("\n").filter(Boolean).map((line) => {
        const { at, action, pid } = JSON.parse(line);
        return { at, action, pid };
      });
      const lock = await readFile(path.join(remote, "state/daemon.lock"), "utf8")
        .then(JSON.parse)
        .catch(() => null);
      const lockAtEnd = lock ? { pid: lock.pid, instanceId: lock.instanceId, buildId: lock.buildId } : null;
      await writeFile(tracePath, JSON.stringify({ lifecycle, processes, lockAtEnd }, null, 2) + "\n");
    } catch {
      console.error("Fixture lifecycle diagnostics could not be saved.");
    }
  }
  if (gateway && hostId)
    await gateway
      .call("host.disconnect", { hostId, stopRemoteDaemon: true })
      .catch(() => {});
  await gateway?.close().catch(() => {});
  const lock = await readFile(path.join(remote, "state/daemon.lock"), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  if (lock?.pid) {
    const command = await exec("ps", ["-p", String(lock.pid), "-o", "command="])
      .then((r) => r.stdout)
      .catch(() => null);
    if (command?.includes(remote + "/server/"))
      process.kill(lock.pid, "SIGTERM");
  }
  await exec("ssh", [
    "-F",
    cfg,
    "-S",
    control,
    "-O",
    "exit",
    "glint-local-test",
  ]).catch(() => {});
  daemon?.kill();
  for (const key of ["GLINT_SSH_CONFIG", "GLINT_SSH_CONTROL_PATH"]) {
    if (env[key]) process.env[key] = env[key];
    else delete process.env[key];
  }
  await rm(remote, { recursive: true, force: true });
  await rm(local, { recursive: true, force: true });
}
