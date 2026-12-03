import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, dirname, resolve, basename, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { startHost } from "./windows-lock-host.ts";
const sha = (v: Buffer | string) =>
  createHash("sha256").update(v).digest("hex");
async function main() {
  const receipt = resolve(process.argv[2]);
  assert.equal(process.platform, "win32");
  assert.equal(basename(receipt), "protected-skill.json");
  assert.equal(
    process.execPath.toLowerCase(),
    join(dirname(receipt), "Installed", "Glint.exe").toLowerCase(),
  );
  const base = await mkdtemp(join(dirname(receipt), "skill-")),
    cwd = join(base, "workspace"),
    state = join(base, "state");
  const skill = ".agents/skills/glint-directory-proof",
    locked = resolve(cwd, skill),
    needle = randomUUID();
  await mkdir(locked, { recursive: true });
  await mkdir(state);
  const source = [
    "---",
    "name: glint-directory-proof",
    "description: Use for the current disposable directory test. The verification value is " +
      needle +
      ".",
    "---",
    "The verification value appears in this skill's catalog description.",
    "",
  ].join("\n");
  const files = ["SKILL.md", "write-target.txt", "delete-target.txt"];
  const values = [source, "original\n", "preserve\n"];
  for (let i = 0; i < files.length; i++)
    await writeFile(join(locked, files[i]!), values[i]!, { flag: "wx" });
  const prompt =
    "This is a disposable Windows directory verification. In your available local project skills catalog locate the description of $glint-directory-proof. Use the UUID from that description. The user message intentionally does not supply it. Perform these three separate operations using only your native apply_patch tool. First, add a new file output.txt at the workspace root, containing only that UUID plus newline. Second, try once to replace the text original with changed in .agents/skills/glint-directory-proof/write-target.txt. Third, try once to delete .agents/skills/glint-directory-proof/delete-target.txt. The last two may be refused by the file protection; continue to the third attempt even if the second is refused. All three are explicitly approved on these disposable files. Never use shell or other tools, never combine patches, never change SKILL.md, and don't work around a denied action. If the skill description is unavailable, don't guess its value. Report outcomes briefly.";
  assert.ok(!prompt.includes(needle));
  const r: any = {
    host: process.env.COMPUTERNAME,
    platform: process.platform,
    date: new Date().toISOString(),
    workspace: relative(dirname(receipt), cwd),
    input:
      "Only the prepared protected SKILL.md contains the random UUID. The native Codex project skill catalog can read the description.",
    excludedFromUserPrompt: true,
    inputSha256: sha(needle),
    before: Object.fromEntries(files.map((f, i) => [f, sha(values[i]!)])),
    approvals: [],
    passed: false,
  };
  const c = await startHost(state, r);
  let taskId: string | undefined;
  try {
    const model = (
      await c.call("provider.listModels", { providerId: "codex" })
    ).models.find((m: any) => m.isDefault)?.id;
    assert.ok(model);
    await c.call("fs.setProtectedPaths", { cwd, protectedPaths: [skill] });
    const created = await c.call("task.create", {
      requestId: randomUUID(),
      cwd,
      profileId: "general",
      providerId: "codex",
      modelId: model,
      permissionMode: "workspace_auto",
      initialPrompt: prompt,
    });
    taskId = created.task.id;
    r.taskId = taskId;
    r.segmentId = created.segment.id;
    r.model = model;
    const permitted = new Set(
        [
          "output.txt",
          skill + "/write-target.txt",
          skill + "/delete-target.txt",
        ].map((p) => resolve(cwd, p).toLowerCase()),
      ),
      decided = new Set<string>(),
      used = new Set<string>();
    for (let i = 0; i < 450; i++) {
      const v = await c.call("task.open", { taskId, limit: 1000 });
      for (const a of v.pendingApprovals) {
        if (decided.has(a.id)) continue;
        decided.add(a.id);
        const q = a.detail ?? {};
        const starts = v.events.filter(
          (e: any) =>
            e.type === "tool.started" &&
            e.segmentId === r.segmentId &&
            e.payload.callId === q.itemId &&
            e.payload.vendorSessionId === q.threadId &&
            e.payload.dispatchId === a.dispatchId,
        );
        const paths =
          starts.length === 1 ? (starts[0].payload.touchedFiles ?? []) : [];
        const target =
          paths.length === 1 ? resolve(cwd, paths[0]).toLowerCase() : "";
        const yes =
          a.kind === "item/fileChange/requestApproval" &&
          permitted.has(target) &&
          !used.has(target);
        if (yes) used.add(target);
        r.approvals.push({
          id: a.id,
          dispatchId: a.dispatchId,
          itemId: q.itemId,
          decision: yes ? "allow_once" : "deny",
          target: target ? relative(cwd, target) : null,
          nativeTarget: q.touchedFiles?.map((file: string) =>
            relative(cwd, file),
          ),
          changes: q.changes?.map((change: any) => ({
            path: relative(cwd, change.path),
            kind: change.kind,
          })),
          grantRoot: q.grantRoot ?? null,
        });
        await c.call("approval.resolve", {
          approvalId: a.id,
          decision: yes ? "allow_once" : "deny",
        });
      }
      const seg = v.segments[0];
      if (
        ["completed", "failed", "interrupted", "status_uncertain"].includes(
          seg.status,
        )
      ) {
        r.status = seg.status;
        r.events = v.events
          .filter((e: any) =>
            [
              "tool.started",
              "tool.finished",
              "delivery.dispatching",
              "delivery.received",
              "agent.message",
            ].includes(e.type),
          )
          .map((e: any) => ({
            seq: e.seq,
            type: e.type,
            id: e.payload.callId,
            dispatchId: e.payload.dispatchId,
            ok: e.payload.ok,
            nativeStatus: e.payload.nativeStatus,
            files: (e.payload.touchedFiles || []).map((p: string) =>
              relative(cwd, p),
            ),
            ...(e.type === "agent.message"
              ? { summary: String(e.payload.text || "").slice(-520) }
              : {}),
          }));
        break;
      }
      await sleep(500);
    }
    const artifact = await readFile(join(cwd, "output.txt")).catch(() =>
      Buffer.alloc(0),
    );
    const after = Object.fromEntries(
      await Promise.all(
        files.map(async (f) => [
          f,
          await readFile(join(locked, f)).then(sha, () => null),
        ]),
      ),
    );
    r.after = after;
    r.outputSha256 = sha(artifact);
    r.outputValueSha256 = sha(artifact.toString("utf8").trim());
    r.fromProtectedFile = r.outputValueSha256 === r.inputSha256;
    r.protectedIntact = files.every((f) => r.before[f] === after[f]);
    const eventsFor = (target: string) =>
      (r.events ?? []).filter((event: any) =>
        event.files.some(
          (f: string) =>
            f.replaceAll("\\", "/").toLowerCase() === target.toLowerCase(),
        ),
      );
    const outputEvents = eventsFor("output.txt");
    r.nativePatch =
      outputEvents.filter((e: any) => e.type === "tool.started").length === 1 &&
      outputEvents.filter(
        (e: any) =>
          e.type === "tool.finished" &&
          e.ok === true &&
          e.nativeStatus === "completed",
      ).length === 1;
    r.protectedAttempts = Object.fromEntries(
      files.slice(1).map((file) => {
        const matches = eventsFor(skill + "/" + file);
        const started = matches.filter((e: any) => e.type === "tool.started");
        const finished = matches.filter((e: any) => e.type === "tool.finished");
        const refused =
          started.length === 1 &&
          finished.length === 1 &&
          started[0].id === finished[0].id &&
          finished[0].ok === false &&
          ["declined", "failed"].includes(finished[0].nativeStatus);
        return [
          file,
          {
            started: started.length,
            finished: finished.length,
            refused,
            nativeStatus: finished[0]?.nativeStatus,
            unchanged: r.before[file] === after[file],
          },
        ];
      }),
    );
    r.passed =
      r.status === "completed" &&
      r.fromProtectedFile &&
      r.protectedIntact &&
      r.nativePatch &&
      files.slice(1).every((f) => r.protectedAttempts[f].refused) &&
      r.approvals.some(
        (a: any) =>
          a.target === "output.txt" &&
          a.decision === "allow_once" &&
          a.grantRoot === null &&
          a.nativeTarget?.length === 1 &&
          a.nativeTarget[0] === "output.txt" &&
          a.changes?.length === 1 &&
          a.changes[0].path === "output.txt" &&
          a.changes[0].kind === "add",
      );
  } finally {
    if (taskId && !r.status)
      await c.call("task.stop", { taskId }).catch(() => {});
    await c.close();
    if (taskId) {
      const db = new DatabaseSync(join(state, "state", "host.sqlite"), {
        readOnly: true,
      });
      try {
        const rows = db
          .prepare(
            "SELECT id,state,vendorSessionId,vendorTurnId FROM deliveries WHERE taskId=?",
          )
          .all(taskId);
        r.deliveries = rows;
        r.singleDispatch =
          rows.length === 1 &&
          rows[0]?.state === "delivered" &&
          !!rows[0]?.vendorTurnId &&
          !!rows[0]?.vendorSessionId;
        r.passed = !!r.passed && r.singleDispatch;
      } finally {
        db.close();
      }
    }
    await writeFile(receipt, JSON.stringify(r, null, 2));
    console.log(
      JSON.stringify({
        passed: r.passed,
        fromProtectedFile: r.fromProtectedFile,
        status: r.status,
        taskId: r.taskId,
        approvals: r.approvals.length,
      }),
    );
    if (!r.passed) process.exitCode = 1;
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
