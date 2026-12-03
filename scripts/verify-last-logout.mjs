import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { allowsFixtureApproval, sha } from "./relay-acceptance.mjs";

const workflow = `import json, os, time
from pathlib import Path
Path('running.json').write_text(json.dumps({'pid': os.getpid()}))
for _ in range(2400):
    if Path('release').is_file():
        break
    time.sleep(0.1)
else:
    raise SystemExit('observer gate timed out')
rows = [int(line) for line in Path('input.txt').read_text().splitlines()]
Path('summary.txt').write_text(f'count={len(rows)}\\nsum={sum(rows)}\\n')
`;

async function observe(mode, observer, run, taskId, segmentId) {
  const program = await readFile(
    new URL("./observe-ssh-logout.py", import.meta.url),
  );
  assert.match(observer, /^[A-Za-z0-9_][\w.-]*$/);
  assert.match(run, /^glint-[a-f0-9-]{36}$/);
  for (const id of [taskId, segmentId]) assert.match(id, /^[A-Za-z0-9-]+$/);
  const args = [
    "-F",
    process.env.GLINT_SSH_CONFIG,
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    observer,
    `sudo -n /usr/bin/python3 - ${mode} glintqa ${run} ${taskId} ${segmentId}`,
  ];
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/ssh",
      args,
      { timeout: 165000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err)
          return reject(
            new Error("logout observer: " + stderr.trim().slice(-1600)),
          );
        try {
          resolve(JSON.parse(stdout));
        } catch (error) {
          reject(error);
        }
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(program);
  });
}

export async function verifyLastLogout({
  call,
  disconnect,
  reconnect,
  createDirectory,
  readRemote,
  receipt,
  flush,
  observer,
  run,
  modelId,
  timeoutMs,
}) {
  const values = Array.from({ length: 41 }, () => randomInt(1, 1000000));
  const expected = `count=${values.length}\nsum=${values.reduce((a, b) => a + b, 0)}\n`;
  const cwd = await createDirectory("logout-work", {
    "input.txt": values.join("\n") + "\n",
    "aggregate.py": workflow,
  });
  assert.match(cwd, /^\/[a-zA-Z0-9_./-]+$/);
  const command = "/usr/bin/python3 " + posix.join(cwd, "aggregate.py");
  const started = await call("task.create", {
    cwd,
    providerId: "opencode",
    modelId,
    permissionMode: "workspace_auto",
    requestId: randomUUID(),
    initialPrompt: `Run exactly this single command in the current workspace using your shell tool: ${command}\nIt computes a summary of input.txt after the independent observer releases a gate (normally 30 seconds). Use a timeout of at least 120 seconds if your shell tool accepts one. Let it finish, then acknowledge completion. No other tool, command or file is needed.`,
  });
  const taskId = started.task.id,
    segmentId = started.segment.id,
    dispatchId = started.dispatchId;
  Object.assign(receipt, {
    taskId,
    segmentId,
    dispatchId,
    modelId,
    expectedSha256: sha(expected),
  });
  await flush();
  const accepted = new Set();
  const denied = new Set();
  let executed = false;
  let session;
  const end = Date.now() + timeoutMs;
  do {
    const d = await call("task.open", { taskId });
    const s = d.segments.find((row) => row.id === segmentId);
    if (
      ["failed", "interrupted", "completed", "status_uncertain"].includes(
        s.status,
      )
    )
      throw Error("Task ended before logout: " + s.status);
    for (const a of d.pendingApprovals) {
      assert.equal(a.segmentId, segmentId);
      assert.equal(a.dispatchId, dispatchId);
      if (accepted.has(a.id) || denied.has(a.id)) continue;
      const executes =
        !executed && allowsFixtureApproval(a, cwd, command, "opencode");
      await call("approval.resolve", {
        approvalId: a.id,
        decision: executes ? "allow_once" : "deny",
      });
      (executes ? accepted : denied).add(a.id);
      if (executes) executed = true;
    }
    if (
      s.vendorSessionId &&
      s.status === "working" &&
      (await readRemote(posix.join(cwd, "running.json")).catch(() => null))
    ) {
      session = s.vendorSessionId;
      break;
    }
    await delay(450);
  } while (Date.now() < end);
  assert.ok(session, "Vendor subprocess did not reach the gate");
  receipt.vendorSessionId = session;
  receipt.approvals = { allowed: accepted.size, denied: denied.size };
  await delay(500);
  receipt.before = await observe("before", observer, run, taskId, segmentId);
  assert.equal(receipt.before.vendorSessionId, session);
  await flush();
  await disconnect();
  try {
    receipt.offline = await observe(
      "offline",
      observer,
      run,
      taskId,
      segmentId,
    );
    assert.equal(receipt.offline.outputSha256, sha(expected));
    assert.equal(
      receipt.offline.samples[0].host.startTicks,
      receipt.before.host.startTicks,
    );
    assert.equal(receipt.offline.samples[0].host.pid, receipt.before.host.pid);
  } finally {
    await flush();
    await reconnect();
  }
  const ping = await call("system.ping");
  assert.equal(ping.instanceId, receipt.before.instanceId);
  const d = await call("task.open", { taskId, limit: 500 });
  assert.equal(d.segments.length, 1);
  const s = d.segments[0];
  assert.equal(s.id, segmentId);
  assert.equal(s.status, "completed");
  assert.equal(s.vendorSessionId, session);
  const dispatches = d.events.filter((e) => e.type === "delivery.dispatching");
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].payload.dispatchId, dispatchId);
  const actual = await readRemote(posix.join(cwd, "summary.txt"), "utf8");
  assert.equal(actual, expected);
  const after = await observe("after", observer, run, taskId, segmentId);
  const firstZero = receipt.offline.samples[0].atMs,
    lastZero = receipt.offline.samples.at(-1).atMs;
  const pam = after.pamEvents.filter((e) => e.atMs >= receipt.before.atMs);
  assert.ok(
    pam.some((e) => e.event === "closed" && e.atMs <= firstZero),
    "Expected PAM logout",
  );
  assert.ok(
    !pam.some(
      (e) => e.event === "opened" && e.atMs >= firstZero && e.atMs <= lastZero,
    ),
    "Unexpected PAM login while offline",
  );
  assert.ok(
    pam.some((e) => e.event === "opened" && e.atMs > lastZero),
    "Expected PAM reconnect",
  );
  receipt.pam = pam;
  receipt.reconnected = {
    hostId: ping.hostId,
    instanceId: ping.instanceId,
    segmentId,
    vendorSessionId: session,
    dispatches: 1,
    result: actual,
  };
  receipt.passed = true;
  const decisions = d.events.filter((e) => e.type === "approval.resolved");
  assert.equal(decisions.length, accepted.size + denied.size);
  return {
    taskId,
    segmentId,
    dispatchId,
    deliveries: 1,
    approvals: { ...receipt.approvals, persisted: decisions.length },
    status: s.status,
    fileMatched: true,
    passed: true,
  };
}
