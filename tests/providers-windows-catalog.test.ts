import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";

for (const [label, holdMs, valid] of [
  ["waits for a short-lived CLI helper", 500, true],
  ["preserves the models when a helper outlasts cleanup", 6500, true],
  ["preserves the provider error when a helper outlasts cleanup", 6500, false],
] as const) {
  test(`Windows Antigravity catalog ${label}`,
    { skip: process.platform !== "win32" }, async () => {
      const root = await mkdtemp(join(tmpdir(), "glint-qa-catalog-"));
      const cli = join(root, "agy.cmd");
      const adapter = createAdapters({ dataDir: root });
      try {
        await writeFile(cli, '@node "%~dp0agy.cjs" %*\r\n');
        await writeFile(join(root, "agy.cjs"), [
          'if (process.argv[2] === "--version") console.log("1.0.0");',
          'else {',
          '  require("node:fs").writeFileSync(__dirname + "/cwd", process.cwd());',
          '  require("node:child_process").spawn(process.execPath,',
          `    ["-e", "setTimeout(() => {}, ${holdMs})"],`,
          '    { stdio: "ignore", windowsHide: true, detached: true }).unref();',
          valid ? '  console.log("gemini-test\\tTest");' : '',
          '}',
        ].join("\n"));
        await adapter.call("provider.setBinaryPath", { providerId: "antigravity", customPath: cli });
        const pending = adapter.call("provider.listModels", {
          providerId: "antigravity", forceRefresh: true,
        });
        if (valid) {
          const catalog = await pending;
          assert.ok(catalog && "models" in catalog && "status" in catalog);
          assert.equal(catalog.status, "ready");
          assert.equal(catalog.models[0].id, "gemini-test");
        } else {
          await assert.rejects(pending, { code: "ERR_MODEL_UNAVAILABLE" });
        }
        const cwd = await readFile(join(root, "cwd"), "utf8");
        const deadline = Date.now() + 15000;
        while (existsSync(cwd) && Date.now() < deadline) await delay(100);
        assert.equal(existsSync(cwd), false);
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    });
}
