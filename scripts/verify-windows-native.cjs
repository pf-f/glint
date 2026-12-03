const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { setTimeout: sleep } = require("node:timers/promises");

async function check() {
  assert.equal(process.platform, "win32");
  const runtime = path.join(path.dirname(process.execPath), "resources", "runtime");
  const lookup = createRequire(path.join(runtime, "glint-entry.cjs"));
  const native = lookup("node-pty");
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "Glint-PTY-"));
  const marker = crypto.randomUUID();
  let terminal, exited;
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    terminal = native.spawn(process.env.ComSpec || "cmd.exe", ["/d", "/q"], {
      cwd: folder, cols: 90, rows: 22, env,
    });
    exited = new Promise((resolve) => terminal.onExit(({ exitCode }) => resolve(exitCode)));
    terminal.onData(() => {});
    terminal.resize(94, 23);
    terminal.write("echo " + marker + "> glint-pty.txt\r");
    let content;
    for (let attempt = 0; attempt < 90; attempt++) {
      try { content = (await fs.readFile(path.join(folder, "glint-pty.txt"), "utf8")).trim(); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      if (content === marker) break;
      await sleep(100);
    }
    assert.equal(content, marker);
    terminal.write("exit\r");
    assert.equal(await Promise.race([exited, sleep(5000, "timeout", {ref:false})]), 0);
    terminal = undefined;
    return { passed: true, platform: process.platform, arch: process.arch,
      electron: process.versions.electron, resize: true, typedCommandFileVerified: true, exited: true };
  } finally {
    if (terminal) {
      terminal.kill();
      await Promise.race([exited, sleep(2500, undefined, {ref:false})]);
    }
    await fs.rm(folder, { recursive: true, force: true });
  }
}

function report(result) {
  process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(result.passed ? 0 : 1));
}
check().then(report).catch(error => report({
  passed: false,
  platform: process.platform,
  error: String(error.message).slice(0, 350),
}));
