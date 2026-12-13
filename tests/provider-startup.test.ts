import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { negotiateAcp } from "../packages/daemon/src/providers/session-acp.ts";
import { session } from "../packages/daemon/src/providers/session.ts";

type Provider = "antigravity" | "opencode";
type Call = { method: string; timeout?: number };

function localAcp(providerId: Provider, resume: boolean, advance: (ms: number) => void, failAt?: string) {
  const modelId = providerId === "opencode" ? "opencode/fixture-free" : "fixture";
  const calls: Call[] = [];
  const stages: string[] = [];
  const rpc: Parameters<typeof negotiateAcp>[0] = {
    async call(method, params, timeout) {
      calls.push({ method, timeout });
      if (method === failAt)
        throw Object.assign(new Error("fixture timeout"), { code: "ERR_PROVIDER_TIMEOUT", delivery: "unknown" });
      if (method === "initialize") {
        advance(31_000);
        return { protocolVersion: 1, agentInfo: { name: providerId }, agentCapabilities: { loadSession: true } };
      }
      if (method === "session/new" || method === "session/load") {
        advance(52_000);
        assert.equal(params.sessionId, resume ? "existing" : undefined);
        return {
          ...(resume ? {} : { sessionId: "created" }),
          models: { currentModelId: "other", availableModels: [{ modelId }] },
        };
      }
      if (method === "session/set_model") {
        assert.equal(params.modelId, modelId);
        return { modelId };
      }
      assert.fail("Unexpected startup call " + method);
    },
  };
  const start = () => negotiateAcp(
    rpc, { providerId, modelId, cwd: tmpdir(), vendorSessionId: resume ? "existing" : undefined },
    { onStartupStage: stage => stages.push(stage) }, false, { name: "test" }, [],
    new Set([modelId]), undefined, undefined, () => false,
  );
  return { calls, stages, start };
}

for (const provider of ["antigravity", "opencode"] as const) {
  test(provider + " shares one 90s ACP startup budget across initialize, session and model selection", async t => {
    let now = 1_000;
    t.mock.method(performance, "now", () => now);
    for (const resume of [false, true]) {
      const f = localAcp(provider, resume, ms => { now += ms; });
      const route = await f.start();
      assert.equal(route.vendorSessionId, resume ? "existing" : "created");
      assert.deepEqual(f.stages, ["initialize", "session", "model"]);
      assert.deepEqual(f.calls, [
        { method: "initialize", timeout: 90_000 },
        { method: resume ? "session/load" : "session/new", timeout: 59_000 },
        { method: "session/set_model", timeout: 7_000 },
      ]);
      // Reconfirming the model for a later turn must not use the expired
      // startup deadline, even when the open session has been idle.
      now += 100_000;
      await route.pinAcpModel?.();
      assert.deepEqual(f.calls.at(-1), { method: "session/set_model", timeout: 90_000 });
    }
  });

  test(provider + " does not begin another ACP call after the shared deadline", async t => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const f = localAcp(provider, true, () => { now += 45_000; });
    await assert.rejects(f.start(), { code: "ERR_PROVIDER_STARTUP_TIMEOUT", delivery: "not_sent" });
    assert.deepEqual(f.calls.map(call => call.method), ["initialize", "session/load"]);
  });

  test(provider + " classifies a timeout at any ACP startup step as not sent", async () => {
    for (const method of ["initialize", "session/new", "session/load", "session/set_model"]) {
      const f = localAcp(provider, method === "session/load", () => {}, method);
      await assert.rejects(f.start(), { code: "ERR_PROVIDER_STARTUP_TIMEOUT", delivery: "not_sent" });
      assert.equal(f.calls.at(-1)?.method, method);
      assert.equal(f.calls.filter(call => call.method === method).length, 1);
      assert.ok(!f.calls.some(call => call.method === "session/prompt"));
    }
  });
}

test("aborting an ACP child stuck in initialize closes it before any session or prompt", { timeout: 12_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "glint-startup-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  // The real session launcher passes "acp" as argv[1]. Point it at Node and
  // provide only this local script. Its watchdog bounds cleanup on regressions.
  await writeFile(join(cwd, "acp"), `
    const fs = require("node:fs");
    setTimeout(() => process.exit(2), 6000);
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { method } = JSON.parse(line);
      fs.appendFileSync("calls", method + "\\n");
      fs.writeFileSync("pid", String(process.pid));
    });
  `);
  const controller = new AbortController();
  const events: string[] = [];
  const opened = session(cwd, {
    cwd, binaryPath: process.execPath, providerId: "antigravity", permissionMode: "workspace_auto", modelId: "fixture",
  }, { signal: controller.signal, onEvent: event => events.push(event.type) })
    .then(async handle => { await handle.close(); return undefined; }, error => error);
  let pid = 0;
  for (let i = 0; i < 250 && !pid; i++) {
    await delay(20);
    pid = Number(await readFile(join(cwd, "pid"), "utf8").catch(() => ""));
  }
  const start = performance.now();
  controller.abort();
  const error = await opened;
  assert.ok(pid > 0, "local ACP process did not receive initialize");
  assert.equal(error?.code, "ERR_CANCELLED");
  assert.equal(error?.delivery, "not_sent");
  assert.ok(performance.now() - start < 3000, "cancellation waited for the child watchdog");
  assert.equal(await readFile(join(cwd, "calls"), "utf8"), "initialize\n");
  assert.deepEqual(events, []);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
