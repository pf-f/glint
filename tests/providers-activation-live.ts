// Requires two private Conda environments containing Python & R, and a private
// empty Conda prefix "static" for the cache probe. No installed user env is edited.
import assert from "node:assert/strict";
import { createTaskService } from "../packages/daemon/src/tasks/service.ts";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
  stat,
  utimes,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAdapters } from "../packages/daemon/src/providers/index.ts";
import { applyExecutionEnv } from "../packages/daemon/src/profiles/activation.ts";
import { createTerminals } from "../packages/daemon/src/terminal.ts";
import { exec } from "../packages/daemon/src/providers/common.ts";

const [location, conda, providerId, modelId] = process.argv.slice(2);
const root = await realpath(location),
  cwd = join(root, "workspace"),
  state = join(root, "host-state");
assert(
  basename(root).startsWith("glint-conda-activation-"),
  "Use a private disposable test root",
);
const literal = (v: string) => "'" + v.replaceAll("'", "'\"'\"'") + "'";
const bin = join(root, "wrapper"),
  counter = join(root, "capture-count");
await mkdir(bin, { recursive: true });
await writeFile(counter, "");
const wrapper = [
  "#!/bin/sh",
  'if [ "$1" = run ]; then echo capture >> ' + literal(counter) + "; fi",
  "export HOME=" +
    literal(join(root, "home")) +
    " CONDARC=" +
    literal(join(root, "home/condarc")) +
    " CONDA_PKGS_DIRS=" +
    literal(join(root, "pkgs")) +
    " CONDA_ENVS_PATH=" +
    literal(join(root, "envs")),
  "exec " + literal(conda) + ' "$@"',
].join("\n");
await writeFile(join(bin, "conda"), wrapper, { mode: 0o700 });
process.env.PATH = bin + ":" + process.env.PATH;
process.env.FIXTURE_UNSET = "before";
const privateValue = "fake-" + randomBytes(16).toString("hex");
const privateKey = "FIXTURE_ACTIVATION_TOKEN";
const hook = async (prefix: string, item: string) => {
  const dir = join(prefix, "etc/conda/activate.d");
  await mkdir(dir, { recursive: true });
  const name = join(dir, "zz-glint-test.sh");
  await writeFile(
    name,
    "export FIXTURE_STAGE=" +
      literal(item) +
      "\nexport " +
      privateKey +
      "=" +
      literal(privateValue) +
      "\nunset FIXTURE_UNSET\n",
  );
  return name;
};
const prefix = (id: string) => join(root, "envs", id);
const selection = (id: string) => ({
  prefix: prefix(id),
  key: "conda:" + prefix(id),
});
const count = async () =>
  (await readFile(counter, "utf8")).trim().split("\n").filter(Boolean).length;
