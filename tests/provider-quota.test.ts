import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { antigravityQuota, cachedQuota, codexQuota } from "../packages/daemon/src/providers/quota.ts";

const at = "2030-01-01T00:00:00.000Z";

test("Codex keeps the provider's actual durations, reset instants, and zero balances", () => {
  const snapshot = codexQuota({
    rateLimits: { limitId: "other", primary: { usedPercent: 35 } },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Date.parse(at) / 1000 },
        secondary: { usedPercent: 100, windowDurationMins: 10080 },
        individualLimit: { remainingPercent: 0.5 },
        credits: { balance: 100 },
      },
    },
  });
  assert.equal(snapshot?.remainingQuota, 0);
  assert.deepEqual(snapshot?.quotaWindows, [
    { remainingPercent: 88, durationMinutes: 300, resetsAt: at },
    { remainingPercent: 0, durationMinutes: 10080 },
    { remainingPercent: 0.5, group: "individual" },
  ]);
  assert.deepEqual(codexQuota({ rateLimits: { primary: { usedPercent: 0, resetsAt: Infinity } } })?.quotaWindows,
    [{ remainingPercent: 100 }]);
  assert.equal(codexQuota({ rateLimits: { limitId: "other", primary: { usedPercent: 3 } } }), undefined);
  for (const usedPercent of [undefined, -1, 101, "20", null, NaN, Infinity])
    assert.equal(codexQuota({ rateLimits: { primary: { usedPercent } } }), undefined);
});

test("Antigravity preserves distinct model pools without forwarding arbitrary account metadata", () => {
  const response = { status: "SUCCESS", command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [
      { window: "weekly", remaining_fraction: 0.45, reset_time: at },
      { window: "5h", remaining_fraction: 1 },
    ] },
    { name: "Claude and GPT models", buckets: [
      { window: "weekly", remaining_fraction: 0.1 },
      { window: "5h", remaining_fraction: null },
    ] },
    { name: "private", buckets: [
      { window: "invalid", remaining_fraction: 0, reset_time: "invalid" },
      { remaining_fraction: -0.2 }, { remaining_fraction: "0.2" }, { remaining_fraction: 1.2 },
    ] },
  ] } } };
  const quota = antigravityQuota(response);
  assert.deepEqual(quota?.quotaWindows, [
    { group: "gemini", remainingPercent: 45, durationMinutes: 10080, resetsAt: at },
    { group: "gemini", remainingPercent: 100, durationMinutes: 300 },
    { group: "claude-gpt", remainingPercent: 10, durationMinutes: 10080 },
    { group: "group-3", remainingPercent: 0 },
  ]);
  assert.equal(quota?.remainingQuota, 0);
  assert.equal(antigravityQuota({ ...response, status: "FAILURE" }), undefined);
  assert.deepEqual(cachedQuota({ ...quota, authState: "ready" }), quota);
  assert.deepEqual(cachedQuota({ ...quota, authState: "needs_login" }), {});
});

test("catalogue upgrades preserve older percentages without inventing a quota period", () => {
  const legacy = { remainingQuota: 12, quotaCheckedAt: at };
  assert.deepEqual(cachedQuota({ authState: "ready", ...legacy }), legacy);
  assert.deepEqual(cachedQuota({ authState: "ready", ...legacy, quotaWindows: [{ remainingPercent: -1 }] }), {});
  assert.deepEqual(cachedQuota({ authState: "ready", ...legacy, quotaWindows: [
    { group: "private", remainingPercent: 20, arbitrary: "untrusted" },
  ] }), { quotaCheckedAt: at, remainingQuota: 20, quotaWindows: [{ remainingPercent: 20 }] });
});

test("a quota refresh is read-only, coalesced, and never shows the previous account's limits after sign-out", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "glint-quota-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 8 }));
  const source = join(dataDir, "fixture.cjs");
  const launch = join(dataDir, process.platform === "win32" ? "codex.cmd" : "codex");
  await writeFile(source, `
    const fs = require("node:fs");
    if (process.argv.includes("--version")) console.log("1.2.3");
    else require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line);
      fs.appendFileSync(__filename + ".calls", method + "\\n");
      if (id === undefined) return;
      const result = method === "account/read" ? {account: fs.existsSync(__filename + ".expired") ? null : {type:"chatgpt"}} :
        method === "model/list" ? {data:[{model:"test"}]} :
        method === "account/rateLimits/read" ? { rateLimits: { primary: { usedPercent: 33, windowDurationMins: 300 } } } : {};
      console.log(JSON.stringify({id,result}));
    });`);
  await writeFile(launch, process.platform === "win32"
    ? '@node "%~dp0fixture.cjs" %*\r\n' : '#!/bin/sh\nexec "' + process.execPath + '" "' + source + '" "$@"\n', { mode: 0o700 });
  const options = { dataDir, onCatalogChanged() {} };
  const adapter = createAdapters(options);
  const query = { providerId: "codex", forceRefresh: true };
  await adapter.call("provider.setBinaryPath", { providerId: "codex", customPath: launch });
  const refresh = () => adapter.call("provider.listModels", query);
  await Promise.all([refresh(), refresh()]);
  const list = async () => {
    const result = await createAdapters(options).call("provider.list", { providerId: "codex", cachedOnly: true });
    assert.ok(result && "providers" in result);
    return result.providers[0];
  };
  const calls = (await readFile(source + ".calls", "utf8")).trim().split("\n");
  assert.equal(calls.filter(m => m === "account/rateLimits/read").length, 1);
  assert.equal(calls.some(m => /^(thread|turn)\//.test(m)), false);
  assert.deepEqual((await list()).quotaWindows, [{ remainingPercent: 67, durationMinutes: 300 }]);
  await writeFile(source + ".expired", "");
  await assert.rejects(refresh(), { code: "ERR_PROVIDER_AUTH_REQUIRED" });
  const next = await list();
  assert.equal(next.authState, "needs_login");
  assert.equal(next.quotaWindows, undefined);
  assert.equal(next.remainingQuota, undefined);
});
