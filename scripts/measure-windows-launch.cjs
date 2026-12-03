// Run with the installed Electron executable in Node mode. The dedicated Host
// and browser profiles belong only to this benchmark, including on retries.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const { randomUUID } = require("node:crypto");

const root = path.resolve(process.argv[2] || __dirname);
const batch=process.env.GLINT_BENCH_BATCH || '';
assert.match(batch,/^\d{0,2}$/);
const receipt = path.join(root, "receipts", `windows-launch${batch ? '-'+batch : ''}.json`);
const hosts = {
  previous: process.env.GLINT_WINDOWS_BASELINE_EXE || path.join(root, "Baseline-1.0/Glint.exe"),
  current: path.join(root, "Installed/Glint.exe"),
};
const cold = 10, warm = 20;
const result = { machine: os.hostname(), platform: process.platform, arch: process.arch,
  cpu: os.cpus()[0].model, logicalCPUs: os.cpus().length, totalMemory: os.totalmem(),
  method: "Direct process spawn and loopback CDP. Process-to-confirmed-draft includes focus, Input.insertText and readback. Cold stops the dedicated Host, warm retains it; OS caches retained. Versions alternate per round.",
  versions: {}, samples: [], failures: [], summary: {} };

async function waitFor(probe, ms = 45000) {
  const end = Date.now() + ms;
  let last;
  do {
    try { const value = await probe(); if (value) return value; }
    catch (e) { last = e; }
    await sleep(30);
  } while (Date.now() < end);
  throw last || Error("Timed out waiting for the installed application");
}
function cpuTime() {
  return os.cpus().reduce((sum, { times }) => ({
    idle: sum.idle + times.idle,
    total: sum.total + Object.values(times).reduce((a, b) => a + b, 0),
  }), { idle: 0, total: 0 });
}
async function peer(address, protocol) {
  const socket = new WebSocket(address);
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
  let id = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const reply = JSON.parse(data);
    pending.get(reply.id)?.(reply);
  };
  return {
    close: () => socket.close(),
    call(method, params = {}) {
      const key = protocol === "rpc" ? randomUUID() : ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(key); reject(Error(method + " timed out")); }, 45000);
        pending.set(key, msg => {
          clearTimeout(timer); pending.delete(key);
          if (msg.error) reject(Error(method + ": " + msg.error.message));
          else resolve(msg.result);
        });
        socket.send(JSON.stringify({ ...(protocol === "rpc" ? { jsonrpc: "2.0" } : {}), id: key, method, params }));
      });
    },
  };
}
async function stopHost(dir) {
  const lock = path.join(dir, "state/daemon.lock");
  let meta;
  try { meta = JSON.parse(await fs.readFile(lock, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return; throw e; }
  const key = (await fs.readFile(path.join(dir, "state/auth-token"), "utf8")).trim();
  const rpc = await peer("ws://127.0.0.1:" + meta.port + "/rpc", "rpc");
  try {
    const hello = await rpc.call("system.hello", { token: key });
    assert.ok(typeof meta.instanceId === "string" && meta.instanceId.length > 0);
    assert.equal(hello.instanceId, meta.instanceId);
    assert.equal((await rpc.call("system.shutdown", { stopRunningTasks: false })).accepted, true);
  } finally { rpc.close(); }
  await waitFor(() => fs.stat(lock).then(() => false, e => { if (e.code === "ENOENT") return true; throw e; }));
}
async function measure(version, dir, mode, round) {
  const portFile = path.join(dir, "desktop/DevToolsActivePort");
  await fs.rm(portFile, { force: true });
  const env = { ...process.env, GLINT_HOME: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const before = cpuTime(), start = Date.now();
  const app = spawn(hosts[version], ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"], { env, stdio: "ignore" });
  const exited = new Promise((resolve, reject) => { app.once("exit", resolve); app.once("error", reject); });
  exited.catch(() => {});
  let page;
  try {
    const port = await waitFor(async () => (await fs.readFile(portFile, "utf8")).split(/\r?\n/)[0]);
    const target = await waitFor(async () => (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json())
      .find(t => t.type === "page" && t.url.startsWith("file:")));
    page = await peer(target.webSocketDebuggerUrl, "cdp");
    async function evaluate(expression) {
      const v = await page.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (v.exceptionDetails) throw Error(v.exceptionDetails.exception?.description || v.exceptionDetails.text);
      return v.result.value;
    }
    await waitFor(() => evaluate('Boolean(window.glint && document.querySelector("textarea"))'));
    const ready = evaluate('window.glint.rpc("local", "system.ping", {}).then(() => Date.now())');
    ready.catch(() => {});
    const token = randomUUID();
    await evaluate('document.querySelector("textarea").focus()');
    await page.call("Input.insertText", { text: token });
    const confirmed = await evaluate('document.querySelector("textarea").value');
    assert.ok(confirmed.includes(token));
    const inputMs = Date.now() - start;
    const hostMs = await ready - start;
    const paint = await waitFor(() => evaluate('performance.getEntriesByName("first-contentful-paint")[0]?.startTime + performance.timeOrigin'));
    const after = cpuTime();
    return { version, mode, round, inputMs, firstPaintMs: Math.round(paint - start), hostMs,
      systemBusyPercent: Number((100 * (1 - (after.idle - before.idle) / Math.max(1, after.total - before.total))).toFixed(1)),
      freeMemory: os.freemem() };
  } finally {
    page?.close();
    if (app.exitCode === null && app.signalCode === null) app.kill();
    await Promise.race([exited, sleep(6000).then(() => { if (app.exitCode === null && app.signalCode === null) throw Error("Owned desktop did not exit"); })]);
  }
}
async function save() {
  await fs.writeFile(receipt + ".tmp", JSON.stringify(result, null, 2) + "\n");
  await fs.rename(receipt + ".tmp", receipt);
}
async function run() {
  assert.equal(process.platform, "win32");
  await fs.mkdir(path.dirname(receipt), { recursive: true });
  const dirs = {};
  try {
    for (const [v, exe] of Object.entries(hosts)) {
      const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(exe), "resources/runtime/manifest.json")));
      assert.equal(manifest.version, v === "previous" ? process.env.GLINT_BASELINE_VERSION || "1.0.0" : process.env.GLINT_ACCEPTANCE_VERSION || "1.1.0");
      result.versions[v] = { path: exe, version: manifest.version, build: manifest.buildId };
      dirs[v] = await fs.mkdtemp(path.join(os.tmpdir(), "Glint-Benchmark-" + v + "-"));
    }
    for (const [mode, count] of [["cold", cold], ["warm", warm]]) {
      for (let i = 0; i < count; i++) {
        for (const v of (i % 2 ? ["current", "previous"] : ["previous", "current"])) {
          try { result.samples.push(await measure(v, dirs[v], mode, i + 1)); }
          catch (e) { result.failures.push({ version: v, mode, round: i + 1, error: e.message }); }
          if (mode === "cold" && i < count - 1) await stopHost(dirs[v]);
          await save();
        }
      }
    }
    for (const v of Object.keys(dirs)) {
      result.summary[v] = {};
      for (const mode of ["cold", "warm"]) {
        const rows = result.samples.filter(s => s.mode === mode && s.version === v);
        result.summary[v][mode] = Object.fromEntries(["inputMs", "firstPaintMs", "hostMs", "systemBusyPercent"].map(k => {
          const values = rows.map(s => s[k]).sort((a,b) => a-b);
          return [k, { count: values.length, p50: values[Math.ceil(values.length * .5) - 1], p95: values[Math.ceil(values.length * .95) - 1], max: values.at(-1) }];
        }));
      }
    }
    result.completed = result.samples.length === 2 * (cold + warm) && result.failures.length === 0;
    if (!result.completed) process.exitCode = 1;
  } finally {
    for (const dir of Object.values(dirs)) {
      await stopHost(dir);
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    await save();
  }
}
run().catch(async e => {
  result.error = e.message; process.exitCode = 1;
  await fs.mkdir(path.dirname(receipt), { recursive: true }); await save();
}).then(() => process.exit(process.exitCode || 0));
