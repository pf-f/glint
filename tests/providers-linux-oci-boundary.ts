import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { homedir, release } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { guardCommand } from "../packages/daemon/src/providers/guard.ts";
import { exec } from "../packages/daemon/src/providers/common.ts";

async function main() {
  const root = await realpath(process.argv[2]);
  assert.equal(dirname(root), join(homedir(), "tmp/glint-qa"));
  assert.match(basename(root), /^glint-[\da-f-]{36}$/);
  const work = join(root, "workspace"),
    raw = join(work, "raw"),
    envRoot = join(root, "environment");
  await mkdir(raw, { recursive: true });
  await writeFile(join(raw, "data"), "input", { flag: "wx" });
  await exec("/usr/bin/python3", ["-m", "venv", "--without-pip", envRoot], {
    timeout: 30000,
  });
  const python = join(envRoot, "bin/python");
  const inspect =
    "import json,sys,pathlib; p=pathlib.Path('raw/data'); data=p.read_text(); pathlib.Path('result.tsv').write_text(data); print(json.dumps([sys.executable,sys.prefix,data]))";
  const context = { executionEnv: { prefix: envRoot, pythonPath: python } };
  const launch = await guardCommand(
    work,
    [raw],
    python,
    ["-I", "-B", "-c", inspect],
    context,
  );
  const check = await exec(launch.command, launch.args, {
    cwd: work,
    timeout: 30000,
  });
  const [executable, prefix, read] = JSON.parse(check.stdout);
  assert.equal(executable, python);
  assert.equal(prefix, envRoot);
  assert.equal(read, "input");
  const long = await guardCommand(work, [raw], "/usr/bin/python3", [
    "-I",
    "-B",
    "-c",
    "import subprocess,sys,time,pathlib; c=subprocess.Popen([sys.executable,'-I','-c','import time;time.sleep(120)']);pathlib.Path('ready').write_text(str(c.pid));time.sleep(120)",
  ]);
  const spec = JSON.parse(long.args.at(-1)!);
  assert.match(spec.name, /^glint-lock-[\da-f-]{36}$/);
  const proc = spawn(long.command, long.args, {
    cwd: work,
    stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    for (
      let i = 0;
      i < 100 && !(await stat(join(work, "ready")).catch(() => null));
      i++
    )
      await sleep(100);
    assert(Number(await readFile(join(work, "ready"), "utf8")) > 1);
    const inspectArgs = [
      "--host",
      spec.endpoint,
      "--config",
      "/dev/null",
      "inspect",
      "--format",
      "{{.Id}}",
      spec.name,
    ];
    const id = (await exec(spec.docker, inspectArgs)).stdout.trim();
    assert.match(id, /^[0-9a-f]{64}$/);
    const started = Date.now();
    proc.kill("SIGKILL");
    let gone = false;
    for (let i = 0; i < 100; i++) {
      try {
        await exec(spec.docker, inspectArgs);
      } catch (e: any) {
        if (/no such (?:object|container)/i.test(e.stderr)) {
          gone = true;
          break;
        }
        throw e;
      }
      await sleep(100);
    }
    assert(gone);
    console.log(
      JSON.stringify(
        {
          date: new Date().toISOString(),
          run: basename(root),
          kernel: release(),
          passed: true,
          python: {
            executable,
            sysPrefix: prefix,
            expectedPrefix: envRoot,
            siblingEqual:
              (await readFile(join(work, "result.tsv"), "utf8")) === read,
          },
          lifecycle: {
            name: spec.name,
            containerId: id,
            sandboxedDescendant: true,
            terminatedLauncher: "SIGKILL",
            removedOwnedContainer: true,
            elapsedMs: Date.now() - started,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    proc.kill("SIGTERM");
  }
}
main().catch((e) => {
  console.error(String(e.message).slice(0, 500));
  process.exitCode = 1;
});
