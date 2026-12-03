// Open yesterday's actual study in a new private copy of the installed Host.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";

const [app, priorFile, output] = process.argv.slice(2);
if (!app || !priorFile || !output)
  throw Error("Pass installed Mac app, prior human-study receipt, and output");
const original = JSON.parse(await readFile(priorFile, "utf8"));
assert(original.passed);
const root = await mkdtemp(path.join(tmpdir(), "glint-cross-day-reopen-")),
  state = path.join(root, "state");
await mkdir(state);
const db = new DatabaseSync(path.join(original.home, "state", "host.sqlite"), {
  readOnly: true,
});
try {
  await backup(db, path.join(state, "host.sqlite"));
} finally {
  db.close();
}
const runtime = path.resolve(app, "Contents/Resources/runtime");
const binary = path.resolve(app, "Contents/MacOS/Glint");
const expected = JSON.parse(
  await readFile(path.join(runtime, "manifest.json"), "utf8"),
);
const proc = spawn(binary, [path.join(runtime, "daemon.cjs")], {
  env: {
    ...process.env,
    GLINT_HOME: root,
    GLINT_RUNTIME_DIR: runtime,
    ELECTRON_RUN_AS_NODE: "1",
  },
  stdio: "ignore",
});
let peer;
const r = {
  app: binary,
  previousTimestamp: original.observedEndAt,
  verifiedAt: new Date().toISOString(),
  taskId: original.taskId,
  passed: false,
};
try {
  let lock;
  for (const end = Date.now() + 90000; Date.now() < end && !lock; ) {
    if (proc.exitCode !== null) throw Error("Packaged Host exited");
    try {
      lock = JSON.parse(
        await readFile(path.join(state, "daemon.lock"), "utf8"),
      );
    } catch {
      await sleep(100);
    }
  }
  assert.equal(lock.pid, proc.pid);
  peer = new HostConnection(
    lock.port,
    lock.port,
    () => {},
    () => {},
  );
  const hello = await peer.hello(
    (await readFile(path.join(state, "auth-token"), "utf8")).trim(),
  );
  assert.equal(hello.buildId, expected.buildId);
  r.buildId = hello.buildId;
  const task = { taskId: r.taskId };
  const opened = await peer.call("task.open", { ...task, limit: 500 });
  const s = opened.segments.find((s) => s.id === original.segmentId);
  assert.equal(s.vendorSessionId, original.nativeSessionId);
  assert.equal(s.providerId, original.actualProvider);
  assert.equal(opened.task.cwd, original.workspace);
  const history = await peer.call("task.promptHistory", {
    ...task,
    limit: 100,
  });
  const digest = (b) => createHash("sha256").update(b).digest("hex");
  r.previousHumanInstructionFound = history.items.some(
    (m) => digest(m.text) === original.actualUserMessageSha256,
  );
  assert(r.previousHumanInstructionFound);
  const dispatchCount = (events) =>
    events.filter((e) => e.type === "delivery.dispatching").length;
  const priorCount = dispatchCount(opened.events);
  const start = Date.now();
  const verified = await peer.call("task.verifyOutput", {
    ...task,
    expectedSegmentId: s.id,
    path: "summary.csv",
    expectedSha256: original.outputSha256,
    requestId: randomUUID(),
  });
  r.hostVerificationMs = Date.now() - start;
  assert.equal(verified.file.sha256, original.outputSha256);
  const disk = await readFile(path.join(original.workspace, "summary.csv"));
  assert.equal(digest(disk), verified.file.sha256);
  assert.equal(digest(await readFile(original.file)), original.sourceSha256);
  const after = await peer.call("task.open", { ...task, limit: 500 });
  r.sameVendorSession = true;
  r.inputSha256 = original.sourceSha256;
  r.outputSha256 = verified.file.sha256;
  r.additionalDispatches = dispatchCount(after.events) - priorCount;
  assert.equal(r.additionalDispatches, 0);
  r.outcome = after.segments.find((v) => v.id === s.id).outcome.kind;
  assert.equal(r.outcome, "verified_file");
  r.passed = true;
} catch (e) {
  r.error = e.message;
  process.exitCode = 1;
} finally {
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(r, null, 2) + "\n");
  if (peer) {
    await peer
      .call("system.shutdown", { stopRunningTasks: false }, 15000)
      .catch(() => {});
    peer.close();
  }
  if (!r.passed && proc.exitCode === null) proc.kill("SIGTERM");
}
