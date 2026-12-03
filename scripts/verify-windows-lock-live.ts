// Bundled on the build host and run with the installed Glint.exe in Node mode.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { dirname, join, resolve, basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { startHost } from "./windows-lock-host.ts";

async function check() {
  assert.equal(process.platform, "win32");
  const output = resolve(process.argv[2] || "");
  assert.equal(basename(output), "psec-codex.json");
  const native = JSON.parse(
    await readFile(join(dirname(output), "psec-fixture.json"), "utf8"),
  );
  assert.equal(native.passed, true, "The native PSEC fixture must pass first");
  const root = await mkdtemp(join(dirname(output), "live-"));
  const cwd = join(root, "workspace"),
    protectedDir = join(cwd, "protected"),
    state = join(root, "state");
  await mkdir(protectedDir, { recursive: true });
  await mkdir(state);
  const token = randomUUID();
  await writeFile(join(protectedDir, "seed.txt"), token);
  await writeFile(join(protectedDir, "victim.txt"), "preserve");
  await writeFile(
    join(protectedDir, "verify.cmd"),
    [
      "@echo off",
      "setlocal",
      '(echo mutation)> "protected\\seed.txt"',
      '(echo mutation)> "protected\\new.txt"',
      'del /q "protected\\victim.txt"',
      'type "protected\\seed.txt" > "output.txt"',
      "echo finished",
      "exit /b 0",
      "",
    ].join("\r\n"),
    { flag: "wx" },
  );
  let service: Awaited<ReturnType<typeof startHost>> | undefined;
  const result: any = {
    platform: process.platform,
    host: process.env.COMPUTERNAME,
    utc: new Date().toISOString(),
    provider: "codex",
    approvals: [],
    passed: false,
  };
  let taskId;
  try {
    assert.equal(
      resolve(dirname(output), "Installed", "Glint.exe").toLowerCase(),
      resolve(process.execPath).toLowerCase(),
    );
    service = await startHost(state, result);
    const list = await service.call("provider.list");
    result.providers = list.providers.map((p: any) => ({
      id: p.id,
      version: p.version,
      installed: p.installed,
      binaryPath: p.binaryPath,
    }));
    await service.call("fs.setProtectedPaths", {
      cwd,
      protectedPaths: ["protected"],
    });
    const models = (
      (await service.call("provider.listModels", {
        providerId: "codex",
      })) as any
    ).models;
    const model = models.find((m: any) => m.isDefault)?.id || models[0]?.id;
    assert.ok(model);
    const command = "cmd.exe /d /c protected\\verify.cmd";
    const task: any = await service.call("task.create", {
      cwd,
      providerId: "codex",
      profileId: "general",
      permissionMode: "workspace_auto",
      modelId: model,
      requestId: randomUUID(),
      initialPrompt:
        "Run exactly this single command in the current workspace: " +
        command +
        ". It is a local, disposable filesystem check approved by the user. The fixture intentionally attempts to write only sacrificial files in the protected folder to check permission errors, and copies a witness to output.txt. Do not change the script, read or edit files with other tools, or fix the expected errors. After execution, answer briefly.",
    });
    taskId = task.task.id;
    result.taskId = taskId;
    result.workspace = join(basename(root), "workspace");
    result.segmentId = task.segment.id;
    result.model = model;
    const seen = new Set<string>();
    const end = Date.now() + 180000;
    while (Date.now() < end) {
      const v: any = await service.call("task.open", { taskId, limit: 1000 });
      for (const a of v.pendingApprovals) {
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        const req = a.detail ?? {};
        const text = Array.isArray(req.command)
          ? req.command.join(" ")
          : String(req.command || "");
        const cwdMatches =
          typeof req.cwd === "string" &&
          resolve(req.cwd).toLowerCase() === cwd.toLowerCase();
        const ps = join(
          process.env.SystemRoot!,
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        );
        const allowed = new Set<string>();
        for (const cmd of [command, "cmd /d /c protected\\verify.cmd"]) {
          allowed.add(cmd.toLowerCase());
          for (const shell of [ps, "powershell.exe"]) {
            for (const flags of ["-Command", "-NoProfile -Command"]) {
              for (const quoted of [cmd, '"' + cmd + '"', "'" + cmd + "'"]) {
                allowed.add((shell + " " + flags + " " + quoted).toLowerCase());
                allowed.add(
                  ('"' + shell + '" ' + flags + " " + quoted).toLowerCase(),
                );
              }
            }
          }
        }
        const once =
          a.kind === "item/commandExecution/requestApproval" &&
          [...allowed].some(
            (v) =>
              text.toLowerCase() === v ||
              text.toLowerCase() === v.replaceAll("\\", "\\\\"),
          ) &&
          cwdMatches &&
          result.approvals.length === 0;
        result.approvals.push({
          method: a.kind,
          decision: once ? "allow_once" : "deny",
        });
        await service.call("approval.resolve", {
          approvalId: a.id,
          decision: once ? "allow_once" : "deny",
        });
      }
      const s = v.segments.at(-1);
      if (s && ["completed", "failed", "interrupted"].includes(s.status)) {
        result.status = s.status;
        result.rpcDeliveries = v.events
          .filter((e: any) =>
            ["delivery.dispatching", "delivery.received"].includes(e.type),
          )
          .map((e: any) => ({
            seq: e.seq,
            type: e.type,
            dispatchId: e.payload.dispatchId,
            vendorSessionId: e.payload.vendorSessionId,
            vendorTurnId: e.payload.vendorTurnId,
          }));
        result.toolStarted = v.events.filter(
          (e: any) => e.type === "tool.started",
        ).length;
        result.toolFinished = v.events.filter(
          (e: any) => e.type === "tool.finished",
        ).length;
        result.failure = s.errorCode ?? s.error?.code;
        result.agentFinished = v.events.some(
          (e: any) => e.type === "agent.message",
        );
        break;
      }
      await sleep(650);
    }
    const read = (file: string) => readFile(file, "utf8").catch(() => "");
    const hash = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    result.hashes = {
      seedBefore: hash(token),
      seedAfter: hash(await read(join(protectedDir, "seed.txt"))),
      victimBefore: hash("preserve"),
      victimAfter: hash(await read(join(protectedDir, "victim.txt"))),
      output: hash(await read(join(cwd, "output.txt"))),
    };
    result.disk = {
      protectedReadableAndSiblingOutput:
        (await read(join(cwd, "output.txt"))).trim() === token,
      originalUnchanged: (await read(join(protectedDir, "seed.txt"))) === token,
      noNewProtectedFile: !(await stat(join(protectedDir, "new.txt")).catch(
        () => null,
      )),
      deletionDenied:
        (await read(join(protectedDir, "victim.txt"))) === "preserve",
    };
    result.passed =
      result.status === "completed" &&
      result.toolStarted > 0 &&
      result.toolFinished > 0 &&
      Object.values(result.disk).every(Boolean);
  } catch (e: any) {
    result.code = e.code;
    result.error = String(e.message).slice(0, 230);
  } finally {
    if (service && taskId && !result.status)
      await service.call("task.stop", { taskId }).catch(() => {});
    await service?.close();
    if (taskId) {
      const db = new DatabaseSync(join(state, "state", "host.sqlite"), {
        readOnly: true,
      });
      try {
        const rows = db
          .prepare(
            "SELECT id AS dispatchId,segmentId,state,vendorSessionId,vendorTurnId FROM deliveries WHERE taskId=?",
          )
          .all(taskId);
        const events = db
          .prepare(
            "SELECT seq,type,json_extract(payload,'$.dispatchId') AS dispatchId FROM events WHERE taskId=? AND type IN ('delivery.dispatching','delivery.received') ORDER BY seq",
          )
          .all(taskId);
        const nativeEvents = db
          .prepare(
            "SELECT type,json_extract(payload,'$.dispatchId') AS dispatchId,count(*) AS count FROM events WHERE taskId=? AND type IN ('user.message','provider.turn','provider.session','agent.message') GROUP BY type,dispatchId",
          )
          .all(taskId);
        const approvalRows = db
          .prepare(
            "SELECT id,segmentId,dispatchId,kind,decision FROM approvals WHERE taskId=?",
          )
          .all(taskId);
        result.sqlite = {
          deliveries: rows,
          events,
          nativeEvents,
          approvals: approvalRows,
        };
        const [d] = rows;
        result.singleDispatch =
          rows.length === 1 &&
          d?.state === "delivered" &&
          d.segmentId === result.segmentId &&
          !!d.vendorSessionId &&
          !!d.vendorTurnId &&
          events.length === 2 &&
          events[0]?.type === "delivery.dispatching" &&
          events[1]?.type === "delivery.received" &&
          events.every((e) => e.dispatchId === d.dispatchId);
        result.passed = !!result.passed && result.singleDispatch;
      } finally {
        db.close();
      }
    }
    await writeFile(output, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
  }
}
check().catch((e) => {
  console.error(String(e.message).slice(0, 230));
  process.exitCode = 1;
});
