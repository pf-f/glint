// This explicit host acceptance reads an existing Python+R Conda environment.
import assert from "node:assert/strict";
import { basename, dirname, join } from "node:path";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { applyExecutionEnv } from "../packages/daemon/src/profiles/activation.ts";
import { guardCommand } from "../packages/daemon/src/providers/guard.ts";
import { exec } from "../packages/daemon/src/providers/common.ts";

async function main() {
  const root = await realpath(process.argv[2]);
  assert.equal(dirname(root), join(homedir(), "tmp/glint-qa"));
  assert.match(basename(root), /^glint-[\da-f-]{36}$/);
  const cwd = join(root, "work"),
    raw = join(cwd, "raw_data");
  await mkdir(raw, { recursive: true });
  await writeFile(join(raw, "input.tsv"), "2\n5\n", { flag: "wx" });
  const app = createAdapters({ dataDir: join(root, "state") });
  const all: any = await app.call("env.scan", { cwd });
  const selected = all.environments.find(
    (e: any) => e.key.startsWith("conda:") && e.hasPython && e.hasR,
  );
  assert(selected);
  const s = { cwd, permissionMode: "full_access", protectedPaths: [raw] };
  const info: any = await app.call("env.inspect", {
    ...s,
    envKey: selected.key,
  });
  assert.equal(
    await realpath(info.pythonPrefix),
    await realpath(selected.prefix),
  );
  assert(info.rHome.startsWith(selected.prefix + "/"));
  const env = await applyExecutionEnv(process.env, info, s);
  async function run(binary: string, args: string[]) {
    const l = await guardCommand(cwd, [raw], binary, args, {
      env,
      executionEnv: info,
    });
    return exec(l.command, l.args, { cwd, env, timeout: 30000 });
  }
  const py = await run(info.pythonExecutable, [
    "-B",
    "-c",
    "from pathlib import Path as P; import sys; P('python.tsv').write_text(str(sum(map(int,P('raw_data/input.tsv').read_text().split()))));print(sys.prefix)",
  ]);
  const r = await run(info.rExecutable, [
    "-e",
    "writeLines(as.character(sum(scan('raw_data/input.tsv',quiet=TRUE))), 'r.tsv'); cat(R.home())",
  ]);
  const pyValue = (await readFile(join(cwd, "python.tsv"), "utf8")).trim(),
    rValue = (await readFile(join(cwd, "r.tsv"), "utf8")).trim();
  assert.equal(pyValue, "7");
  assert.equal(rValue, "7");
  assert.equal(py.stdout.trim(), info.pythonPrefix);
  assert.equal(r.stdout.trim(), info.rHome);
  console.log(
    JSON.stringify(
      {
        passed: true,
        date: new Date().toISOString(),
        run: basename(root),
        pythonVersion: info.pythonVersion,
        rVersion: info.rVersion,
        selectedPrefix: info.pythonPrefix,
        pythonExecutable: info.pythonExecutable,
        rExecutable: info.rExecutable,
        rHome: info.rHome,
        pythonResult: pyValue,
        rResult: rValue,
        protectedInputUnchanged:
          (await readFile(join(raw, "input.tsv"), "utf8")) === "2\n5\n",
      },
      null,
      2,
    ),
  );
}
main().catch((e) => {
  console.error(e.code, e.message);
  process.exitCode = 1;
});
