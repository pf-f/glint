// The caller supplies a dedicated QA project, an authenticated Glint RPC connection,
// and an independent filesystem reader on the execution host. No Google requests.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  readFile,
  writeFile,
  mkdtemp,
  mkdir,
  realpath,
} from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, resolve, posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { allowsFixtureApproval, chooseModel } from "./relay-acceptance.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const terminal = new Set([
  "completed",
  "no_output",
  "failed",
  "status_uncertain",
  "stopped",
  "interrupted",
]);
export async function verifyParallelNative({
  rpc,
  cwd,
  mode = "write",
  platform = process.platform,
  readDisk,
  writeFixture,
  progress = () => {},
  timeoutMs = 220000,
  sourceTaskId,
  afterConfirm,
  beforeApproval,
  coordinated = false,
  preferredModels = {},
}) {
  const path = platform === "win32" ? win32 : posix;
  const ids = ["codex", "opencode"],
    tokens = Object.fromEntries(ids.map((id) => [id, randomUUID()]));
  const csv =
    "reviewer,marker\n" +
    ids.map((id) => id + "," + tokens[id]).join("\n") +
    "\n";
  const report = {
    platform,
    mode,
    startedAt: new Date().toISOString(),
    sourceSha256: hash(csv),
    passed: false,
    lanes: [],
    approvals: [],
  };
  let groupId;
  const publish = async () => progress(structuredClone(report));
  const poll = async (work, deadline) => {
    while (Date.now() < deadline) {
      const v = await work();
      if (v) return v;
      await sleep(350);
    }
    throw Error("Timed out waiting for Glint.");
  };
  try {
    await writeFixture("inputs/samples.csv", csv);
    const baseline = "Shared unedited baseline\n";
    if (mode === "write") await writeFixture("report.txt", baseline);
    const models = {};
    for (const id of ids) {
      const { models: list } = await rpc("provider.listModels", {
        providerId: id,
      });
      const chosen = preferredModels[id] || chooseModel(id, list)?.id;
      assert(
        list.some((x) => x.id === chosen),
        "diagnosed model " + id,
      );
      if (id === "opencode") assert(list.some(m=>m.id===chosen && m.verifiedFree===true),"upstream confirmed zero-price OpenCode model");
      models[id] = chosen;
    }
    report.models = models;
    if (!sourceTaskId) {
      const src = await rpc("task.create", {
        cwd,
        profileId: "general",
        providerId: "codex",
        modelId: models.codex,
        initialPrompt: "Reply with READY. Do not use tools.",
        requestId: randomUUID(),
      });
      sourceTaskId = src.task.id;
      await poll(async () => {
        const d = await rpc("task.open", { taskId: sourceTaskId, limit: 30 });
        if (terminal.has(d.task.status)) {
          assert.equal(d.task.status, "completed");
          return true;
        }
      }, Date.now() + timeoutMs);
    }
    report.sourceTaskId = sourceTaskId;
    await rpc("fs.setProtectedPaths", {
      taskId: sourceTaskId,
      protectedPaths: ["inputs"],
    });
    const pathReport = "report.txt",
      command = (id) =>
        "/usr/bin/awk -F, '$1==\"" +
        id +
        "\" {print $2}' inputs/samples.csv" +
        (mode === "write" ? " > report.txt" : "");
    const memberPrompt = (id) =>
      mode === "review"
        ? "Review the attached CSV: reply with only the marker for reviewer " +
          id +
          ". Do not use any tools or write files."
        : platform === "win32" || (platform === "linux" && id === "codex")
          ? "Using the native edit tool, replace the contents of report.txt in your current directory. Its entire contents must be the marker for reviewer " +
            id +
            " in the attached CSV followed by one newline. Do not change other files or run a shell. Then reply with that marker."
          : "You are in a dedicated isolated QA copy of a small CSV project. Write your independent report using exactly this command in your current directory:\n" +
            command(id) +
            "\nDo not run any other command or modify any other file. When the command finishes reply with only the marker for reviewer " +
            id +
            " from the attached CSV.";
    const { group: draft } = await rpc("parallel.prepare", {
      sourceTaskId,
      mode,
      prompt: "Independently review the same CSV.",
      title: "Parallel QA",
      attachments: ["inputs/samples.csv"],
      members: ids.map((id) => ({
        providerId: id,
        modelId: models[id],
        prompt: memberPrompt(id),
      })),
      requestId: randomUUID(),
    });
    groupId = draft.id;
    report.groupId = groupId;
    report.baselineDigest = draft.baselineDigest;
    report.members = draft.members.map((m) => ({ id: m.id, cwd: m.cwd }));
    assert.equal(draft.material.attachments[0].sha256, hash(csv));
    assert.equal(new Set(draft.members.map((m) => m.cwd)).size, 2);
    await publish();
    const confirm = { groupId, digest: draft.digest, requestId: randomUUID() };
    await Promise.all([
      rpc("parallel.confirm", confirm),
      rpc("parallel.confirm", confirm),
    ]);
    if (afterConfirm)
      report.reconnection = await afterConfirm({ groupId, confirm, draft });
    const seen = new Set(),
      nativeActive = new Set(),
      deadline = Date.now() + timeoutMs;
    const final = await poll(async () => {
      const { group } = await rpc("parallel.get", { groupId });
      report.states = group.members.map((m) => ({
        provider: m.providerId,
        status: m.status,
        errorCode: m.errorCode,
        errorMessage: m.errorMessage,
      }));
      for (const m of group.members) {
        if (!m.taskId) continue;
        const d = await rpc("task.open", { taskId: m.taskId, limit: 150 });
        if (
          d.events.some(
            (e) =>
              e.segmentId === m.segmentId &&
              ["tool.started", "approval.requested"].includes(e.type),
          )
        )
          nativeActive.add(m.id);
        for (const a of d.pendingApprovals.filter(
          (a) => a.segmentId === m.segmentId && !seen.has(a.id),
        )) {
          const detail = a.detail || {},
            output = path.join(m.cwd, pathReport);
          const files = detail.touchedFiles || [];
          const tool = detail.toolCall,
            raw = tool?.rawInput;
          const scopedShell =
            m.providerId === "opencode" &&
            a.kind === "session/request_permission" &&
            (tool?.name === "shell" || tool?.name === undefined) &&
            detail.sessionId ===
              d.segments.find((seg) => seg.id === m.segmentId)
                ?.vendorSessionId &&
            tool.kind === "execute" &&
            tool.title === command(m.providerId) &&
            raw?.command === command(m.providerId) &&
            (raw.cwd === m.cwd || raw.cwd === undefined) &&
            Object.keys(raw).every((k) => ["cwd", "command"].includes(k)) &&
            Object.keys(tool).every((k) =>
              [
                "toolCallId",
                "name",
                "title",
                "kind",
                "status",
                "locations",
                "rawInput",
              ].includes(k),
            ) &&
            Object.keys(detail).every((k) =>
              ["sessionId", "toolCall", "options"].includes(k),
            );
          const exactPatch =
            m.providerId === "codex" &&
            a.kind === "item/fileChange/requestApproval" &&
            !detail.grantRoot &&
            files.length === 1 &&
            path.resolve(m.cwd, files[0]) === output;
          const yes =
            (mode === "write" || coordinated) &&
            (scopedShell ||
              exactPatch ||
              allowsFixtureApproval(
                a,
                m.cwd,
                command(m.providerId),
                m.providerId,
              )) &&
            !report.approvals.some(
              (r) => r.provider === m.providerId && r.allow,
            );
          if (
            yes &&
            coordinated &&
            mode === "write" &&
            nativeActive.size < group.members.length &&
            !group.members.some((v) => terminal.has(v.status))
          )
            continue;
          if (yes && beforeApproval && !report.approvalReconnection) {
            report.approvalReconnection = await beforeApproval({taskId:m.taskId,segmentId:m.segmentId,dispatchId:m.dispatchId,approvalId:a.id});
            await publish();
          }
          seen.add(a.id);
          report.approvals.push({
            provider: m.providerId,
            kind: a.kind,
            allow: yes,
          });
          await rpc("approval.resolve", {
            approvalId: a.id,
            decision: yes ? "allow_once" : "deny",
            requestId: randomUUID(),
          });
        }
      }
      await publish();
      return group.members.every((m) => terminal.has(m.status)) ? group : null;
    }, deadline);
    for (const m of final.members) {
      const lane = {
        provider: m.providerId,
        taskId: m.taskId,
        status: m.status,
        errorCode: m.errorCode,
        errorMessage: m.errorMessage,
      };
      report.lanes.push(lane);
      if (!m.taskId) continue;
      const d = await rpc("task.open", { taskId: m.taskId, limit: 200 }),
        e = d.events.filter((x) => x.segmentId === m.segmentId),
        start = e.filter((x) => x.type === "delivery.dispatching"),
        end = e.filter(
          (x) => x.type.startsWith("segment.") && terminal.has(x.type.slice(8)),
        );
      const seg = d.segments.find((s) => s.id === m.segmentId);
      const firstTool=e.find(x=>x.type==="tool.started" && x.payload?.callId);
      const firstToolEnd=firstTool && e.find(x=>x.type==="tool.finished" && x.payload?.callId===firstTool.payload.callId);
      Object.assign(lane, {
        dispatchId: m.dispatchId,
        firstToolStartedAt:firstTool?.ts || null,
        firstToolFinishedAt:firstToolEnd?.ts || null,
        dispatched: start.length,
        received: e.filter((x) => x.type === "delivery.received").length,
        vendorSessionId: seg.vendorSessionId,
        vendorTurnId: seg.vendorTurnId,
        start: start[0]?.ts,
        firstNativeToolAt:
          e.find((x) => ["tool.started", "approval.requested"].includes(x.type))
            ?.ts || null,
        end: end.at(-1)?.ts,
        replyMatches: String(m.outputText || "").includes(tokens[m.providerId]),
        errors: e
          .filter(
            (x) =>
              x.type === "segment.failed" ||
              (x.type === "tool.finished" && x.payload.ok === false),
          )
          .map((x) => ({
            type: x.type,
            reason: x.payload.errorCode || x.payload.message || x.payload.title,
          })),
        inputSha256: hash(
          await readDisk(path.join(m.cwd, "inputs", "samples.csv")),
        ),
      });
      if (mode === "write") {
        const bytes = await readDisk(path.join(m.cwd, pathReport)).catch(
          () => null,
        );
        lane.outputMatches =
          !!bytes && String(bytes).trim() === tokens[m.providerId];
      }
      await publish();
    }
    assert(
      report.lanes.every(
        (x) =>
          x.status === "completed" &&
          x.dispatched === 1 &&
          x.received === 1 &&
          x.vendorSessionId &&
          x.replyMatches &&
          x.inputSha256 === report.sourceSha256 &&
          (mode !== "write" || x.outputMatches),
      ),
      "member delivery and independent artifact checks",
    );
    report.overlapMs =
      Math.min(...report.lanes.map((x) => Date.parse(x.end))) -
      Math.max(...report.lanes.map((x) => Date.parse(x.start)));
    if (report.lanes.every((x) => x.firstNativeToolAt))
      report.nativeToolOverlapMs =
        Math.min(...report.lanes.map((x) => Date.parse(x.end))) -
        Math.max(...report.lanes.map((x) => Date.parse(x.firstNativeToolAt)));
    if(report.lanes.every(x=>x.firstToolStartedAt && x.firstToolFinishedAt)) report.toolRequestsOverlapMs=Math.min(...report.lanes.map(x=>Date.parse(x.firstToolFinishedAt)))-Math.max(...report.lanes.map(x=>Date.parse(x.firstToolStartedAt)));
    if (coordinated && mode === "write")
      assert(
        report.nativeToolOverlapMs > 0,
        "both provider tool calls started before either native turn finished",
      );
    if (mode === "write") {
      assert.equal(
        String(await readDisk(path.join(cwd, pathReport))),
        baseline,
      );
      const compare = await rpc("parallel.compare", { groupId });
      const file = compare.files.find((f) => f.path === pathReport);
      assert(
        file && file.hunks.length >= 1,
        "expected a text hunk on the shared baseline",
      );
      const selection = final.members[0];
      const apply = {
        groupId,
        expectedDigest: compare.digest,
        requestId: randomUUID(),
        selections: [
          {
            path: pathReport,
            hunks: file.hunks.map((h) => ({ id: h.id, source: selection.id })),
          },
        ],
      };
      if (beforeApproval) assert(report.approvalReconnection?.originalApprovalStillPending, "an actual pending approval survived reconnect");
      const merged = await rpc("parallel.apply", apply);
      assert.equal(
        (await rpc("parallel.apply", apply)).mergeId,
        merged.mergeId,
      );
      const bytes = await readDisk(path.join(cwd, pathReport));
      assert.equal(String(bytes).trim(), tokens[selection.providerId]);
      report.mergedSha256 = hash(bytes);
      report.hunksApplied = file.hunks.length;
      const undone = await rpc("parallel.undo", {
        groupId,
        mergeId: merged.mergeId,
        requestId: randomUUID(),
      });
      assert.equal(
        String(await readDisk(path.join(cwd, pathReport))),
        baseline,
      );
      report.undo = {
        mergeId: merged.mergeId,
        status: undone.status,
        restoredSha256: hash(baseline),
      };
    }
    assert.equal(
      hash(await readDisk(path.join(cwd, "inputs", "samples.csv"))),
      report.sourceSha256,
    );
    report.passed = true;
  } catch (e) {
    report.error = { code: e.code || null, message: String(e.message || e) };
    if (groupId && /Timed out/.test(report.error.message)) {
      const { group } = await rpc("parallel.get", { groupId }).catch(() => ({
        group: null,
      }));
      for (const m of group?.members || [])
        if (!terminal.has(m.status))
          await rpc("parallel.stopMember", {
            groupId,
            memberId: m.id,
            requestId: randomUUID(),
          }).catch(() => {});
    }
  } finally {
    report.finishedAt = new Date().toISOString();
    await publish();
  }
  return report;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2),
    option = (k, f) => (args.includes(k) ? args[args.indexOf(k) + 1] : f);
  if (!args.includes("--live")) {
    console.log(
      "node --import tsx scripts/verify-parallel-native.mjs --live --out receipt.json [--mode review|write] [--host-home HOST_HOME]",
    );
  } else {
    const qa = await realpath(
        await mkdtemp(join(tmpdir(), "glint-native-parallel-")),
      ),
      cwd = join(qa, "project"),
      out = resolve(option("--out", join(qa, "receipt.json")));
    await mkdir(cwd);
    let rpc, close;
    if (args.includes("--host-home")) {
      const { HostConnection } =
          await import("../packages/daemon/src/transport.ts"),
        dir = join(resolve(option("--host-home")), "state");
      const lock = JSON.parse(await readFile(join(dir, "daemon.lock"), "utf8")),
        token = (await readFile(join(dir, "auth-token"), "utf8")).trim();
      const conn = new HostConnection(
        lock.port,
        lock.port,
        () => {},
        () => {},
      );
      const hello = await conn.hello(token);
      assert.equal(hello.instanceId, lock.instanceId);
      rpc = (m, p) => conn.call(m, p);
      close = async () => conn.close();
    } else {
      const { createTaskService } =
          await import("../packages/daemon/src/tasks/service.ts"),
        { createAdapters } =
          await import("../packages/daemon/src/providers/index.ts"),
        { createParallelFiles } =
          await import("../packages/daemon/src/tasks/parallel-files.ts"),
        { assertParallelIsolation } =
          await import("../packages/daemon/src/providers/parallel-isolation.ts");
      const providers = createAdapters({ dataDir: join(homedir(), ".glint") });
      const s = createTaskService({
        dataDir: join(qa, "data", "state"),
        adapter: providers,
        parallel: {
          files: createParallelFiles(join(qa, "data")),
          assertIsolation: assertParallelIsolation,
        },
      });
      rpc = (m, p) =>
        m.startsWith("provider.") ? providers.call(m, p) : s.call(m, p);
      close = () => s.shutdown();
    }
    try {
      const receipt = await verifyParallelNative({
        cwd,
        mode: option("--mode", "write"),
        coordinated: args.includes("--coordinated"),
        rpc,
        readDisk: readFile,
        writeFixture: async (rel, s) => {
          await mkdir(join(cwd, "inputs"), { recursive: true });
          await writeFile(join(cwd, rel), s, { flag: "wx" });
        },
        progress: (r) =>
          writeFile(out, JSON.stringify({ ...r, fixture: qa }, null, 2) + "\n"),
        preferredModels: {
          codex: option("--codex-model"),
          opencode: option("--opencode-model"),
        },
      });
      console.log(
        JSON.stringify({
          passed: receipt.passed,
          states: receipt.states,
          error: receipt.error,
          receipt: out,
        }),
      );
      process.exitCode = receipt.passed ? 0 : 1;
    } finally {
      await close();
    }
  }
}
