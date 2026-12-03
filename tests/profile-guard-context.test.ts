import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import test from "node:test";

test("guarded environment checks pass Conda base, selected prefix and activated Python/R paths", {
  skip: process.platform === "win32",
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-profiles-guard-")));
  const cwd = join(root, "task");
  const locked = join(cwd, "data");
  const base = join(root, "conda-base");
  const prefix = join(root, "external-env");
  const launcher = join(base, "bin", "conda");
  const python = join(prefix, "bin", "python");
  const r = join(prefix, "bin", "Rscript");
  const oldPath = process.env.PATH;

  // Exercise the real discovery, activation and inspection routines. Replace only
  // the OS launcher so that the context contract can be checked on any Unix host.
  const guardUrl = "data:text/javascript," + encodeURIComponent(`
    export const calls = [];
    export async function guardCommand(cwd, locks, command, args, options) {
      calls.push({ cwd, locks, command, options });
      return {command,args,env:{GLINT_TEST_GUARD_LAUNCH:"owned-by-launcher"}};
    }
  `);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "../providers/guard.ts" && context.parentURL?.includes("/profiles/"))
        return { url: guardUrl, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    await Promise.all([locked, join(base, "bin"), join(base, "conda-meta"), join(prefix, "bin"), join(prefix, "lib", "R")]
      .map((dir) => mkdir(dir, { recursive: true })));
    await writeFile(join(base, "conda-meta", "history"), "fixture\n");
    await writeFile(launcher, `#!/bin/sh
if [ "$1" = env ]; then printf '%s\\n' '${JSON.stringify({ envs: [prefix] })}'; exit; fi
[ "$GLINT_TEST_GUARD_LAUNCH" = owned-by-launcher ] || exit 16
export CONDA_PREFIX="$4" FIXTURE_ACTIVATED=ready
shift 4
exec "$@"
`, { mode: 0o700 });
    await writeFile(python, `#!/bin/sh
[ "$GLINT_TEST_GUARD_LAUNCH" = owned-by-launcher ] || exit 17
printf '%s\\n' '${JSON.stringify([prefix, "3.12", []])}'
`, { mode: 0o700 });
    await writeFile(r, `#!/bin/sh
[ "$GLINT_TEST_GUARD_LAUNCH" = owned-by-launcher ] || exit 18
printf '%s\\n' '${join(prefix, "lib", "R")}' '4.5'
`, { mode: 0o700 });
    // Conda often enters PATH through a symlink outside the base installation.
    const shims = join(root, "shims");
    await mkdir(shims);
    await symlink(launcher, join(shims, "conda"));
    process.env.PATH = [shims, oldPath].filter(Boolean).join(delimiter);
    const { inspectEnv } = await import("../packages/daemon/src/profiles/index.ts");
    const { calls } = await import(guardUrl);
    const selected = await inspectEnv({ cwd, envKey: "conda:" + prefix, protectedPaths: [locked] });
    assert.equal(selected.valid, true);
    assert.equal(selected.pythonPrefix, prefix);
    assert.equal(selected.rHome, join(prefix, "lib", "R"));
    assert.equal(JSON.stringify(selected).includes("owned-by-launcher"), false);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].options.executionEnv.condaBase, base);
    assert.equal(calls[0].options.executionEnv.prefix, prefix);
    assert.equal(calls[0].options.env.PATH, process.env.PATH);
    assert.deepEqual(calls.slice(1).map((call: any) => call.command), [python, r]);
    for (const call of calls) {
      assert.deepEqual(call.locks, [locked]);
      assert.equal(call.cwd, cwd);
    }
    for (const call of calls.slice(1)) {
      assert.equal(call.options.env.GLINT_TEST_GUARD_LAUNCH, undefined);
      assert.deepEqual(call.options.executionEnv, { prefix, pythonPath: python, rPath: r });
      assert.equal(call.options.env.FIXTURE_ACTIVATED, "ready");
    }
    const venv = join(cwd, ".venv");
    const venvPython = join(venv, "bin", "python");
    await mkdir(join(venv, "bin"), { recursive: true });
    const target = join(root, "python-entry");
    await writeFile(target, `#!/bin/sh
printf '%s\\n' '${JSON.stringify([venv, "3.12", []])}'
`, { mode: 0o700 });
    await symlink(target, venvPython);
    const checked = await inspectEnv({ cwd, envKey: "venv:" + venv, protectedPaths: [locked] });
    assert.equal(checked.pythonPrefix, venv);
    assert.equal(calls.length, 4);
    assert.equal(calls[3].command, venvPython);
    assert.deepEqual(calls[3].options.executionEnv, { prefix: venv, pythonPath: venvPython, rPath: undefined });
    assert.equal(calls[3].options.env.VIRTUAL_ENV, venv);
  } finally {
    hooks.deregister();
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  }
});
