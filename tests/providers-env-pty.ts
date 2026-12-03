// Run env.scan, env.inspect and the same numerical fixture through the selected
// interpreter and Glint's manual PTY. Supply a disposable cwd and environment key.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createTerminals } from "../packages/daemon/src/terminal.ts";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { exec } from "../packages/daemon/src/providers/common.ts";

const [workspace, envKey] = process.argv.slice(2);
if (!workspace || !envKey)
  throw Error("Pass a disposable workspace and an explicit environment key.");
const cwd = await realpath(workspace);
const root = await mkdtemp(join(cwd, "glint-pty-fixture-"));
const a = createAdapters({ dataDir: join(root, "state") });
const terms = createTerminals(
  async () => ({ task: { cwd }, segments: [{ envKey }] }),
  (p) => a.call("env.inspect", p),
  () => {},
);
const py = [
  "import csv, json, os, sys",
  "from pathlib import Path",
  "root, out = Path(sys.argv[1]), sys.argv[2]",
  "with (root / 'input.tsv').open() as f:",
  " rows=list(csv.DictReader(f,delimiter='\\t'))",
  "result={}",
  "for row in rows: result[row['id']]=result.get(row['id'],0)+int(row['value'])",
  "(root / (out+'.tsv')).write_text('id\\ttotal\\n'+''.join('%s\\t%d\\n'%item for item in sorted(result.items())))",
  "(root / (out+'.json')).write_text(json.dumps([sys.executable,sys.prefix,os.getenv('CONDA_PREFIX'),os.getenv('VIRTUAL_ENV')]))",
].join("\n");
const rScript = [
  "args <- commandArgs(TRUE)",
  "root <- args[1]; out <- args[2]",
  "data <- read.delim(file.path(root, 'input.tsv'))",
  "result <- aggregate(value ~ id, data, sum); names(result) <- c('id', 'total')",
  "write.table(result, file.path(root, paste0(out, '.tsv')), row.names=FALSE, quote=FALSE, sep='\\t')",
  "writeLines(c(R.home(), normalizePath(Sys.which('Rscript'))),file.path(root,paste0(out,'.txt')))",
].join("\n");
const q = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
try {
  await writeFile(
    join(root, "input.tsv"),
    "id\tvalue\nS01\t2\nS02\t3\nS02\t4\nS03\t5\n",
  );
  await writeFile(join(root, "sum.py"), py);
  await writeFile(join(root, "sum.R"), rScript);
  const listResult = await a.call("env.scan", { cwd });
  assert("environments" in listResult);
  const listed = listResult.environments;
  const found = listed.find((x: any) => x.key === envKey);
  assert(found?.hasPython);
  const requiredPackages = { python: ["csv"], r: found.hasR ? ["stats"] : [] };
  const cfg = await a.call("env.inspect", { cwd, envKey, requiredPackages });
  assert("valid" in cfg);
  assert.equal(cfg.valid, true);
  const missing = await a.call("env.inspect", {
    cwd,
    envKey,
    requiredPackages: {
      python: ["glint_validation_missing_python"],
      r: found.hasR ? ["glintValidationMissingR"] : [],
    },
  });
  assert("valid" in missing);
  assert.equal(missing.valid, false);
  assert(missing.missingPackages.includes("glint_validation_missing_python"));
  if (found.hasR)
    assert(missing.missingPackages.includes("glintValidationMissingR"));
  const aux = (id: string) => [root, id];
  await exec(cfg.pythonExecutable, [join(root, "sum.py"), ...aux("direct-py")]);
  const commands = [["python", join(root, "sum.py"), ...aux("pty-py")]];
  if (found.hasR) {
    await exec(cfg.rExecutable, [
      "--vanilla",
      join(root, "sum.R"),
      ...aux("direct-r"),
    ]);
    commands.push([
      "Rscript",
      "--vanilla",
      join(root, "sum.R"),
      ...aux("pty-r"),
    ]);
  }
  const { terminalId } = await terms.call("terminal.open", {
    taskId: "fixture",
  });
  const done = join(root, "done");
  await terms.call("terminal.write", {
    terminalId,
    data:
      commands
        .map((command) => command.map(q).join(" "))
        .concat("touch " + q(done))
        .join(" && ") + "\r",
  });
  let finished = false;
  for (let attempts = 0; attempts < 150; attempts++) {
    try {
      await readFile(done);
      finished = true;
      break;
    } catch {
      await delay(100);
    }
  }
  assert(finished, "terminal fixture did not finish within 15s");
  const actual = (f: string) => readFile(join(root, f), "utf8");
  const expected = "id\ttotal\nS01\t2\nS02\t7\nS03\t5\n";
  const ids = found.hasR
    ? ["direct-py", "pty-py", "direct-r", "pty-r"]
    : ["direct-py", "pty-py"];
  for (const id of ids) assert.equal(await actual(id + ".tsv"), expected);
  const [executable, prefix, conda, venv] = JSON.parse(
    await actual("pty-py.json"),
  );
  assert.equal(
    await realpath(executable),
    await realpath(cfg.pythonExecutable),
  );
  assert.equal(await realpath(prefix), await realpath(cfg.pythonPrefix));
  const direct = JSON.parse(await actual("direct-py.json"));
  assert.equal(executable, direct[0]);
  assert.equal(prefix, direct[1]);
  if (envKey.startsWith("conda:")) {
    assert.equal(conda, cfg.prefix);
    assert.equal(venv, null);
  }
  if (envKey.startsWith("venv:")) {
    assert.equal(venv, cfg.prefix);
    assert.equal(conda, null);
  }
  if (found.hasR) {
    const [home, rPath] = (await actual("pty-r.txt")).trim().split("\n");
    assert.equal(await realpath(home!), await realpath(cfg.rHome));
    assert.equal(rPath, await realpath(cfg.rExecutable));
    assert.equal(home, (await actual("direct-r.txt")).trim().split("\n")[0]);
  }
  console.log(
    JSON.stringify({
      type: envKey.split(":")[0],
      python: cfg.pythonVersion,
      r: cfg.rVersion ?? null,
      missingDetected: missing.missingPackages.length,
      manualPtyPathMatched: true,
      tsvMatched: ids.length,
      groupTotals: [2, 7, 5],
    }),
  );
} finally {
  terms.close();
  await rm(root, { recursive: true, force: true });
}
