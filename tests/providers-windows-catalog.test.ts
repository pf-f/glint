import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";

test("Windows catalog cleanup waits for a short-lived CLI helper to release its working directory",
  { skip: process.platform !== "win32" }, async () => {
    const root = await mkdtemp(join(tmpdir(), "glint-qa-catalog-"));
    const cli = join(root, "agy.cmd");
    const adapter = createAdapters({ dataDir: root });
    try {
      await writeFile(cli, '@node "%~dp0agy.cjs" %*\r\n');
      await writeFile(join(root, "agy.cjs"), [
        'if (process.argv[2] === "--version") console.log("1.0.0");',
        'else {',
        '  const helper = require("node:child_process").spawn(process.execPath,',
        '    ["-e", "setTimeout(() => {}, 500)"],',
        '    { stdio: "ignore", windowsHide: true, detached: true });',
        '  helper.unref();',
        '  console.log("gemini-test\\tTest");',
        '}',
      ].join("\n"));
      await adapter.call("provider.setBinaryPath", { providerId: "antigravity", customPath: cli });
      const catalog = await adapter.call("provider.listModels", {
        providerId: "antigravity", forceRefresh: true,
      });
      assert.ok(catalog && "models" in catalog && "status" in catalog);
      assert.equal(catalog.status, "ready");
      assert.equal(catalog.models[0].id, "gemini-test");
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
