// Keep vendor environment values out of Docker argv, inspect metadata and disk.
// Python reads exactly one line so a buffered read never consumes the first RPC.
export const containerEntry = `import json, os, sys
line = bytearray()
while len(line) < 1024*1024:
    c = os.read(0, 1)
    if c == b'\\n': break
    if not c: raise SystemExit(125)
    line += c
else: raise SystemExit(125)
env = json.loads(line)
os.execve(sys.argv[1], sys.argv[1:], env)`;

// This monitor owns only the new container ID in its private directory. Its
// stdin belongs solely to the launcher. EOF also occurs on launcher SIGKILL.
const monitor = `
const fs = require("node:fs");
const cp = require("node:child_process");
const path = require("node:path");
const [docker, endpoint, dir, name] = process.argv.slice(1);
const globalArgs = ["--host", endpoint, "--config", dir];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
process.stdin.resume();
process.stdin.once("end", async () => {
  for (let n = 0; n < 16; n++) {
    let id = "";
    try {
      id = fs.readFileSync(path.join(dir, "cid"), "utf8").trim();
    } catch {}
    if (/^[0-9a-f]{64}$/.test(id)) {
      const label = cp.spawnSync(
        docker,
        [
          ...globalArgs,
          "inspect",
          "--format",
          '{{ index .Config.Labels "io.glint.lock" }}',
          id,
        ],
        { encoding: "utf8", timeout: 5000 },
      );
      if (label.status === 0 && label.stdout.trim() === name) {
        cp.spawnSync(docker, [...globalArgs, "rm", "--force", id], {
          timeout: 10000,
          stdio: "ignore",
        });
      }
      break;
    }
    await pause(150);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
`;

export const linuxContainerWorker = `
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const spec = JSON.parse(process.argv[1]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "glint-oci-client-"));
const clientEnv = { PATH: "/usr/bin:/bin", HOME: dir };
const watch = cp.spawn(
  process.execPath,
  ["-e", ${JSON.stringify(monitor)}, spec.docker, spec.endpoint, dir, spec.name],
  { stdio: ["pipe", "ignore", "ignore"], detached: true, env: clientEnv },
);
watch.stdin.on("error", () => {});
const cli = cp.spawn(
  spec.docker,
  [
    "--host",
    spec.endpoint,
    "--config",
    dir,
    "run",
    "--cidfile",
    path.join(dir, "cid"),
    ...spec.args,
  ],
  { env: clientEnv, stdio: ["pipe", "inherit", "inherit"] },
);
const env = {};
for (const k of spec.keys)
  if (process.env[k] !== undefined) env[k] = process.env[k];
Object.assign(env, spec.fixedEnv);
cli.stdin.on("error", () => {});
cli.stdin.write(JSON.stringify(env) + "\\n");
process.stdin.pipe(cli.stdin);
let grace;
process.stdin.on("end", () => {
  grace = setTimeout(() => watch.stdin.end(), 2000);
  grace.unref();
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
  process.on(sig, () => {
    watch.stdin.end();
    cli.kill(sig);
  });
cli.on("error", () => {
  watch.stdin.end();
  process.exitCode = 125;
});
cli.on("close", (code) => {
  clearTimeout(grace);
  process.stdin.unpipe(cli.stdin);
  process.stdin.pause();
  watch.stdin.end();
  process.exitCode = code ?? 125;
});
`;
