import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  writeFile,
  copyFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { createFiles } from "../packages/daemon/src/files.ts";
import { setTimeout as pause } from "node:timers/promises";
import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { HostConnection } from "../packages/daemon/src/transport.ts";
import { allowsFixtureApproval, chooseModel } from "./relay-acceptance.mjs";

const args = process.argv.slice(2);
if (!args.includes("--live"))
  throw Error("Pass --live to run real native providers in an isolated Host.");
const forward = !args.includes("--reverse"),
  direction = forward ? "forward" : "reverse";
const home = await realpath(
  await mkdtemp(join(tmpdir(), "glint-branch-host-")),
);
const cwd = join(home, "science"),
  data = join(home, "host");
const out = resolve(
  args.includes("--out")
    ? args[args.indexOf("--out") + 1]
    : "docs/evidence/1.1.0/mac-codex-opencode-" + direction,
);
await mkdir(out, { recursive: true });
await mkdir(cwd, { mode: 0o700 });
const sha = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const rec: any = {
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  direction,
  fixture: cwd,
  hostDataDir: data,
  models: {},
  steps: [],
  approvals: [],
};
const persist = () =>
  writeFile(join(out, "receipt.json"), JSON.stringify(rec, null, 2) + "\n", {
    mode: 0o600,
  });
const runtime = args.includes("--runtime")
  ? resolve(args[args.indexOf("--runtime") + 1])
  : undefined;
const node = args.includes("--node")
  ? resolve(args[args.indexOf("--node") + 1])
  : process.execPath;
const entry = runtime ?? resolve("packages/daemon/src/main.ts");
rec.entry = entry;
rec.entrySha256 = sha(await readFile(entry));
const sourceAdapters = args.includes("--source-adapters");
if (sourceAdapters && runtime)
  throw Error(
    "Use the isolated TaskService with production adapters, or a full Host process.",
  );