const source = await hook(prefix("static"), "first");
const first = await applyExecutionEnv(process.env, selection("static"));
assert.equal(first.FIXTURE_STAGE, "first");
assert.equal(first.FIXTURE_UNSET, undefined);
assert.equal(first[privateKey], undefined);
const before = await count();
const batch = await Promise.all(
  [0, 1, 2].map(() => applyExecutionEnv(process.env, selection("static"))),
);
assert(batch.every((v) => v.FIXTURE_STAGE === "first"));
assert.equal(await count(), before);
const old = await stat(source);
await hook(prefix("static"), "fresh");
await utimes(source, old.atime, old.mtime);
assert.equal(
  (await applyExecutionEnv(process.env, selection("static"))).FIXTURE_STAGE,
  "fresh",
);
assert.equal(await count(), before + 1);
const dep = join(root, "dynamic-value");
await writeFile(dep, "external-1\n");
await writeFile(source, 'export FIXTURE_STAGE="$(cat ' + literal(dep) + ')"\n');
const dyn1 = await applyExecutionEnv(process.env, selection("static"));
await writeFile(dep, "external-2\n");
const dyn2 = await applyExecutionEnv(process.env, selection("static"));
assert.equal(dyn1.FIXTURE_STAGE, "external-1");
assert.equal(dyn2.FIXTURE_STAGE, "external-2");
const app = createAdapters({ dataDir: state });
let inputs = "";
for (const id of ["a", "b"]) {
  const selected = selection(id),
    value = "stage-" + id;
  await hook(selected.prefix, value);
  const info = await app.call("env.inspect", {
    cwd,
    envKey: selected.key,
    requiredPackages: { python: ["csv"], r: ["stats"] },
  });
  assert("valid" in info && info.valid, "Real Python/R checks failed");
  const publicInfo = JSON.stringify(info);
  inputs += publicInfo;
  assert(
    !publicInfo.includes(privateValue) && !publicInfo.includes("FIXTURE_STAGE"),
  );
  const sys = await applyExecutionEnv(process.env, info);
  const py =
    "import os,sys;print(os.environ['FIXTURE_STAGE']);print(sys.prefix)";
  const r = 'cat(Sys.getenv("FIXTURE_STAGE"), R.home(), sep="\\n")';
  assert.equal(
    (await exec(info.pythonExecutable, ["-c", py], { env: sys })).stdout.trim(),
    value + "\n" + info.pythonPrefix,
  );
  assert.equal(
    (
      await exec(info.rExecutable, ["--vanilla", "-e", r], { env: sys })
    ).stdout.trim(),
    value + "\n" + info.rHome,
  );
  const terms = createTerminals(
    async () => ({ task: { cwd }, segments: [{ envKey: selected.key }] }),
    (p) => app.call("env.inspect", p),
    () => {},
  );
  const pyFile = join(cwd, "pty-" + id + ".txt"),
    rFile = join(cwd, "r-" + id + ".txt");
  try {
    const { terminalId } = await terms.call("terminal.open", { taskId: id });
    const cmd =
      "python -c " +
      literal(py) +
      " > " +
      literal(pyFile) +
      " && Rscript --vanilla -e " +
      literal(r) +
      " > " +
      literal(rFile);
    await terms.call("terminal.write", { terminalId, data: cmd + "\r" });
    for (let i = 0; i < 200; i++) {
      const text = await readFile(rFile, "utf8").catch(() => "");
      if (text.includes(value)) break;
      await delay(100);
    }
    assert.equal(
      (await readFile(pyFile, "utf8")).trim(),
      value + "\n" + info.pythonPrefix,
    );
    assert.equal(
      (await readFile(rFile, "utf8")).trim(),
      value + "\n" + info.rHome,
    );
  } finally {
    terms.close();
  }
}
if (providerId && modelId) {
  const selected = selection("a");
  const params = {
    cwd,
    envKey: selected.key,
    profileId: "data-analysis",
    providerId,
    modelId,
    permissionMode: "workspace_auto",
  };
  const launch = await app.resolveLaunch(params);
  inputs += JSON.stringify(launch);
  assert(
    !inputs.includes(privateValue) &&
      !inputs.includes(privateKey) &&
      !inputs.includes("stage-a"),
  );
  // Use the genuine resolver result and SQLite outbox/handoff code. A local
  // receipt replaces the initial model message for this serialization check.
  const service = createTaskService({
    dataDir: join(state, "ledger"),
    resolveLaunch: async () => launch,
    adapter: {
      async open() {
        return {
          vendorSessionId: "fixture",
          async send() {
            return { status: "completed", text: "fixture" };
          },
          async interrupt() {},
          async close() {},
        };
      },
    },
  });
  try {
    const created = await service.call("task.create", {
      ...params,
      initialPrompt: "Synthetic activation serialization check",
    });
    await service.waitForIdle();
    const draft = await service.call("handoff.preparePreview", {
      taskId: created.task.id,
      toProviderId: providerId,
      toModelId: modelId,
      prompt: "Check the selected environment.",
    });
    const opened = await service.call("task.open", { taskId: created.task.id });
    const serialized = JSON.stringify([created, draft, opened]);
    assert(
      !serialized.includes(privateValue) &&
        !serialized.includes(privateKey) &&
        !serialized.includes("stage-a"),
    );
    assert(serialized.includes(selected.prefix));
  } finally {
    await service.shutdown();
  }
  if (process.env.GLINT_TEST_LEDGER_ONLY !== "1") {
    const file = join(cwd, "native-activation.txt");
    const program =
      "import os,pathlib,sys;pathlib.Path(" +
      JSON.stringify(file) +
      ").write_text(os.environ['FIXTURE_STAGE']+'\\n'+sys.prefix)";
    const command =
      literal(launch.pythonExecutable) + " -c " + literal(program);
    const handle = await app.open(
      { ...params, frozenLaunch: launch },
      {
        onApproval: async (req) => {
          const raw = req.detail?.toolCall?.rawInput ?? {};
          const actual = raw.CommandLine ?? raw.command ?? req.detail?.command;
          return actual === command ? "allow_once" : "deny";
        },
      },
    );
    const timer = setTimeout(() => {
      void handle.close().catch(() => {});
    }, 90000);
    try {
      const out = await handle.send(
        "Use the terminal to run exactly the command between the two lines, including its quoting. The path is our disposable fixture. Do not use any other command.\n" +
          command,
      );
      assert.equal(out.status, "completed");
      assert.equal(await readFile(file, "utf8"), "stage-a\n" + selected.prefix);
    } finally {
      clearTimeout(timer);
      await handle.close();
    }
  }
}
async function inspectFiles(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(
    () => [],
  )) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await inspectFiles(path);
    else if (entry.isFile())
      assert(
        !(await readFile(path)).includes(Buffer.from(privateValue)),
        "private value found in Host state",
      );
  }
}
await inspectFiles(state);
console.log(
  JSON.stringify({
    prefixes: 2,
    checkedLanguages: ["Python", "R"],
    manualPty: true,
    stableReuse: true,
    fileChangedRefresh: true,
    externalDependencyRefresh: true,
    publicLeak: false,
    native:
      process.env.GLINT_TEST_LEDGER_ONLY === "1" ? null : providerId || null,
    frozenLedger: !!providerId,
  }),
);
