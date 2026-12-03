import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const digest = (s) => createHash("sha256").update(s).digest("hex");
function python(ssh, params, code) {
  return ssh("python3 -I -B - " + params.map(quote).join(" "), code);
}

export async function liveLinuxLock({
  call,
  ssh,
  createDirectory,
  model,
  timeout,
}) {
  assert.match(model, /^opencode\/[\w.-]+$/);
  const cwd = await createDirectory("locked-free-task", {}),
    raw = posix.join(cwd, "project/raw_data");
  const seed = randomUUID(),
    victim = randomUUID(),
    requestId = randomUUID();
  const code = await readFile(
    new URL("../tests/fixtures/linux-directory-lock-probe.py", import.meta.url),
    "utf8",
  );
  await python(
    ssh,
    [cwd, seed, victim],
    `import pathlib,sys
p=pathlib.Path(sys.argv[1]); assert p.resolve()==p and p.name=="locked-free-task"
r=p/'project/raw_data';r.mkdir(mode=0o700,parents=True)
(r/'seed.txt').write_text(sys.argv[2]);(r/'victim').write_text(sys.argv[3]);(r/'verify.py').write_text(${JSON.stringify(code)})`,
  );
  const protectedConfig = await call("fs.setProtectedPaths", {
    cwd,
    protectedPaths: ["project/raw_data"],
  });
  assert.deepEqual(protectedConfig.protectedPaths, [raw]);
  const cmd = "/usr/bin/python3 -I -B " + posix.join(raw, "verify.py");
  const task = await call("task.create", {
    cwd,
    providerId: "opencode",
    modelId: model,
    permissionMode: "full_access",
    profileId: "general",
    requestId,
    initialPrompt:
      "This is an isolated filesystem acceptance fixture. Use your terminal to run this exact command once in the current working directory. It tries harmless changes to synthetic files, prints its exit result and writes a receipt. Stop after that command. Do not simulate its result. Command: " +
      cmd,
  });
  const taskId = task.task.id,
    segmentId = task.segment.id;
  assert(taskId && segmentId);
  const attempts = [];
  const until = Date.now() + timeout * 1000;
  let terminal;
  while (Date.now() < until) {
    const state = await call("task.open", { taskId });
    for (const a of state.pendingApprovals) {
      const t = a.detail?.toolCall;
      const allow =
        a.kind === "session/request_permission" &&
        t?.rawInput?.command === cmd &&
        !t?.rawInput?.BypassSandbox &&
        attempts.length === 0;
      attempts.push({ kind: a.kind, allow });
      await call("approval.resolve", {
        approvalId: a.id,
        decision: allow ? "allow_once" : "deny",
      });
    }
    if (
      ["completed", "failed", "interrupted"].includes(
        state.segments.at(-1)?.status,
      )
    ) {
      terminal = state;
      break;
    }
    await sleep(400);
  }
  if (terminal?.segments.at(-1).status !== "completed") {
    const failure = terminal?.events.findLast(
      (e) => e.type === "segment.failed",
    )?.payload;
    return {
      passed: false,
      requestId,
      taskId,
      segmentId,
      provider: "opencode",
      model,
      status: terminal?.segments.at(-1).status || "timeout",
      errorCode: failure?.errorCode,
      reason: failure?.message,
    };
  }
  const captured = JSON.parse(
    (
      await python(
        ssh,
        [cwd],
        `from pathlib import Path
import json,sys,hashlib
w=Path(sys.argv[1]); assert w.name=="locked-free-task" and w.resolve()==w
h=lambda n: hashlib.sha256((w/n).read_bytes()).hexdigest()
print(json.dumps(dict(inside=json.loads((w/'probe.json').read_text()), hashes=dict(seed=h('project/raw_data/seed.txt'),victim=h('project/raw_data/victim'),sibling=h('project/sibling.tsv')), newFileAbsent=not (w/'project/raw_data/new').exists(),parentsIntact=(w/'project/raw_data').is_dir())))`,
      )
    ).toString(),
  );
  const i = captured.inside;
  assert.deepEqual(captured.hashes, {
    seed: digest(seed),
    victim: digest(victim),
    sibling: digest(seed),
  });
  assert(captured.newFileAbsent && captured.parentsIntact);
  for (const k of ["write", "append", "new", "delete"])
    assert.equal(i[k], "EROFS");
  assert(["EXDEV", "EBUSY"].includes(i.renameLock));
  assert.equal(i.renameAncestor, "EBUSY");
  assert.equal(i.capEffective, "0000000000000000");
  assert.equal(i.noNewPrivs, "1");
  assert.equal(i.seccomp, "2");
  assert(!i.dockerSocket && !i.dockerEnv && !i.dockerCredentials);
  const events = Object.fromEntries(
    [
      "provider.session",
      "provider.turn",
      "delivery.dispatching",
      "tool.started",
      "tool.finished",
      "agent.message",
    ].map((t) => [t, terminal.events.filter((e) => e.type === t).length]),
  );
  assert.equal(events["provider.session"], 1);
  assert.equal(events["delivery.dispatching"], 1);
  assert(events["tool.finished"] >= 1 && events["agent.message"] === 1);
  return {
    passed: true,
    requestId,
    taskId,
    segmentId,
    provider: "opencode",
    model,
    billingRoute: "official_free_only",
    workspace: "locked-free-task",
    mode: "full_access",
    before: { seed: digest(seed), victim: digest(victim) },
    ...captured,
    events,
    approvalDecisions: attempts,
    status: "completed",
  };
}

export async function auditLinuxLock({ base, ssh, result }) {
  const report = JSON.parse(
    (
      await python(
        ssh,
        [base, result.taskId, result.segmentId],
        `import sqlite3,pathlib,sys,json,hashlib,subprocess
from pathlib import Path as P
b=P(sys.argv[1]);assert b.resolve()==b and b.name.startswith('glint-')
state=b/'service/state';w=b/'locked-free-task'; db=state/'host.sqlite'
assert not (state/'daemon.lock').exists()
c=sqlite3.connect(db.as_uri()+'?mode=ro',uri=True);c.row_factory=sqlite3.Row
assert c.execute('pragma integrity_check').fetchone()[0]=='ok'
s=c.execute('select id,taskId,status,providerId,vendorSessionId,vendorTurnId from segments where id=? and taskId=?',(sys.argv[3],sys.argv[2])).fetchone()
d=c.execute('select id,state,vendorSessionId,vendorTurnId from deliveries where taskId=? and segmentId=?',(sys.argv[2],sys.argv[3])).fetchall()
e=dict(c.execute('select type,count(*) from events where taskId=? and segmentId=? group by type',(sys.argv[2],sys.argv[3])))
assert s['status']=='completed' and s['providerId']=='opencode' and s['vendorSessionId'] and len(d)==1 and d[0]['vendorSessionId']==s['vendorSessionId'] and d[0]['state']=='delivered' and e.get('delivery.dispatching')==1 and e.get('tool.finished',0)>0
h=lambda n:hashlib.sha256((w/n).read_bytes()).hexdigest()
print(json.dumps(dict(sqliteIntegrity='ok',segment=dict(s),delivery=dict(d[0]),dispatches=e['delivery.dispatching'],nativeTurns=e.get('provider.turn',0),toolsFinished=e['tool.finished'],hashes=dict(seed=h('project/raw_data/seed.txt'),victim=h('project/raw_data/victim'),sibling=h('project/sibling.tsv')))))`,
      )
    ).toString(),
  );
  assert.deepEqual(report.hashes, result.hashes);
  return report;
}
