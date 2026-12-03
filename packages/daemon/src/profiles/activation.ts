import { createHash, randomBytes } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";
import { exec, fail, findBinary, type Dict } from "../providers/common.ts";

import { guardCommand } from "../providers/guard.ts";

type Delta = Map<string, string | undefined>;
const cache = new Map<string, { digest: string; pending: Promise<Delta> }>();
const volatile = new Set([
  "HOME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "_",
  "PS1",
  "PS2",
  "ENV",
  "BASH_ENV",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "SSH_AUTH_SOCK",
  "NODE_OPTIONS",
  "NODE_PATH",
  "VIRTUAL_ENV",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
]);
function permitted(name: string) {
  return (
    !volatile.has(name.toUpperCase()) &&
    !/^(?:OPENAI|CODEX|GEMINI|GOOGLE|CLOUDSDK|ANTIGRAVITY|AGY|ANTHROPIC|OPENCODE|ELECTRON|GLINT|XDG)_/i.test(
      name,
    ) &&
    !/(?:PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)/i.test(
      name,
    )
  );
}
async function stamp(
  prefix: string,
  binary: string,
  baseline: NodeJS.ProcessEnv,
) {
  const digest = createHash("sha256");
  const meta = await stat(binary);
  digest.update(
    JSON.stringify([
      prefix,
      binary,
      meta.ino,
      meta.size,
      meta.mtimeMs,
      Object.entries(baseline).sort(),
    ]),
  );
  let reusable = true;
  async function file(path: string, script = false) {
    digest.update(path);
    const data = await readFile(path).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (data === null) {
      digest.update("missing");
      return;
    }
    digest.update(data);
    if (script) {
      // A hook that invokes external programs, reads other files, or expands
      // shell variables can change without its own file changing.
      const declarative = data
        .toString("utf8")
        .split(/\r?\n/)
        .every((line) =>
          /^\s*(?:#.*|export\s+[A-Za-z_][A-Za-z0-9_]*=(?:[A-Za-z0-9_./:+-]+|'[^']*'|"[^"$`\\]*")|unset\s+[A-Za-z_][A-Za-z0-9_]*)?\s*$/.test(
            line,
          ),
        );
      if (!declarative) reusable = false;
    }
  }
  for (const path of new Set([
    join(prefix, "conda-meta/history"),
    join(prefix, "conda-meta/state"),
    join(prefix, ".condarc"),
    join(homedir(), ".condarc"),
    join(homedir(), ".conda/condarc"),
    join(
      baseline.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "conda/condarc",
    ),
    "/etc/conda/condarc",
    "/etc/conda/.condarc",
    baseline.CONDARC,
  ]))
    if (path) await file(path);
  const prefixes = new Set(
    [prefix, baseline.CONDA_PREFIX].filter((p): p is string => !!p),
  );
  for (const candidate of prefixes) {
    await file(join(candidate, "conda-meta/state"));
    await file(join(candidate, ".condarc"));
    for (const dir of [
      "etc/conda/activate.d",
      "etc/conda/deactivate.d",
      "etc/conda/env_vars.d",
    ]) {
      const parent = join(candidate, dir);
      const names = await readdir(parent).catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      });
      for (const name of names.sort()) {
        const isHook = dir.endsWith("activate.d");
        if (
          isHook &&
          !(process.platform === "win32"
            ? /\.(bat|cmd)$/i.test(name)
            : name.endsWith(".sh"))
        )
          continue;
        if (!isHook && !name.endsWith(".json")) continue;
        await file(join(parent, name), isHook);
      }
    }
  }
  return { digest: digest.digest("hex"), reusable };
}
async function capture(
  binary: string,
  prefix: string,
  baseline: NodeJS.ProcessEnv,
  guard?: Dict,
): Promise<Delta> {
  const marker = randomBytes(20).toString("hex");
  const command = 'printf "\\000%s\\000" "$1"; exec /usr/bin/env -0';
  const collector =
    process.platform === "win32"
      ? [
          process.execPath,
          "-e",
          "const out=[process.argv[1],...Object.entries(process.env).map(([k,v])=>k+'='+v),''];process.stdout.write('\\0'+out.join('\\0'))",
          marker,
        ]
      : ["/bin/sh", "-c", command, "glint-conda", marker];
  const args = ["run", "--no-capture-output", "--prefix", prefix, ...collector];
  let condaBase: string | undefined;
  if (guard) {
    const binDir = dirname(await realpath(binary));
    const parent = dirname(binDir);
    if (
      /^(bin|condabin|scripts)$/i.test(basename(binDir)) &&
      (await stat(join(parent, "conda-meta", "history")).catch(() => null))?.isFile()
    )
      condaBase = parent;
  }
  const env = process.platform === "win32"
    ? { ...baseline, ELECTRON_RUN_AS_NODE: "1" }
    : baseline;
  const launch = guard
    ? await guardCommand(guard.cwd, guard.protectedPaths || [], binary, args, {
        parallelIsolation: !!guard.parallelIsolation,
      readOnly: guard.permissionMode === "read_only",
        executionEnv: { prefix, condaBase },
        env,
      })
    : { command: binary, args, env: undefined };
  const { stdout } = await exec(launch.command, launch.args, {
    env: { ...env, ...launch.env },
    encoding: "buffer",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 30000,
  });
  const tag = Buffer.from("\0" + marker + "\0");
  const index = stdout.indexOf(tag);
  if (index < 0 || stdout.at(-1) !== 0) throw Error();
  const result = new Map<string, string>();
  for (const entry of stdout
    .subarray(index + tag.length, -1)
    .toString("utf8")
    .split("\0")) {
    const eq = entry.indexOf("=");
    const name = entry.slice(0, eq);
    if (eq <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    result.set(name, entry.slice(eq + 1));
  }
  if (
    !result.get("CONDA_PREFIX") ||
    (await realpath(result.get("CONDA_PREFIX")!)) !== (await realpath(prefix))
  )
    throw Error();
  const changes: Delta = new Map();
  for (const key of new Set([...Object.keys(baseline), ...result.keys()])) {
    if (permitted(key) && result.get(key) !== baseline[key])
      changes.set(key, result.get(key));
  }
  return changes;
}
export async function executionEnvironmentDigest(env:Dict) {
  if (!env.prefix) return undefined;
  if (env.key?.startsWith("conda:")) {
    const binary = await findBinary("conda");
    if (!binary) throw Error("Conda environment unavailable");
    // Only selected interpreter/configuration files enter this persisted digest.
    return (await stamp(env.prefix,binary.path,{})).digest;
  }
  const hash=createHash("sha256");
  for (const file of [env.pythonExecutable,env.rExecutable].filter(Boolean)) {
    const info=await stat(file);
    hash.update(JSON.stringify([file,info.size,info.mtimeMs]));
  }
  const pyvenv=await readFile(join(env.prefix,"pyvenv.cfg")).catch((e)=>{if(e.code!=="ENOENT") throw e;return null;});
  if(pyvenv) hash.update(pyvenv);
  return hash.digest("hex");
}
async function activated(prefix: string, guard?: Dict) {
  try {
    const conda = await findBinary("conda");
    if (!conda) throw Error();
    const baseline = { ...process.env };
    const signature = await stamp(prefix, conda.path, baseline);
    const key = JSON.stringify([
      prefix,
      guard?.cwd,
      guard?.permissionMode,
      !!guard?.parallelIsolation,
      guard?.protectedPaths,
    ]);
    const existing = cache.get(key);
    if (existing?.digest === signature.digest) return await existing.pending;
    const pending = (async () => {
      const delta = await capture(conda.path, prefix, baseline, guard);
      const final = await stamp(prefix, conda.path, baseline);
      if (final.digest !== signature.digest) throw Error();
      return delta;
    })();
    cache.set(key, { digest: signature.digest, pending });
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
    try {
      const value = await pending;
      if (!signature.reusable && cache.get(key)?.pending === pending)
        cache.delete(key);
      return value;
    } catch (e) {
      if (cache.get(key)?.pending === pending) cache.delete(key);
      throw e;
    }
  } catch {
    throw fail("无法在执行机验证 Conda 激活环境。", "ERR_ENV_UNAVAILABLE");
  }
}
// Called only at execution time. No captured values are part of the inspected
// environment descriptor, model prompt, task ledger, settings or renderer RPC.
export async function applyExecutionEnv(
  base: NodeJS.ProcessEnv,
  selected: Dict,
  scope?: Dict,
) {
  const env = { ...base };
  delete env.CONDA_PREFIX;
  delete env.VIRTUAL_ENV;
  delete env.ENV;
  delete env.BASH_ENV;
  if (selected.key.startsWith("conda:")) {
    const prefix = selected.prefix;
    const guard =
      scope?.parallelIsolation || scope?.protectedPaths?.length || scope?.permissionMode === "read_only"
        ? scope
        : undefined;
    for (const [key, value] of await activated(prefix, guard)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    env.CONDA_PREFIX = prefix;
  } else if (selected.key.startsWith("venv:"))
    env.VIRTUAL_ENV = selected.prefix;
  const dirs = [selected.pythonExecutable, selected.rExecutable]
    .filter(Boolean)
    .map((v: string) => dirname(v));
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  const inherited = env.PATH ?? (pathKey ? env[pathKey] : undefined) ?? "";
  if (process.platform === "win32")
    for (const key of Object.keys(env))
      if (key !== "PATH" && key.toUpperCase() === "PATH") delete env[key];
  env.PATH = [...new Set([...dirs, ...inherited.split(delimiter)])].join(
    delimiter,
  );
  return env;
}