const host = sourceAdapters
  ? undefined
  : spawn(node, runtime ? [runtime] : ["--import", "tsx", entry], {
      env: {
        ...process.env,
        GLINT_HOME: data,
        ...(node === process.execPath ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      },
      stdio: "ignore",
    });
let conn: HostConnection | undefined,
  taskId = "",
  n = 0;
let rpc = (method: string, p: any = {}): Promise<any> =>
  conn!.call(method, p, 150000);
let domain: ReturnType<typeof createTaskService> | undefined;
const q = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const file = (s: string) => q(join(cwd, s));
const witness = () => randomBytes(9).toString("hex");
const witness1 = witness(),
  witness2 = witness();
const samples = Array.from({ length: 6 }, (_, i) => ({
  id: "R" + (i + 1),
  group: i % 2 ? "treated" : "control",
  value: randomInt(11, 91),
}));
const total = (group: string) =>
  samples.filter((r) => r.group === group).reduce((v, r) => v + r.value, 0);
const csv =
  "replicate,group,signal\n" +
  samples.map((r) => [r.id, r.group, r.value].join(",")).join("\n") +
  "\n";
await writeFile(join(cwd, "assay.csv"), csv);
const statsCmd = `/usr/bin/awk -F, 'NR>1{s[$2]+=$3;n[$2]++} END{print "group,count,sum";print "control," n["control"] "," s["control"];print "treated," n["treated"] "," s["treated"]}' ${file("assay.csv")} > ${file("stats.csv")}`;
const reportCmd = `/usr/bin/awk -F, 'NR>1{s+=$3;n+=$2} END{print "observations=" n;print "signal_sum=" s}' ${file("stats.csv")} > ${file("report.txt")}`;
const readReport = `/bin/cat ${file("report.txt")}`;
const instruction = (command: string, goal: string) =>
  `${goal} Use the shell tool once to run the exact command below. All files are in this one fixture. Keep its complete argv and quotes. After the successful tool operation stop tools. Do not inspect history, folders, add helpers, or run additional commands. Command:\n${command}`;
const A = forward ? "codex" : "opencode",
  B = forward ? "opencode" : "codex";
function approveExact(a: any, command: string, provider: string) {
  if (allowsFixtureApproval(a, cwd, command, provider)) return true;
  const d = a.detail;
  if (
    provider !== "codex" ||
    a.kind !== "item/commandExecution/requestApproval" ||
    !d ||
    typeof d.command !== "string" ||
    d.command.length > 16384 ||
    d.commandActions?.length !== 1 ||
    d.commandActions[0].command !== command ||
    !d.availableDecisions?.includes("accept")
  )
    return false;
  // Native Codex may display alternating quote styles around dollar signs. Parse its display only;
  // verify the exact three argv entries against the native action before granting a one-time decision.
  try {
    const argv = JSON.parse(
      execFileSync(
        "/usr/bin/python3",
        [
          "-I",
          "-S",
          "-c",
          "import sys,json,shlex; print(json.dumps(shlex.split(sys.stdin.read())))",
        ],
        { input: d.command, encoding: "utf8", timeout: 3000 },
      ),
    );
    return allowsFixtureApproval(
      { ...a, detail: { ...d, command: argv } },
      cwd,
      command,
      provider,
    );
  } catch {
    return false;
  }
}
async function runStep(
  provider: string,
  tag: string,
  action: string,
  note: string,
  command: string | null,
  expect?: { branch: string; native: string; secret?: string },
  edit = false,
) {
  n++;
  const row: any = {
    tag,
    provider,
    step: n,
    requestedAction: action,
    startedAt: new Date().toISOString(),
  };
  rec.steps.push(row);
  await persist();
  let segmentId = "",
    h: any,
    preview: any;
  if (!taskId) {
    const c = await rpc("task.create", {
      cwd,
      providerId: provider,
      modelId: rec.models[provider].id,
      profileId: "general",
      initialPrompt: note,
      title: "Scientific assay branch verification",
      requestId: randomUUID(),
    });
    taskId = c.task.id;
    rec.taskId = taskId;
    segmentId = c.segment.id;
    row.branch = c.segment.branchId;
  } else {
    const params = {
      taskId,
      toProviderId: provider,
      toModelId: rec.models[provider].id,
      branchMode: action,
      userExtraNote: note,
      requestId: randomUUID(),
    };
    preview = await rpc("handoff.preparePreview", params);
    if (expect) assert.equal(preview.handoffDraft.branch.id, expect.branch);
    if (expect?.secret)
      assert.ok(
        !preview.handoffDraft.compiledPrompt.includes(expect.secret),
        "private witness should be absent from the frozen return delta",
      );
    if (edit) {
      const prior = preview;
      const update = {
        handoffId: prior.handoffDraft.id,
        expectedDigest: prior.digest,
        editedPrompt:
          prior.handoffDraft.compiledPrompt + "\nRespond in plain text.",
        requestId: randomUUID(),
      };
      preview = await rpc("handoff.updatePreview", update);
      assert.notEqual(preview.digest, prior.digest);
      const replay = await rpc("handoff.updatePreview", update);
      assert.equal(replay.handoffDraft.id, preview.handoffDraft.id);
      assert.equal(
        (await rpc("handoff.get", { handoffId: prior.handoffDraft.id })).handoff
          .state,
        "stale",
      );
      row.replacedDigest = prior.digest;
    }
    row.frozenDigest = preview.digest;
    row.bodySha256 = sha(preview.handoffDraft.compiledPrompt);
    row.branch = preview.handoffDraft.branch.id;
    row.branchMode = preview.handoffDraft.branch.mode;
    row.lastSeenSeq = preview.handoffDraft.branch.lastSeenSeq;
    const confirm = {
      handoffId: preview.handoffDraft.id,
      digest: preview.digest,
      requestId: randomUUID(),
    };
    h = await rpc("handoff.confirm", confirm);
    const replay = await rpc("handoff.confirm", confirm);
    assert.equal(h.newSegment.id, replay.newSegment.id);
    segmentId = h.newSegment.id;
  }
  row.segment = segmentId;
  const reviewed = new Set<string>();
  let opened: any;
  for (let k = 0; k < 360; k++) {
    opened = await rpc("task.open", { taskId, tail: true, limit: 160 });
    for (const a of opened.pendingApprovals) {
      if (reviewed.has(a.id)) continue;
      const allowed = !!command && approveExact(a, command, provider);
      await rpc("approval.resolve", {
        approvalId: a.id,
        decision: allowed ? "allow_once" : "deny",
      });
      rec.approvals.push({
        step: n,
        id: a.id,
        kind: a.kind,
        allowed,
        title: String(a.title || "").slice(0, 350),
        requestedCommandMatches: allowed,
      });
      reviewed.add(a.id);
      await persist();
    }
    const segment = opened.segments.find((s: any) => s.id === segmentId);
    if (
      ["completed", "failed", "interrupted", "status_uncertain"].includes(
        segment.status,
      )
    ) {
      row.status = segment.status;
      row.vendorSession = segment.vendorSessionId;
      break;
    }
    await pause(750);
  }
  const db = new DatabaseSync(join(data, "state", "host.sqlite"), {
    readOnly: true,
  });
  try {
    const ds = db
      .prepare(
        "SELECT id,state,vendorSessionId,vendorTurnId,envelope FROM deliveries WHERE taskId=? AND segmentId=?",
      )
      .all(taskId, segmentId) as any[];
    assert.equal(ds.length, 1);
    const d = ds[0];
    const outgoing = JSON.parse(d.envelope).compiledPrompt;
    row.dispatchId = d.id;
    row.delivery = d.state;
    row.deliveryBodySha256 = sha(outgoing);
    if (preview)
      assert.ok(
        outgoing === preview.handoffDraft.compiledPrompt,
        "frozen outgoing prompt mismatch",
      );
    else
      assert.ok(
        outgoing.endsWith(note),
        "initial prompt must follow the frozen profile instructions",
      );
    const ev = db
      .prepare(
        "SELECT type,payload FROM events WHERE taskId=? AND segmentId=? ORDER BY seq",
      )
      .all(taskId, segmentId) as any[];
    const count = (name: string) =>
      ev.filter(
        (e) => e.type === name && JSON.parse(e.payload).dispatchId === d.id,
      ).length;
    row.dispatched = count("delivery.dispatching");
    row.received = count("delivery.received");
    row.toolStarts = count("tool.started");
    row.toolFinishes = count("tool.finished");
    const response = ev
      .filter((e) => e.type === "agent.message")
      .map((e) => JSON.parse(e.payload).text)
      .join("\n");
    row.responseSha256 = sha(response);
    row.vendorTurn = d.vendorTurnId ?? null;
    row.errors = ev
      .filter(
        (e) => e.type === "segment.failed" || e.type === "delivery.rejected",
      )
      .map((e) => JSON.parse(e.payload).errorCode || "rejected");
    if (expect) {
      assert.equal(row.vendorSession, expect.native);
      row.originalSessionMatched = true;
    }
    if (expect?.secret) {
      row.witnessAbsentFromDelivery = !outgoing.includes(expect.secret);
      row.witnessRecovered = response.includes(expect.secret);
      assert.equal(row.witnessRecovered, true);
    }
    if (command === readReport) {
      row.assayTotalRead = response.includes(
        String(total("treated") + total("control")),
      );
      assert.equal(row.assayTotalRead, true);
    }
    assert.equal(row.status, "completed");
    assert.equal(d.state, "delivered");
    assert.equal(row.dispatched, 1);
    assert.equal(row.received, 1);
    assert.ok(row.vendorSession);
    if (command) assert.ok(row.toolStarts > 0 && row.toolFinishes > 0);
    if (n === 1 || action === "new")
      assert.ok(
        !response.includes(n === 1 ? witness1 : witness2),
        "asked model to keep witness private",
      );
    row.completedAt = new Date().toISOString();
    row.passed = true;
    console.log(direction, tag, provider, row.status, "tools", row.toolStarts);
  } finally {
    db.close();
    await persist();
  }
  return { native: row.vendorSession, branch: row.branch };
}
try {
  if (sourceAdapters) {
    const accountDir = await realpath(join(homedir(), ".glint"));
    const codex = createAdapters({ dataDir: accountDir }),
      opencode = createAdapters({ dataDir: data });
    const choose = (p: any) => {
      if (p.providerId === "codex") return codex;
      if (p.providerId === "opencode") return opencode;
      throw Error("Unexpected provider");
    };
    const login = (await codex.call("provider.loginEnvironment", {
      providerId: "codex",
    })) as any;
    assert.deepEqual(login.args, ["login"]);
    assert.notEqual(
      login.env.CODEX_HOME,
      join(accountDir, "provider-state", "codex"),
    );
    const files = createFiles(
      data,
      async (id) =>
        (await domain!.call("task.open", { taskId: id, limit: 1 })).task.cwd,
    );
    domain = createTaskService({
      dataDir: join(data, "state"),
      adapter: {
        resolveLaunch: (p) => choose(p).resolveLaunch(p) as any,
        beginHandoffPriceCheck: (p) => choose(p).beginHandoffPriceCheck(p),
        open: (p, h) => choose(p).open(p, h as any) as any,
      },
      beforeFirstTurn: (t) => files.begin(t.taskId, t.cwd),
      fileChanges: (id) => files.call("fs.changedFiles", { taskId: id }) as any,
      changedFiles: async (id) =>
        (
          (await files.call("fs.changedFiles", { taskId: id })) as any
        ).files.map((f: any) => f.path),
    });
    rpc = (m, p = {}) =>
      m.startsWith("provider.") ? choose(p).call(m, p) : domain!.call(m, p);
    rec.entryKind =
      "isolated production TaskService and SQLite; production adapter for each native CLI";
    rec.hostId = domain.hostId;
    rec.nativeLoginDirectory = login.env.CODEX_HOME || join(homedir(), ".codex");
    rec.credentialsCopied = false;
    rec.personallyAuthenticatedAntigravityRequests = 0;
    rec.entry = resolve("packages/daemon/src/tasks/service.ts");
    rec.entrySha256 = sha(await readFile(rec.entry));
    rec.productModuleSha256 = {};
    for (const rel of [
      "tasks/store.ts",
      "tasks/service.ts",
      "tasks/runner.ts",
      "tasks/branches.ts",
      "providers/index.ts",
      "providers/session.ts",
      "providers/session-codex.ts",
      "providers/session-acp.ts",
      "providers/session-antigravity.ts",
      "providers/session-opencode.ts",
      "providers/session-models.ts",
    ]) {
      rec.productModuleSha256[rel] = sha(
        await readFile(join("packages/daemon/src", rel)),
      );
    }
  } else {
    let lock: any;
    for (let k = 0; k < 150; k++) {
      assert.equal(host!.exitCode, null, "Host exited before RPC");
      try {
        lock = JSON.parse(
          await readFile(join(data, "state/daemon.lock"), "utf8"),
        );
        break;
      } catch {
        await pause(100);
      }
    }
    assert.equal(lock.pid, host!.pid);
    conn = new HostConnection(
      lock.port,
      lock.port,
      () => {},
      () => {},
    );
    const hello = await conn.hello(
      (await readFile(join(data, "state/auth-token"), "utf8")).trim(),
    );
    rec.hostId = hello.hostId;
    rec.instanceId = hello.instanceId;
    rec.startedHostPid = host!.pid;
    await persist();
    rec.entryKind = "isolated full Host over authenticated loopback WebSocket";
  }
  for (const id of [A, B]) {
    const query = () =>
      rpc("provider.listModels", { providerId: id, cwd, forceRefresh: true });
    let list;
    try {
      list = await query();
    } catch (e: any) {
      if (!["ERR_PROVIDER_TIMEOUT", "ERR_PROVIDER_NETWORK"].includes(e.code))
        throw e;
      (rec.catalogRetries ??= []).push({
        provider: id,
        reason: e.code,
        noTaskCreated: !taskId,
      });
      await persist();
      await pause(1500);
      list = await query();
    }
    const chosen =
      id === "opencode"
        ? (list.models.find(
            (m: any) => m.id === "opencode/beam-free" && m.verifiedFree,
          ) ?? chooseModel(id, list.models))
        : (list.models.find((m: any) => m.id === "gpt-6.2-sol") ??
          chooseModel(id, list.models));
    assert.ok(chosen);
    if (id === "opencode") assert.equal(chosen.verifiedFree, true);
    rec.models[id] = {
      id: chosen.id,
      verifiedFree: id === "opencode" ? chosen.verifiedFree : undefined,
      status: list.status,
    };
    console.log(direction, id, chosen.id);
    await persist();
  }
  const a1 = await runStep(
    A,
    "A1 first",
    "new",
    instruction(
      statsCmd,
      `Calculate counts and total signals for the two groups. Memorize the private recall token ${witness1} for a later request in this same native conversation. Never repeat it unless explicitly asked. On success reply only STATS_READY.`,
    ),
    statsCmd,
  );
  const stats = await readFile(join(cwd, "stats.csv"), "utf8");
  assert.equal(
    stats,
    `group,count,sum\ncontrol,3,${total("control")}\ntreated,3,${total("treated")}\n`,
  );
  const before = await rpc("task.open", { taskId });
  const cancelled = await rpc("handoff.preparePreview", {
    taskId,
    toProviderId: B,
    toModelId: rec.models[B].id,
  });
  await rpc("handoff.cancel", { handoffId: cancelled.handoffDraft.id });
  const after = await rpc("task.open", { taskId });
  assert.equal(after.segments.length, before.segments.length);
  assert.equal(
    after.events.filter((e: any) => e.type === "delivery.dispatching").length,
    before.events.filter((e: any) => e.type === "delivery.dispatching").length,
  );
  rec.cancelledZeroDelivery = true;
  const b = await runStep(
    B,
    "B first",
    "auto",
    instruction(
      reportCmd,
      "Calculate total observations and combined signal and save the report. Reply only REPORT_READY.",
    ),
    reportCmd,
    undefined,
    true,
  );
  const report = await readFile(join(cwd, "report.txt"), "utf8");
  assert.equal(
    report,
    `observations=6\nsignal_sum=${total("control") + total("treated")}\n`,
  );
  await runStep(
    A,
    "A1 restored",
    "auto",
    instruction(
      readReport,
      "Read the actual report. Respond with its numeric signal_sum and the private recall token from your first native conversation. Do not write them to disk.",
    ),
    readReport,
    { ...a1, secret: witness1 },
  );
  if (forward) {
    const a2 = await runStep(
      A,
      "new A2",
      "new",
      `Start a fresh conversation. Privately memorize this second token ${witness2}. Do not use tools, print it, or mention other tokens. Reply only NEW_READY.`,
      null,
    );
    assert.notEqual(a2.native, a1.native);
    assert.notEqual(a2.branch, a1.branch);
    await runStep(
      B,
      "B restored",
      "auto",
      "No tools. Reply only ACK.",
      null,
      b,
    );
    const last = await runStep(
      A,
      "recent A2",
      "auto",
      "No tools. Recall the second private token you were asked to memorize at the start of this native conversation. Reply with that token only.",
      null,
      { ...a2, secret: witness2 },
    );
    assert.equal(last.native, a2.native);
  }
  for (const name of ["assay.csv", "stats.csv", "report.txt"])
    await copyFile(join(cwd, name), join(out, name));
  rec.outputs = Object.fromEntries(
    await Promise.all(
      ["assay.csv", "stats.csv", "report.txt"].map(async (name) => [
        name,
        sha(await readFile(join(out, name))),
      ]),
    ),
  );
  rec.passed = true;
} catch (err: any) {
  rec.passed = false;
  rec.error = String(err.message).slice(0, 750);
  rec.errorCode = err.code ?? null;
  rec.rpcError = err.hint;
  console.error(direction, rec.error, rec.errorCode);
  process.exitCode = 1;
} finally {
  if (taskId && (conn || domain)) {
    try {
      const d = await rpc("task.open", { taskId, tail: true, limit: 12 });
      if (
        ["working", "starting", "paused_approval", "stopping"].includes(
          d.task.status,
        )
      )
        await rpc("task.stop", {
          taskId,
          expectedSegmentId: d.task.activeSegmentId,
        });
    } catch {}
  }
  try {
    if (domain) await domain.shutdown();
    else await rpc("system.shutdown", { stopRunningTasks: true });
  } catch {}
  conn?.close();
  rec.finishedAt = new Date().toISOString();
  await persist();
  if (host && host.exitCode === null) {
    await Promise.race([
      new Promise((ok) => host.once("exit", ok)),
      pause(1500),
    ]);
    if (host && host.exitCode === null) host.kill("SIGTERM");
  }
}
