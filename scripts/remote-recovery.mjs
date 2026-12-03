// Fault injection for the acceptance runner's private local Host. The normal
// OpenSSH binary still owns authentication, forwarding and the remote command.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const modulePath = fileURLToPath(import.meta.url);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const same = (a, b) =>
  a.id === b.id && a.sshTarget === b.sshTarget && a.remoteRoot === b.remoteRoot;
const forwardPattern =
  /^127\.0\.0\.1:([1-9]\d{0,4}):127\.0\.0\.1:([1-9]\d{0,4})$/;

function saveRecord(file, value) {
  const temp = file + "." + randomUUID() + ".tmp";
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

function privateHost(config) {
  const lock = read(path.join(config.state, "state", "daemon.lock"));
  const hosts = read(path.join(config.state, "hosts.json")).filter(
    (h) => h.sshTarget === config.target && h.remoteRoot === config.serviceRoot,
  );
  assert.equal(hosts.length, 1, "expected one saved test host");
  assert.ok(Number.isSafeInteger(lock.pid) && lock.pid > 1 && lock.instanceId);
  return { lock, host: hosts[0] };
}

function records(directory) {
  return readdirSync(directory)
    .filter((f) => f.endsWith(".active"))
    .flatMap((f) => {
      try {
        return [read(path.join(directory, f))];
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    });
}

async function waitFor(check, timeoutMs, reason) {
  const end = Date.now() + timeoutMs;
  do {
    const answer = await check();
    if (answer) return answer;
    await delay(65);
  } while (Date.now() < end);
  throw Error("ERR_TUNNEL_RECOVERY_" + reason);
}

function sshChild(directory, args) {
  const config = read(path.join(directory, "config.json"));
  const suffix = args.slice(-7);
  const m = forwardPattern.exec(suffix[4]);
  // The shell already delegates scp subcommands, multiplex control calls, and
  // ordinary ssh directly. Check the complete forward shape and actual parent.
  let scope;
  if (
    m &&
    +m[1] <= 65535 &&
    +m[2] <= 65535 &&
    suffix[0] === "-T" &&
    suffix[1] === "-o" &&
    suffix[2] === "ExitOnForwardFailure=yes" &&
    suffix[3] === "-L" &&
    suffix[5] === config.target &&
    suffix[6] === "cat >/dev/null" &&
    process.env.GLINT_HOME === config.state
  ) {
    const found = privateHost(config);
    if (process.ppid === found.lock.pid) scope = found;
  }
  // A test-only tunnel may use the user's existing multiplexed login as a
  // client. It must never become a master that accepts other clients.
  const child = spawn(
    "/usr/bin/ssh",
    scope
      ? ["-o", "ControlMaster=no", "-o", "ControlPersist=no", ...args]
      : args,
    { stdio: "inherit" },
  );
  const stop = () => child.kill("SIGTERM");
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  let timer,
    active,
    finished,
    fault = false;
  if (scope) {
    const id = randomUUID();
    const record = {
      id,
      owner: scope.lock.pid,
      localInstance: scope.lock.instanceId,
      hostId: scope.host.id,
      forward: suffix[4],
      remotePort: +m[2],
    };
    active = path.join(directory, id + ".active");
    finished = path.join(directory, id + ".exited");
    const trigger = path.join(directory, id + ".request");
    saveRecord(active, record);
    timer = setInterval(() => {
      if (!existsSync(trigger) || fault) return;
      const request = read(trigger);
      const fresh = privateHost(config);
      if (
        request.id !== id ||
        request.forward !== record.forward ||
        !fresh.host.verifiedHostId ||
        request.remoteIdentity !== fresh.host.verifiedHostId ||
        !same(fresh.host, scope.host) ||
        fresh.lock.instanceId !== record.localInstance ||
        fresh.lock.pid !== record.owner ||
        process.ppid !== record.owner
      )
        return;
      // Use the ChildProcess handle (never a caller-supplied or searched PID).
      fault = child.kill("SIGTERM");
    }, 40);
  }
  child.on("error", () => {
    process.exitCode = 127;
  });
  child.once("close", (code, signal) => {
    clearInterval(timer);
    if (fault) saveRecord(finished, { code, signal });
    if (active) rmSync(active, { force: true });
    process.exitCode = process.exitCode || code || (signal ? 1 : 0);
  });
}

async function verifyCodexHandoff({ hostId, rpc, taskId, modelId }, verify) {
  const call = (method, params) => rpc(hostId, method, params);
  const marker = "receipt-" + randomUUID();
  const { handoffDraft: draft } = await call("handoff.preparePreview", {
    taskId,
    toProviderId: "codex",
    toModelId: modelId,
    permissionMode: "read_only",
    userExtraNote:
      "The file copy is already complete and independently verified. Your new task is only to reply with this exact marker. No tool or file operation is needed: " +
      marker,
  });
  assert.ok(draft.compiledPrompt.includes(marker));
  const confirmation = {
    handoffId: draft.id,
    digest: draft.digest,
    requestId: randomUUID(),
  };
  const first = await call("handoff.confirm", confirmation);
  const fault = await verify({ hostId, rpc });
  const replay = await call("handoff.confirm", confirmation);
  assert.equal(replay.newSegment.id, first.newSegment.id);
  assert.equal(replay.handoff.receipt.id, first.handoff.receipt.id);
  let cursor = 0;
  const events = [];
  const detail = await waitFor(
    async () => {
      const d = await call("task.open", {
        taskId,
        afterSeq: cursor,
        limit: 500,
      });
      events.push(...d.events);
      cursor = d.nextSeq ?? d.events.at(-1)?.seq ?? cursor;
      const segment = d.segments.find((s) => s.id === first.newSegment.id);
      assert.ok(segment);
      // The second turn requests a text acknowledgement. No tool permission is needed.
      for (const a of d.pendingApprovals.filter(
        (a) => a.segmentId === segment.id,
      ))
        await call("approval.resolve", { approvalId: a.id, decision: "deny" });
      if (
        ["failed", "interrupted", "status_uncertain"].includes(segment.status)
      )
        throw Error("VERIFY_RECOVERY_HANDOFF_FAILED");
      return !d.hasMore && segment.status === "completed" ? d : null;
    },
    120000,
    "CONFIRMED_HANDOFF_TIMEOUT",
  );
  const { handoff } = await call("handoff.get", { handoffId: draft.id });
  assert.equal(handoff.state, "delivered");
  assert.equal(handoff.toSegmentId, first.newSegment.id);
  assert.equal(handoff.digest, draft.digest);
  assert.equal(handoff.compiledPrompt, draft.compiledPrompt);
  assert.equal(handoff.receipt.id, first.handoff.receipt.id);
  assert.ok(handoff.receipt.vendorTurnId);
  const committed = events.filter(
    (e) => e.type === "handoff.committed" && e.payload.handoffId === draft.id,
  );
  assert.equal(committed.length, 1);
  const turn = events.filter(
    (e) => e.payload?.dispatchId === handoff.receipt.id,
  );
  assert.equal(turn.filter((e) => e.type === "delivery.dispatching").length, 1);
  assert.equal(turn.filter((e) => e.type === "delivery.received").length, 1);
  assert.ok(
    turn.some(
      (e) => e.type === "agent.message" && e.payload.text.includes(marker),
    ),
  );
  assert.equal(
    detail.segments.filter((s) => s.id === handoff.toSegmentId).length,
    1,
  );
  return {
    passed: true,
    fault,
    taskId,
    segmentId: handoff.toSegmentId,
    handoffId: draft.id,
    digest: draft.digest,
    dispatchId: handoff.receipt.id,
    deliveryCount: 1,
    receiptCount: 1,
    commitCount: 1,
    duplicateConfirmationSameReceipt: true,
    finalReplyMarkerSha256: createHash("sha256").update(marker).digest("hex"),
  };
}

export async function prepareTunnelRecovery({
  scratch,
  state,
  target,
  serviceRoot,
}) {
  const scratchInfo = await lstat(scratch);
  assert.ok(
    scratchInfo.isDirectory() &&
      scratchInfo.uid === process.getuid() &&
      (scratchInfo.mode & 0o077) === 0,
    "expected a private mkdtemp scratch",
  );
  assert.equal(path.dirname(path.resolve(state)), path.resolve(scratch));
  assert.match(
    serviceRoot,
    /^tmp\/glint-qa\/glint-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/service$/,
  );
  const directory = path.join(await realpath(scratch), "recovery-ssh");
  await mkdir(directory, { mode: 0o700 });
  const config = { state, target, serviceRoot };
  await writeFile(path.join(directory, "config.json"), JSON.stringify(config), {
    mode: 0o600,
    flag: "wx",
  });
  const wrapper = [
    "#!/bin/sh",
    'case "$*" in',
    "  *' ExitOnForwardFailure=yes -L '*' cat >/dev/null') exec " +
      [process.execPath, modulePath, "--ssh", directory].map(quote).join(" ") +
      ' "$@" ;;',
    '  *) exec /usr/bin/ssh "$@" ;;',
    "esac",
    "",
  ].join("\n");
  await writeFile(path.join(directory, "ssh"), wrapper, {
    mode: 0o700,
    flag: "wx",
  });
  return {
    env: { PATH: directory + path.delimiter + process.env.PATH },
    verifyCodexHandoff(params) {
      return verifyCodexHandoff(params, this.verify);
    },
    async verify({ hostId, rpc, timeoutMs = 45000 }) {
      const { lock, host } = privateHost(config);
      const local = await rpc("local", "system.ping", {});
      assert.equal(lock.instanceId, local.instanceId);
      assert.equal(lock.hostId, local.hostId);
      assert.equal(host.id, hostId);
      const before = await rpc(hostId, "system.ping", {});
      assert.equal(before.hostId, host.verifiedHostId);
      assert.ok(before.instanceId && before.buildId);
      const owned = () =>
        records(directory).filter(
          (r) =>
            r.owner === lock.pid &&
            r.localInstance === local.instanceId &&
            r.hostId === hostId,
        );
      const active = owned();
      assert.equal(
        active.length,
        1,
        "expected one exclusive forwarding session",
      );
      const initial = active[0];
      const stateOfHost = async () => {
        const { hosts } = await rpc("local", "host.list", {});
        return hosts.find((h) => same(h, host))?.status;
      };
      assert.equal(await stateOfHost(), "connected");
      const started = Date.now();
      const states = ["connected"];
      saveRecord(path.join(directory, initial.id + ".request"), {
        id: initial.id,
        forward: initial.forward,
        remoteIdentity: before.hostId,
      });
      let sawRetry = false;
      await waitFor(
        async () => {
          const current = await stateOfHost();
          if (states.at(-1) !== current) states.push(current);
          if (current === "reconnecting") sawRetry = true;
          return sawRetry && current === "connected";
        },
        timeoutMs,
        "AUTOMATIC_RECONNECT_TIMEOUT",
      );
      const exited = read(path.join(directory, initial.id + ".exited"));
      const after = await rpc(hostId, "system.ping", {});
      assert.equal(after.hostId, before.hostId);
      assert.equal(after.instanceId, before.instanceId);
      assert.equal(after.buildId, before.buildId);
      const renewed = owned();
      assert.equal(renewed.length, 1);
      assert.notEqual(renewed[0].id, initial.id);
      assert.equal(renewed[0].remotePort, initial.remotePort);
      return {
        passed: true,
        mode: "private OpenSSH forwarding child exited",
        hostId: after.hostId,
        instanceId: after.instanceId,
        buildId: after.buildId,
        states,
        elapsedMs: Date.now() - started,
        previousSshExit: exited,
        replacementForward: true,
      };
    },
  };
}

if (process.argv[1] === modulePath && process.argv[2] === "--ssh") {
  sshChild(process.argv[3], process.argv.slice(4));
}
