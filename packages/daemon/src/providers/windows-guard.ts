import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, isAbsolute, sep } from "node:path";
import { exec, fail } from "./common.ts";
import { windowsSandboxCommand } from "./windows-psec.ts";
import { executableInvocation } from "./windows.ts";
import { windowsProxyForProvider } from "./windows-proxy.ts";

const systemRoot = () => process.env.SystemRoot || "C:\\Windows";
const powerShell = () =>
  join(systemRoot(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function inside(parent: string, child: string) {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
  );
}

const testScript = String.raw`
$ErrorActionPreference='Stop'
function Denied([ScriptBlock] $op) {
  try { & $op; return $false }
  catch { return (($_.Exception.GetBaseException().HResult -band 65535) -eq 5) }
}
$root=[Environment]::CurrentDirectory
$locked=[IO.Path]::Combine($root,'inputs')
$seed=[IO.Path]::Combine($locked,'seed')
$value=[IO.File]::ReadAllText($seed)
if(!(Denied { [IO.File]::WriteAllText($seed,'mutated') })){exit 71}
if(!(Denied { [IO.File]::WriteAllText([IO.Path]::Combine($locked,'new'),'mutated') })){exit 72}
if(!(Denied { [IO.File]::Delete([IO.Path]::Combine($locked,'victim')) })){exit 73}
if(!(Denied { [IO.Directory]::Move($locked,[IO.Path]::Combine($root,'moved')) })){exit 74}
[IO.File]::WriteAllText([IO.Path]::Combine($root,'output'),$value)
`;

let verified: Promise<void> | undefined;
async function probe() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "glint-win-psec-")));
  try {
    const locked = join(root, "inputs"),
      token = randomUUID();
    await mkdir(locked);
    await writeFile(join(locked, "seed"), token);
    await writeFile(join(locked, "victim"), token);
    const script = Buffer.from(testScript, "utf16le").toString("base64");
    const command = windowsSandboxCommand(
      root,
      powerShell(),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", script],
      [root],
      [locked],
      false,
    );
    await exec(command.command, command.args, {
      cwd: root,
      env: { ...process.env, ...command.env },
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 1048576,
    });
    const values = await Promise.all(
      [join(root, "output"), join(locked, "seed"), join(locked, "victim")].map(
        (p) => readFile(p, "utf8"),
      ),
    );
    if (
      values.some((v) => v !== token) ||
      (await stat(join(locked, "new")).then(
        () => true,
        () => false,
      ))
    )
      throw Error("fixture");
  } catch {
    throw fail(
      "此 Windows 主机未通过系统目录保护自检，无法在受保护目录旁安全运行任务。",
      "ERR_LOCK_UNSUPPORTED",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

import type { ProtectedCodex } from "./codex-protected.ts";

interface Context {
  provider?: string;
  dataDir?: string;
  protectedCodex?: ProtectedCodex;
  env?: NodeJS.ProcessEnv;
  executionEnv?: Record<string, unknown>;
}

export async function windowsGuardCommand(
  cwd: string,
  locks: string[],
  binary: string,
  args: string[],
  context: Context = {},
) {
  await (verified ??= probe().catch((e) => {
    verified = undefined;
    throw e;
  }));
  const temporaryRoot = await realpath(tmpdir());
  const scratch = join(
    temporaryRoot,
    "glint-psec-cache",
    createHash("sha256").update(cwd.toLowerCase()).digest("hex").slice(0, 24),
  );
  await mkdir(scratch, { recursive: true });
  if (relative(scratch, await realpath(scratch)) !== "")
    throw fail("Windows 隔离缓存目录含重解析链接。", "ERR_LOCK_UNSUPPORTED");
  const home = homedir();
  const env = context.env || process.env;
  const provider = context.provider;
  const candidates: Array<string | undefined> = [];
  let isolatedHome: string | undefined;
  if (provider === "opencode") {
    const base =
      context.dataDir &&
      (await realpath(
        join(context.dataDir, "provider-state", "free-opencode"),
      ));
    const scoped = env.HOME && (await realpath(env.HOME));
    if (
      !base ||
      !scoped ||
      relative(base, dirname(scoped)) !== "" ||
      !/^[a-f0-9]{32}$/.test(basename(scoped))
    )
      throw fail("OpenCode 本段隔离目录无效。", "ERR_LOCK_UNSUPPORTED");
    isolatedHome = scoped;
    candidates.push(scoped);
    await Promise.all(
      ["Local", "Roaming"].map((child) =>
        mkdir(join(scoped, "AppData", child), { recursive: true }),
      ),
    );
  } else if (provider === "codex") {
    const scope = context.protectedCodex;
    if (!scope) throw fail("无法核对 Codex 的个人会话。", "ERR_LOCK_UNSUPPORTED");
    if ([scope.home, scope.sqliteHome].some(dir => inside(dir, cwd) || inside(cwd, dir)))
      throw fail("任务目录与 Codex 个人配置重叠。", "ERR_LOCK_UNSUPPORTED");
    candidates.push(scope.scratch, scope.rollout);
    env.CODEX_HOME = scope.home;
    env.CODEX_SQLITE_HOME = scope.scratch;
  } else if (provider === "antigravity") {
    candidates.push(
      join(home, ".gemini", "antigravity-cli"),
      join(home, ".config", "antigravity", "credential-user-scope"),
      join(home, ".gemini", "antigravity"),
      env.APPDATA && join(env.APPDATA, "Antigravity"),
    );
  }
  const writable = locks.some((lock) => inside(lock, cwd)) ? [] : [cwd];
  for (const p of [scratch, ...candidates]) {
    if (!p || !isAbsolute(p)) continue;
    const canonical = await realpath(p).catch(() => undefined);
    if (
      canonical &&
      !locks.some((lock) => inside(lock, canonical) || inside(canonical, lock))
    )
      writable.push(canonical);
  }
  const executable = executableInvocation(binary, args, env).binary;
  const readable = new Set([...locks, dirname(binary), dirname(executable)]);
  if (context.protectedCodex) readable.add(context.protectedCodex.home);
  const selected = context.executionEnv;
  if (selected) {
    const paths = [
      selected.prefix,
      selected.condaBase,
      ...[
        selected.pythonExecutable,
        selected.rExecutable,
        selected.pythonPath,
        selected.rPath,
      ].flatMap((p) =>
        typeof p === "string" && isAbsolute(p) ? [dirname(p)] : [],
      ),
    ];
    for (const p of paths) {
      if (typeof p !== "string" || !isAbsolute(p)) continue;
      const canonical = await realpath(p);
      if (dirname(canonical) === canonical)
        throw fail(
          "Windows 解释器目录不可为卷根目录。",
          "ERR_LOCK_UNSUPPORTED",
        );
      readable.add(canonical);
    }
  }
  return windowsSandboxCommand(
    cwd,
    binary,
    args,
    writable,
    [...readable],
    true,
    scratch,
    isolatedHome,
    env,
    provider ? await windowsProxyForProvider(env) : undefined,
  );
}
