// Run with the installed Electron executable and ELECTRON_RUN_AS_NODE=1.
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

async function main() {
  const windows = process.platform === "win32";
  const resources = windows ? "resources" : "../Resources";
  const runtime = path.join(path.dirname(process.execPath), resources, "runtime");
  const lookup = createRequire(path.join(runtime, "glint-entry.cjs"));
  assert.equal(lookup.resolve("node-pty/package.json"), path.join(runtime, "node_modules/node-pty/package.json"));
  const native = lookup("node-pty");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "glint-installed-pty-"));
  const marker = randomUUID();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  let terminal;
  try {
    terminal = native.spawn(windows ? process.env.ComSpec : "/bin/sh", windows ? ["/d", "/q"] : [], {
      cwd, env, cols: 80, rows: 24,
    });
    const exit = new Promise(resolve => terminal.onExit(resolve));
    terminal.onData(() => {});
    terminal.resize(96, 30);
    terminal.write("echo " + marker + "> observed.txt\r");
    let output;
    for (let i = 0; i < 100; i++) {
      output = await readFile(path.join(cwd, "observed.txt"), "utf8").catch(e => {
        if (e.code !== "ENOENT") throw e;
        return "";
      });
      if (output.trim() === marker) break;
      await sleep(120);
    }
    assert.equal(output.trim(), marker);
    terminal.write("exit\r");
    const status = await Promise.race([exit, sleep(10000, null, { ref: false })]);
    assert.equal(status?.exitCode, 0);
    terminal = null;
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, nativePty: true,
      resized: true, typedCommandProducedFile: true, cleanShellExit: true }));
  } finally {
    terminal?.kill();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
