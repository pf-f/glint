// Offline exercise of the remote acceptance rules using the real Host task store.
// The receiver implements the fixture protocol locally and makes no provider calls.
import { tsImport } from "tsx/esm/api";
import { execFileSync } from "node:child_process";
import { mkdir, realpath, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import {
  directions,
  providers,
  fixtureCommands,
  relayAcceptance,
  awaitModelEligibility,
} from "./relay-acceptance.mjs";
export async function checkOfflineRelay(root) {
  const { createTaskService } = await tsImport(
    "../packages/daemon/src/tasks/service.ts",
    import.meta.url,
  );
  async function createDirectory(name, files) {
    const dir = join(root, name);
    await mkdir(dir, { mode: 0o700 });
    for (const [name, body] of Object.entries(files))
      await writeFile(join(dir, name), body, { flag: "wx" });
    return realpath(dir);
  }
  const simulatedHistories = new Map();
  const service = createTaskService({
    dataDir: join(root, "host"),
    adapter: {
      async open(config, hooks) {
        const identity = config.vendorSessionId || config.segmentId;
        return {
          vendorSessionId: identity,
          loadSession: true,
          async send(prompt) {
            const commands = fixtureCommands(config.cwd);
            const command = prompt.trim().split("\n").at(-1);
            const operation = Object.keys(commands).find(
              (k) => commands[k] === command,
            );
            const word =
              [...prompt.matchAll(/review-[\da-f-]{36}/g)].at(-1)?.[0] || simulatedHistories.get(identity) || "";
            if (word) simulatedHistories.set(identity, word);
            if (!operation) {
              assert.match(prompt, /^Use columns sample_id/);
              return {
                status: "completed",
                text: "Acknowledged " + word,
                vendorSessionId: identity,
              };
            }
            const request = (cmd) =>
              config.providerId === "codex"
                ? {
                    id: randomUUID(),
                    method: "item/commandExecution/requestApproval",
                    detail: {
                      cwd: config.cwd,
                      command: ["/usr/bin/bash", "-lc", cmd],
                    },
                  }
                : {
                    id: randomUUID(),
                    method: "session/request_permission",
                    detail: {
                      toolCall: {
                        kind: "execute",
                        toolCallId: randomUUID(),
                        title: cmd,
                        status: "pending",
                        locations: [],
                        ...(config.providerId === "opencode"
                          ? {}
                          : { name: "run_command" }),
                        rawInput:
                          config.providerId === "opencode"
                            ? { command: cmd }
                            : { CommandLine: cmd },
                      },
                    },
                  };
            assert.equal(
              await hooks.onApproval(request(command + "; false")),
              "deny",
            );
            assert.equal(
              await hooks.onApproval(request(command)),
              "allow_once",
            );
            // Execute only a known fixture command generated from this task's dedicated directory.
            execFileSync("/bin/sh", ["-c", commands[operation]], {
              cwd: config.cwd,
              stdio: "pipe",
            });
            return {
              status: "completed",
              vendorSessionId: identity,
              text:
                operation === "readBack"
                  ? JSON.stringify({
                      count_file: "counts.tsv",
                      report_file: "report.md",
                      total_rows: 4,
                      unique_ids: 3,
                      duplicated_id: "S02",
                      review_word: word,
                    })
                  : "Completed " + word,
            };
          },
          async close() {},
          async interrupt() {},
        };
      },
    },
  });
  const diagnostics = Object.fromEntries(
    providers.map((p) => [p, { passed: true, modelId: "offline-test" }]),
  );
  const engine = relayAcceptance({
    createDirectory,
    readFile,
    result: { diagnostics },
    rpc: (m, p) => service.call(m, m === "task.open" ? { ...p, limit: 3 } : p),
    time: 12000,
  });
  try {
    for (const p of providers) {
      const r = await engine.starter(p);
      assert.ok(r.passed, p + JSON.stringify(r));
      assert.deepEqual(r.approvals, { allowed: 1, denied: 1, persisted: 2 });
    }
    const waiting = [];
    let now = 0,
      probes = 0;
    const missing = { passed: false, reason: "NATIVE_LOGIN_REQUIRED" },
      eligible = { passed: true, modelId: "offline-test" };
    const authorized = await awaitModelEligibility({
      provider: "antigravity",
      initial: missing,
      seconds: 30,
      probe: async () => (++probes === 2 ? eligible : missing),
      progress: async (s) => waiting.push(s.state),
      now: () => now,
      pause: async (ms) => {
        now += ms;
      },
    });
    assert.deepEqual(authorized, eligible);
    assert.equal(probes, 2);
    assert.equal(waiting.at(-1), "native_model_ready");
    let clock = 0;
    await assert.rejects(
      awaitModelEligibility({
        provider: "antigravity",
        initial: missing,
        seconds: 2,
        probe: async () => missing,
        progress: async () => {},
        now: () => clock,
        pause: async (ms) => {
          clock += ms;
        },
      }),
      /VERIFY_LOGIN_WAIT_TIMEOUT/,
    );
    for (const [direction, order] of Object.entries(directions)) {
      const c = await engine.chain(order);
      assert.ok(c.passed, direction + JSON.stringify(c));
      assert.deepEqual(
        c.turns.map((t) => t.provider),
        [order[0], ...order, order[0]],
      );
      assert.equal(c.handoffs.length, 3);
      assert.equal(c.turns.length, 5);
      assert.ok(c.turns.every((t) => t.deliveries === 1));
      assert.equal(
        c.turns.reduce((n, t) => n + t.approvals.persisted, 0),
        8,
      );
    }
    for (const order of [["codex", "opencode"], ["opencode", "codex"]]) {
      const c = await engine.chain(order);
      assert.ok(c.passed, JSON.stringify(c));
      assert.ok(c.nativeBranchResumed);
      assert.deepEqual(c.turns.map(t => t.provider), [order[0], order[0], order[1], order[1], order[0]]);
      assert.equal(c.handoffs.length, 2);
    }
    const captured = [];
    const stopped = await relayAcceptance({
      result: { diagnostics },
      createDirectory: (name, files) =>
        createDirectory(name + "-timeout", files),
      readFile,
      rpc: (m, p) => service.call(m, p),
      time: 12000,
      onProgress: async (rec) => captured.push(structuredClone(rec)),
      ensureProvider: async (id) => {
        if (id === "antigravity") throw Error("VERIFY_LOGIN_WAIT_TIMEOUT");
        return eligible;
      },
    }).chain(directions.forward);
    assert.equal(stopped.passed, false);
    assert.equal(stopped.reason, "VERIFY_LOGIN_WAIT_TIMEOUT");
    assert.equal(stopped.turns.length, 2);
    assert.ok(stopped.taskId);
    const beforeLogin = await service.call("task.open", {
      taskId: stopped.taskId,
    });
    assert.equal(beforeLogin.segments.length, 1);
    assert.equal(beforeLogin.handoffs.length, 0);
    assert.deepEqual(captured.at(-1), stopped);
  } finally {
    service.close();
  }
}
