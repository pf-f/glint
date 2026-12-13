import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";

test("Antigravity keeps native model families and restores verified readiness from disk", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "glint-catalog-state-"));
  const windows = process.platform === "win32";
  const script = join(dataDir, "agy.cjs");
  const launch = join(dataDir, windows ? "agy.cmd" : "agy");
  try {
    await writeFile(script, `
      const cmd = process.argv[2];
      if (cmd === "models") console.log("claude-example\\tClaude Example\\ngemini-example\\tGemini Example");
      else if (cmd === "usage") console.log(JSON.stringify({
        status: "SUCCESS", command: { name: "usage", data: { groups: [{ buckets: [{ remaining_fraction: 0.8 }, { remaining_fraction: 0.43 }] }] } },
      }));
      else if (cmd === "--version") console.log("1.2.3");
    `);
    await writeFile(launch, windows
      ? '@node "%~dp0agy.cjs" %*\r\n'
      : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n', { mode: 0o700 });
    const first = createAdapters({ dataDir });
    await first.call("provider.setBinaryPath", { providerId: "antigravity", customPath: launch });
    const catalog = await first.call("provider.listModels", { providerId: "antigravity" });
    assert.ok(catalog && "models" in catalog);
    assert.deepEqual(catalog.models.map((model: { id: string }) => model.id), ["claude-example", "gemini-example"]);
    const restarted = createAdapters({ dataDir });
    const found = await restarted.call("provider.list", { providerId: "antigravity", cachedOnly: true });
    assert.ok(found && "providers" in found);
    assert.equal(found.providers[0].authState, "ready");
    assert.equal(found.providers[0].remainingQuota, 43);
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("catalogue retries one transient sign-in or network failure and distinguishes persistent auth", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "glint-catalog-auth-"));
  const windows = process.platform === "win32";
  const script = join(dataDir, "agy.cjs");
  const launch = join(dataDir, windows ? "agy.cmd" : "agy");
  try {
    await writeFile(script, `
      const fs = require("node:fs");
      const marker = __filename + ".marker";
      if (process.argv[2] === "--version") console.log("1.0.1");
      else if (process.argv[2] === "models") {
        if (fs.existsSync(__filename + ".offline")) {
          fs.unlinkSync(__filename + ".offline");
          console.error("Fetching available models...\\nError: timed out waiting for available models");
          process.exit(1);
        }
        if (fs.existsSync(marker) && !fs.existsSync(__filename + ".signed-out"))
          console.log("gemini-example\\tGemini");
        else {
          fs.writeFileSync(marker, "");
          console.error("Fetching available models...\\nError: Please sign in to view available models.");
          process.exit(1);
        }
      } else process.exit(2);
    `);
    await writeFile(launch, windows ? '@node "%~dp0agy.cjs" %*\r\n'
      : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n', { mode: 0o700 });
    const host = createAdapters({ dataDir });
    const p = { providerId: "antigravity" };
    await host.call("provider.setBinaryPath", { ...p, customPath: launch });
    const list = await host.call("provider.listModels", p);
    assert.ok(list && "models" in list && list.models.length === 1);
    const status = async () => {
      const result = await host.call("provider.list", { ...p, cachedOnly: true });
      assert.ok(result && "providers" in result);
      return result.providers[0].authState;
    };
    assert.equal(await status(), "ready");
    await writeFile(script + ".offline", "");
    const refreshed = await host.call("provider.listModels", { ...p, forceRefresh: true });
    assert.ok(refreshed && "models" in refreshed && refreshed.models.length === 1);
    assert.equal(await status(), "ready");
    await writeFile(script + ".signed-out", "");
    await assert.rejects(host.call("provider.listModels", { ...p, forceRefresh: true }), { code: "ERR_PROVIDER_AUTH_REQUIRED" });
    assert.equal(await status(), "needs_login");
    await rm(script + ".signed-out");
    await host.call("provider.listModels", { ...p, preferCached: true });
    assert.equal(await status(), "ready");
  } finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }); }
});

test("catalogue subscribers see a settled result and a manual refresh cannot disappear into a cache hit", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "glint-catalog-refresh-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const windows = process.platform === "win32";
  const script = join(dataDir, "agy.cjs");
  const launch = join(dataDir, windows ? "agy.cmd" : "agy");
  const output = join(dataDir, "models.txt");
  await writeFile(script, `
    if (process.argv[2] === "--version") console.log("1.0.1");
    else if (process.argv[2] === "models") {
      const id = require("node:fs").readFileSync(${JSON.stringify(output)}, "utf8");
      console.log(id + "\\tResult");
    } else process.exit(2);
  `);
  await writeFile(launch, windows ? '@node "%~dp0agy.cjs" %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n', { mode: 0o700 });
  const query = { providerId: "antigravity" };
  const notifications: Promise<string>[] = [];
  const host = createAdapters({
    dataDir,
    onCatalogChanged: () => {
      notifications.push(host.call("provider.listModels", { ...query, cachedOnly: true }).then(row => {
        assert.ok(row && "status" in row);
        return row.status;
      }));
    },
  });
  await writeFile(output, "old");
  await host.call("provider.setBinaryPath", { ...query, customPath: launch });
  await host.call("provider.listModels", query);
  assert.deepEqual(await Promise.all(notifications), ["ready"]);
  await writeFile(output, "new");
  const [, updated] = await Promise.all([
    host.call("provider.listModels", query),
    host.call("provider.listModels", { ...query, forceRefresh: true }),
  ]);
  assert.ok(updated && "models" in updated);
  assert.equal(updated.models[0].id, "new");
  assert.deepEqual(await Promise.all(notifications), ["ready", "ready"]);
  await writeFile(output, "");
  await assert.rejects(host.call("provider.listModels", { ...query, forceRefresh: true }), { code: "ERR_MODEL_UNAVAILABLE" });
  assert.deepEqual(await Promise.all(notifications), ["ready", "ready", "error"]);
});
