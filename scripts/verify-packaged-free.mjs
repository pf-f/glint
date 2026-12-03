// Exercise the Host and original OpenCode from the installed Electron bundle without another visible window.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HostConnection } from "../packages/daemon/src/transport.ts";
import { chooseModel } from "./relay-acceptance.mjs";

const [binaryArg, runtimeArg, destination] = process.argv.slice(2);
if (!binaryArg || !runtimeArg || !destination)
  throw Error(
    "Pass installed executable, Host runtime directory and result JSON",
  );
const binary = await realpath(binaryArg),
  runtime = await realpath(runtimeArg);
const work = await realpath(
  await mkdtemp(path.join(tmpdir(), "glint-installed-free-")),
);
const hostHome = path.join(work, "host"),
  cwd = path.join(work, "project");
await mkdir(cwd);
const marker = randomUUID(),
  csv = "kind,marker\nsample," + marker + "\n";
await writeFile(path.join(cwd, "sample.csv"), csv);
const manifest = JSON.parse(
  await readFile(path.join(runtime, "manifest.json"), "utf8"),
);
const child = spawn(binary, [path.join(runtime, "daemon.cjs")], {
  env: {
    ...process.env,
    GLINT_HOME: hostHome,
    GLINT_RUNTIME_DIR: runtime,
    ELECTRON_RUN_AS_NODE: "1",
  },
  stdio: "ignore",
});
const record = {
  binary,
  buildId: manifest.buildId,
  startedAt: new Date().toISOString(),
  inputSha256: createHash("sha256").update(csv).digest("hex"),
  turns: [],
  passed: false,
};
let peer;
const save = () =>
  writeFile(destination, JSON.stringify(record, null, 2) + "\n");
async function observe(taskId, dispatchId) {
  for (const deadline = Date.now() + 240000; Date.now() < deadline; ) {
    const d = await peer.call("task.open", { taskId, limit: 200 });
    const own = d.events.filter((e) => e.payload?.dispatchId === dispatchId);
    const done = own.find((e) =>
      [
        "segment.completed",
        "segment.failed",
        "segment.interrupted",
        "segment.status_uncertain",
      ].includes(e.type),
    );
    if (done) {
      const sent = own.filter((e) => e.type === "delivery.dispatching");
      const received = own.filter((e) => e.type === "delivery.received");
      const reply =
        own.find((e) => e.type === "agent.message")?.payload?.text || "";
      const segment = d.segments.find((s) => s.id === done.segmentId);
      const turn = {
        dispatchId,
        status: done.type,
        errorCode: done.payload?.errorCode,
        errorMessage: done.payload?.message,
        dispatched: sent.length,
        received: received.length,
        nativeSessionId: segment?.vendorSessionId,
        nativeTurnId: received[0]?.payload?.vendorTurnId,
        replyContainsMarker: reply.includes(marker),
        outputKind: segment?.outcome?.kind,
      };
      record.turns.push(turn);
      await save();
      assert.equal(done.type, "segment.completed");
      assert.equal(sent.length, 1);
      assert.equal(received.length, 1);
      assert(turn.nativeSessionId && turn.replyContainsMarker);
      return { segmentId: done.segmentId, turn };
    }
    await sleep(400);
  }
  throw Error(
    "Native task did not return a terminal receipt by the study deadline",
  );
}
try {
  await mkdir(path.dirname(destination), { recursive: true });
  let lock;
  for (const deadline = Date.now() + 90000; Date.now() < deadline && !lock; ) {
    if (child.exitCode !== null)
      throw Error("Packaged Host exited before handshake");
    try {
      lock = JSON.parse(
        await readFile(path.join(hostHome, "state/daemon.lock"), "utf8"),
      );
    } catch {
      await sleep(100);
    }
  }
  assert.equal(lock?.pid, child.pid);
  peer = new HostConnection(
    lock.port,
    lock.port,
    () => {},
    () => {},
  );
  const hello = await peer.hello(
    (await readFile(path.join(hostHome, "state/auth-token"), "utf8")).trim(),
  );
  assert.equal(hello.buildId, manifest.buildId);
  const model = chooseModel(
    "opencode",
    (await peer.call("provider.listModels", { providerId: "opencode" })).models,
  );
  assert(model?.verifiedFree);
  record.model = model.id;
  const a = await peer.call("task.create", {
    cwd,
    providerId: "opencode",
    modelId: model.id,
    profileId: "general",
    permissionMode: "read_only",
    initialPrompt:
      "Read the attached CSV. Reply with the sample marker only. Do not use tools.",
    attachments: ["sample.csv"],
    requestId: randomUUID(),
  });
  record.taskId = a.task.id;
  const first = await observe(a.task.id, a.dispatchId);
  const b = await peer.call("task.sendPrompt", {
    taskId: a.task.id,
    expectedSegmentId: first.segmentId,
    prompt:
      "From this same conversation, recall the sample marker. Return the original marker only, without using tools.",
    requestId: randomUUID(),
  });
  const last = await observe(a.task.id, b.dispatchId);
  assert.equal(last.turn.nativeSessionId, first.turn.nativeSessionId);
  record.passed = true;
} catch (error) {
  record.error = { name: error.name, message: error.message };
  process.exitCode = 1;
} finally {
  record.finishedAt = new Date().toISOString();
  await save();
  if (peer) {
    await peer
      .call("system.shutdown", { stopRunningTasks: false }, 8000)
      .catch(() => {});
    peer.close();
  }
  if (child.exitCode === null && !record.passed) child.kill("SIGTERM");
}
