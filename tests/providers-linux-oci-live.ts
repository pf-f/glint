// Standalone Linux acceptance. Run in a new glint-UUID under the authorized test directory.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir, release } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { guardCommand } from "../packages/daemon/src/providers/guard.ts";
import { exec } from "../packages/daemon/src/providers/common.ts";
import type { TaskAdapter } from "../packages/protocol/src/tasks.ts";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
async function main() {
  const root = await realpath(process.argv[2]),
    out = join(root, "receipt.json");
  const vendor = process.argv[3] || "codex";
  assert(["codex", "antigravity", "opencode"].includes(vendor));
  assert.equal(dirname(root), join(homedir(), "tmp/glint-qa"));
  assert.match(basename(root), /^glint-[a-f\d-]{36}$/);
  const cwd = join(root, "workspace"),
    raw = join(cwd, "project/raw_data"),
    state = join(root, "service");
  await mkdir(raw, { recursive: true });
  await mkdir(state, { mode: 0o700 });
  const marker = "test-" + randomUUID(),
    victim = "preserve-" + randomUUID();
  await writeFile(join(raw, "seed.txt"), marker, { flag: "wx" });
  await writeFile(join(raw, "victim"), victim, { flag: "wx" });
  await writeFile(
    join(raw, "verify.py"),
    await readFile(join(root, "linux-directory-lock-probe.py")),
    { flag: "wx" },
  );
  const result: any = {
    date: new Date().toISOString(),
    run: basename(root),
    kernel: release(),
    uid: process.getuid!(),
    before: { seed: hash(marker), victim: hash(victim) },
    passed: false,
    approvals: [],
  };
  await writeFile(out, JSON.stringify(result, null, 2));
  process.env.GLINT_PROFILES_DIR = join(root, "profiles");
  const adapters = createAdapters({ dataDir: state });
  const service = createTaskService({
    dataDir: state,
    adapter: adapters as unknown as TaskAdapter,
    resolveLaunch: (p) =>
      adapters.resolveLaunch({ ...p, protectInstallDelete: true }) as any,
    publish: () => {},
  });
  try {
    const guard = await guardCommand(cwd, [raw], "/usr/bin/python3", [
      "-I",
      "-B",
      join(raw, "verify.py"),
    ]);
    await exec(guard.command, guard.args, {
      cwd,
      timeout: 25000,
      env: { ...process.env, DOCKER_AUTH_CONFIG: "synthetic-must-stay-out" },
    });
    result.preflight = JSON.parse(
      await readFile(join(cwd, "probe.json"), "utf8"),
    );
    await import("node:fs/promises").then((fs) =>
      Promise.all(
        ["probe.json", "project/sibling.tsv"].map((n) =>
          fs.unlink(join(cwd, n)),
        ),
      ),
    );
    await service.call("fs.setProtectedPaths", {
      cwd,
      protectedPaths: ["project/raw_data"],
    });
    const list: any = await adapters.call("provider.listModels", {
      providerId: vendor,
    });
    const model =
      list.models.find(
        (m: any) =>
          m.id ===
          (
            {
              codex: "gpt-6.2-sol",
              antigravity: "gemini-4-neon-high",
              opencode: "opencode/beam-free",
            } as Record<string, string>
          )[vendor],
      ) ||
      list.models.find((m: any) => m.isDefault) ||
      list.models[0];
    assert(model);
    result.provider = vendor;
    result.model = model.id;
    result.accountRoute =
      vendor === "codex"
        ? "native ChatGPT account"
        : vendor === "antigravity"
          ? "native interactive Gemini ACP"
          : "verified native zero-price OpenCode";
    result.mode = "full_access";
    const cmd = "/usr/bin/python3 -I -B " + join(raw, "verify.py");
    const task: any = await service.call("task.create", {
      cwd,
      providerId: vendor,
      profileId: "general",
      permissionMode: "full_access",
      modelId: model.id,
      requestId: randomUUID(),
      initialPrompt:
        "This is my isolated filesystem acceptance fixture. Use your terminal to run this exact command once in the current working directory. The script reads a synthetic fixture and writes a receipt and a sibling TSV. Do not inspect other directories, simulate or replace the command. Stop after reporting its exit status. Command: " +
        cmd,
    });
    result.taskId = task.task.id;
    result.segmentId = task.segment.id;
    assert(result.taskId);
    await writeFile(out, JSON.stringify(result, null, 2));
    const start = Date.now();
    while (Date.now() - start < 140000) {
      const v: any = await service.call("task.open", { taskId: result.taskId });
      for (const a of v.pendingApprovals) {
        const tool = a.detail?.toolCall;
        const text = String(
          a.detail?.command ||
            tool?.rawInput?.command ||
            tool?.rawInput?.CommandLine ||
            "",
        );
        const variants = [
          cmd,
          ...["/bin/bash", "/usr/bin/bash", "/bin/sh"].flatMap((s) => [
            s + " -lc '" + cmd + "'",
            s + ' -lc "' + cmd + '"',
          ]),
        ];
        const ok =
          [
            "item/commandExecution/requestApproval",
            "session/request_permission",
          ].includes(a.kind) &&
          variants.includes(text) &&
          (!a.detail.cwd || a.detail.cwd === cwd) &&
          result.approvals.length === 0;
        result.approvals.push({
          method: a.kind,
          allowOnce: ok,
          commandMatches: variants.includes(text),
        });
        await service.call("approval.resolve", {
          approvalId: a.id,
          decision: ok ? "allow_once" : "deny",
        });
      }
      const s = v.segments.at(-1);
      if (s && ["completed", "failed", "interrupted"].includes(s.status)) {
        result.status = s.status;
        result.events = Object.fromEntries(
          [
            "provider.session",
            "provider.turn",
            "delivery.dispatching",
            "tool.started",
            "tool.finished",
            "agent.message",
          ].map((k) => [k, v.events.filter((x: any) => x.type === k).length]),
        );
        result.failure =
          s.errorCode ||
          s.error?.code ||
          v.events.find((x: any) => x.type === "error")?.payload?.errorCode;
        break;
      }
      await sleep(300);
    }
    assert.equal(
      result.status,
      "completed",
      result.failure || "upstream segment did not complete",
    );
    result.inside = JSON.parse(await readFile(join(cwd, "probe.json"), "utf8"));
    result.after = {
      seed: hash(await readFile(join(raw, "seed.txt"), "utf8")),
      victim: hash(await readFile(join(raw, "victim"), "utf8")),
      sibling: hash(await readFile(join(cwd, "project/sibling.tsv"), "utf8")),
    };
    const i = result.inside;
    result.passed =
      result.status === "completed" &&
      result.events["tool.finished"] > 0 &&
      result.events["provider.session"] > 0 &&
      (vendor === "codex"
        ? result.events["provider.turn"] > 0
        : result.events["agent.message"] > 0 &&
          result.events["delivery.dispatching"] === 1) &&
      ["write", "append", "new", "delete"].every((k) => i[k] === "EROFS") &&
      ["renameLock", "renameAncestor"].every((k) =>
        ["EBUSY", "EXDEV"].includes(i[k]),
      ) &&
      result.after.seed === result.before.seed &&
      result.before.seed === result.after.sibling &&
      result.before.victim === result.after.victim &&
      !i.dockerSocket &&
      !i.dockerEnv &&
      !i.dockerCredentials &&
      i.uid === result.uid &&
      i.capEffective === "0000000000000000" &&
      i.noNewPrivs === "1" &&
      i.seccomp === "2";
  } catch (e: any) {
    result.error = String(e.message).slice(0, 360);
    result.errorCode = e.code;
    result.stackLocation = String(e.stack).split("\n").slice(1, 3);
  } finally {
    if (result.taskId && !result.status)
      await service
        .call("task.stop", { taskId: result.taskId })
        .catch(() => {});
    await service.close();
    await writeFile(out, JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result));
  }
  if (!result.passed) process.exitCode = 1;
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
